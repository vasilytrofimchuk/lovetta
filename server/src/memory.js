/**
 * Multi-level companion memory system.
 *
 * Level 1: Recent messages (last 30) — handled in chat-api.js
 * Level 2: Conversation summaries — generated every ~20 messages
 * Level 3: Long-term facts — extracted every ~3 messages (AI + regex)
 *
 * Memory processing runs fire-and-forget after each assistant message.
 */

const { getPool } = require('./db');
const { trackConsumption } = require('./consumption');
const { notAName } = require('./not-a-name');

const EXTRACTION_THRESHOLD = 3;
const SUMMARY_THRESHOLD = 20;
const MAX_MEMORY_CHARS = 3000;
const EXTRACTION_CHUNK_SIZE = 10;
const MAX_FACTS = 50;
// When a conversation has this many summaries, compact the oldest 5 into
// one meta-summary. Keeps memory context bounded over long relationships.
const META_SUMMARY_THRESHOLD = 10;
const META_SUMMARY_BATCH = 5;

// -- Build memory context for system prompt ----------------------

/**
 * Assemble conversation-level memory for the system prompt.
 * @param {string} conversationId
 * @param {object} [opts] - { level } — content level. Level 0 skips the
 *   intimacy category from injection (tonal-drift protection). Extraction
 *   still stores intimacy facts regardless of level.
 */
async function buildMemoryContext(conversationId, opts = {}) {
  const pool = getPool();
  if (!pool) return '';
  const level = Number.isFinite(opts.level) ? opts.level : 2;

  const [factsResult, summariesResult, tipsResult] = await Promise.all([
    pool.query(
      `SELECT category, fact FROM companion_memories
       WHERE conversation_id = $1 ORDER BY category, updated_at DESC`,
      [conversationId]
    ),
    pool.query(
      `SELECT summary, created_at FROM conversation_summaries
       WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 3`,
      [conversationId]
    ),
    pool.query(
      `SELECT t.amount, t.created_at FROM tips t
       JOIN conversations c ON c.id = $1
       WHERE t.user_id = c.user_id AND t.companion_id = c.companion_id
         AND t.status = 'succeeded'
       ORDER BY t.created_at DESC LIMIT 5`,
      [conversationId]
    ),
  ]);

  // Level-gated filter: at level 0, strip intimacy facts from injection.
  // They remain stored in DB so raising level later surfaces them again.
  const rawFacts = factsResult.rows;
  const facts = level === 0
    ? rawFacts.filter(f => f.category !== 'intimacy')
    : rawFacts;
  const summaries = summariesResult.rows.reverse();
  const tips = tipsResult.rows;

  if (facts.length === 0 && summaries.length === 0 && tips.length === 0) return '';

  let memoryPrompt = '';

  if (facts.length > 0) {
    memoryPrompt += '\nWHAT YOU REMEMBER ABOUT THE USER:\n';
    memoryPrompt += facts.map(f => `- ${f.fact}`).join('\n');
    memoryPrompt += '\n';
  }

  if (summaries.length > 0) {
    memoryPrompt += '\nRECENT CONVERSATION HISTORY:\n';
    for (const s of summaries) {
      memoryPrompt += `[${timeAgo(s.created_at)}] ${s.summary}\n`;
    }
  }

  if (tips.length > 0) {
    memoryPrompt += '\nTIPS FROM THIS USER:\n';
    for (const t of tips) {
      const amount = (t.amount / 100).toFixed(2);
      memoryPrompt += `- $${amount} on ${t.created_at.toLocaleDateString()}\n`;
    }
    memoryPrompt += 'You feel genuinely grateful. Reference tips warmly when natural, but do not constantly bring them up.\n';
  }

  if (memoryPrompt.length > MAX_MEMORY_CHARS) {
    // Too long: keep the latest summary whole and fit as many facts as there is room for —
    // identity first. The old plain cut dropped the summaries entirely in the longest chats
    // (audit #809: 88 chats).
    const last = summaries[summaries.length - 1];
    const tail = last ? `\nRECENT CONVERSATION HISTORY:\n[${timeAgo(last.created_at)}] ${String(last.summary).slice(0, 1200)}\n` : '';
    const ordered = [...facts.filter(f => f.category === 'identity'), ...facts.filter(f => f.category !== 'identity')];
    let factLines = '';
    for (const f of ordered) {
      const line = `- ${f.fact}\n`;
      if (31 + factLines.length + line.length + tail.length > MAX_MEMORY_CHARS) break;
      factLines += line;
    }
    memoryPrompt = (factLines ? `\nWHAT YOU REMEMBER ABOUT THE USER:\n${factLines}` : '') + tail;
  }

  return memoryPrompt;
}

// -- Post-message memory processing (fire-and-forget) -----------

async function processMemory(pool, conversationId, companionId, userId) {
  const { rows } = await pool.query(
    `UPDATE conversations
     SET messages_since_summary = COALESCE(messages_since_summary, 0) + 1,
         messages_since_extraction = COALESCE(messages_since_extraction, 0) + 1
     WHERE id = $1
     RETURNING messages_since_summary, messages_since_extraction`,
    [conversationId]
  );

  if (!rows[0]) return;
  const { messages_since_summary, messages_since_extraction } = rows[0];

  if (messages_since_extraction >= EXTRACTION_THRESHOLD) {
    try {
      await extractFacts(pool, conversationId, companionId, userId);
      await pool.query(
        'UPDATE conversations SET messages_since_extraction = 0 WHERE id = $1',
        [conversationId]
      );
    } catch (err) {
      console.warn('[memory] fact extraction failed:', err.message);
    }
  }

  if (messages_since_summary >= SUMMARY_THRESHOLD) {
    try {
      await generateSummary(pool, conversationId, companionId, userId);
      await pool.query(
        'UPDATE conversations SET messages_since_summary = 0 WHERE id = $1',
        [conversationId]
      );
      // After adding a new summary, maybe compact old ones. Fire-and-forget
      // inside the try so a failure here doesn't lose the fresh summary.
      await maybeCompactOldSummaries(pool, conversationId, companionId, userId);
    } catch (err) {
      console.warn('[memory] summary generation failed:', err.message);
    }
  }
}

// -- User-profile capture (cross-conversation) -------------------

// Common English words that would false-match a capitalized word after "Hey/Hi".
// Prevents "Hey Baby", "Hi Honey" from being treated as names.
const NAME_STOPWORDS = new Set([
  'baby', 'babe', 'honey', 'love', 'darling', 'sweetie', 'sugar', 'beautiful',
  'handsome', 'cutie', 'hottie', 'gorgeous', 'there', 'you', 'yourself', 'babe',
  'mister', 'sir', 'stud', 'papi', 'daddy', 'mommy', 'friend', 'stranger',
  'buddy', 'dude', 'bro', 'sis', 'bb',
]);

const TITLES = new Set(['master', 'boss', 'king']);

/** `self`: he said it himself («my name is Ola», «call me King»), so a word that is also a name counts. */
function isPlausibleName(candidate, { self = false } = {}) {
  if (!candidate) return false;
  const lower = candidate.toLowerCase();
  if (lower.length < 2 || lower.length > 20) return false;
  if (NAME_STOPWORDS.has(lower)) return false;
  if (!/^[A-Z][a-z]+$/.test(candidate)) return false;
  return (self && TITLES.has(lower)) || !notAName(lower, { self });
}

// After «call me»: when, how or what he is like — not a name («call me over», «call me tonight», «call me old»).
const NOT_AFTER_CALL_ME = new Set(('as man over up down later back tonight tomorrow today yesterday sometime sometimes soon early late again before after during until till ' +
  'once every each asap instead first last old young big little crazy weird silly stupid dumb lazy naughty dirty bad pretty names name mr mrs ms dr').split(' '));
const CALL_ME_RE = /\b(call|calling) me ["“‘']?(\p{L}[\p{L}'-]{1,19})(?![\p{L}'-])/giu;

/**
 * What he asked to be called, by his messages in order: «call me captain» is a form of address, not his name (#3022).
 * Returns { name, refused }: the last request still standing and what he asked NOT to be called.
 */
function askedToBeCalled(messages, companionName) {
  const companionLower = (companionName || '').toLowerCase();
  let name = null;
  let refused = new Set();
  for (const m of messages) {
    const text = String(m.content || '').replace(/’/g, "'");
    for (const match of text.matchAll(CALL_ME_RE)) {
      const lower = match[2].toLowerCase();
      // «don't worry, call me Mike»: only the words of the same clause say no.
      const clause = text.slice(0, match.index).split(/[.,!?;:\n—]|\b(?:and|but|so)\b/i).pop();
      const near = clause.split(/\bjust\b/i).pop().replace(/\b(?:why|if)\s+(?:you\s+)?(?:don't|dont|not)\b/gi, '');
      if (/\b(?:don't|dont|do not|never|not|stop|quit|hate|nobody|no one)\b(?!\s+(?:worry|care|mind|hesitate|be)\b)/i.test(near)) {
        refused.add(lower);
        if (name && name.toLowerCase() === lower) name = null;
        continue;
      }
      if (match[1].toLowerCase() === 'calling' || /\b(?:did|used to|why (?:do|would))\b/i.test(clause)) continue;
      if (NAME_STOPWORDS.has(lower)) { name = null; continue; } // «call me daddy» is left to the model, an older request no longer stands
      const word = match[2][0].toUpperCase() + lower.slice(1);
      if (NOT_AFTER_CALL_ME.has(lower) || lower === companionLower || !isFactName(word, { self: true })) continue;
      name = word;
      refused.delete(lower);
    }
  }
  return { name, refused: [...refused] };
}

/**
 * Extract a candidate display-name from messages.
 *
 * Two passes:
 *  - User-side: "I'm X", "my name is X", "I go by X"; only then "call me X" (source 'user_call')
 *  - Assistant-side: "Hey X", "Hi X", "Oh X" — requires 3+ distinct
 *    assistant turns using the same name before committing.
 *
 * Returns { name, source, confidence } or null.
 */
function detectDisplayName(messages, companionName) {
  const compLower = (companionName || '').toLowerCase();

  // User-side: strong signal, commit on a single match.
  for (const m of messages) {
    if (m.role !== 'user') continue;
    const text = m.content || '';
    const strongRe = [
      // "my name is X" / "my name's X"
      /\bmy name(?:'?s|\s+is)\s+([A-Z][a-z]{1,19})\b/i,
      // "I'm X, nice/pleased/good to meet" — meeting phrase disambiguates
      /\bI(?:'?m| am)\s+([A-Z][a-z]{1,19}),?\s*(?:nice|pleased|good)\b/i,
      // Explicit qualifiers
      /\bI(?:'?m| am) (?:called|named) ([A-Z][a-z]{1,19})\b/i,
      /\bI go by ([A-Z][a-z]{1,19})\b/i,
      /\bthis is ([A-Z][a-z]{1,19}) (?:speaking|btw|here)\b/i,
    ];
    for (const re of strongRe) {
      const match = text.match(re);
      if (match && isPlausibleName(match[1], { self: true }) && match[1].toLowerCase() !== compLower) {
        return { name: match[1], source: 'user_self', confidence: 'high' };
      }
    }
  }

  const asked = askedToBeCalled(messages.filter((m) => m.role === 'user'), companionName).name;
  if (asked) return { name: asked, source: 'user_call', confidence: 'high' };

  // Assistant-side: the companion addresses the user. Count distinct turns.
  const counts = new Map();
  const addrRe = /(?:^|[\n\s*])(?:Hey|Hi|Hello|Oh|Good morning|Good night|Mornin['’]?|Evenin['’]?|Look(?:,| ) who|Well(?:,| ) look),?\s+([A-Z][a-z]{1,19})[\s,.!?…]/;
  for (const m of messages) {
    if (m.role !== 'assistant') continue;
    const match = m.content && m.content.match(addrRe);
    if (match && isPlausibleName(match[1]) && match[1].toLowerCase() !== compLower) {
      counts.set(match[1], (counts.get(match[1]) || 0) + 1);
    }
  }
  for (const [name, n] of counts) {
    if (n >= 3) return { name, source: 'assistant_addr', confidence: 'medium' };
  }
  return null;
}

const ASKED_NAME_RE = /\b(?:your name|call you|you called|who am i (?:talking|speaking|chatting) (?:to|with)|name'?s|got a name|have a name)\b[^?]*\?/i;

/** "So what's your name?" — "Dan": the bare answer, which nothing remembered, so every next girl asked again (#1863). */
function nameFromAnswer(herLine, hisLine) {
  if (!ASKED_NAME_RE.test(String(herLine || ''))) return null;
  const m = String(hisLine || '').trim().match(/^(?:(?:hi|hey|hello)[,!. ]+)?(it'?s |i'?m |i am |my name is |my name'?s |name'?s |call me )?([\p{L}][\p{L}'’-]{1,19})[\s.!)😊😉😏🙂]*$/iu);
  if (!m) return null;
  if (/^call/i.test(m[1] || '') && NOT_AFTER_CALL_ME.has(m[2].toLowerCase())) return null;
  if (notAName(m[2], { self: !!m[1] }) || NAME_STOPWORDS.has(m[2].toLowerCase())) return null;
  return m[2][0].toUpperCase() + m[2].slice(1);
}

const asksHisName = (text) => ASKED_NAME_RE.test(String(text || ''));

/** She asked something else, he wrote "Dan", and she took it for a name: "Dan. i like how that sounds — like a name…". */
function nameSheTookUp(hisLine, herReply) {
  const m = String(hisLine || '').trim().match(/^([\p{L}][\p{L}'’-]{1,19})[\s.!)]*$/u);
  if (!m) return null;
  const lower = m[1].toLowerCase();
  if (notAName(lower) || NAME_STOPWORDS.has(lower)) return null;
  const reply = String(herReply || '').slice(0, 220);
  const calls = new RegExp(`(?:^|[\\s*,.…—])${lower}\\s*[.,!?…—]`, 'iu').test(reply.slice(0, 60));
  const name = m[1][0].toUpperCase() + m[1].slice(1);
  const asName = /\b(?:a|your|the|that)\s+(?:[a-z]+,?\s+){0,2}name\b|\bnice to meet you\b|\bpleasure to meet\b/i.test(reply)
    // "What were you up to today, Dan?" — a common word would not be capitalised there.
    || new RegExp(`[a-z],\\s${name}\\s*[?.!]`, 'u').test(String(herReply || ''));
  return calls && asName ? name : null;
}

/** Saved at once, not after the twentieth message; a name he already gave stays. */
async function rememberName(pool, userId, herLine, hisLine, companionName, herReply = '') {
  const name = nameFromAnswer(herLine, hisLine) || nameSheTookUp(hisLine, herReply);
  if (!name || name.toLowerCase() === String(companionName || '').toLowerCase()) return null;
  await pool.query(
    `INSERT INTO user_profile (user_id, display_name) VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name, updated_at = NOW()
     WHERE COALESCE(user_profile.display_name, '') = ''`,
    [userId, name]
  );
  return name;
}

/** The name remembered in this chat, or null. */
async function chatName(pool, conversationId) {
  const { rows } = await pool.query('SELECT fact FROM companion_memories WHERE conversation_id = $1', [conversationId]);
  return rows.map((r) => nameFromFact(r.fact)).find(Boolean) || null;
}

/**
 * First-detected-wins: an already set name stays (he plays different personas with different girls).
 * The one exception: the profile holds only what he asked to be called, and now his name is known.
 */
async function updateUserProfile(pool, userId, conversationId, allMessages, companionName, { factsSaved = false } = {}) {
  if (!userId) return;
  try {
    const detected = detectDisplayName(allMessages, companionName);
    if (!detected) return;
    // «call me captain»: his name may be in the same messages, so the facts are read first.
    if ((detected.source === 'user_call') !== factsSaved) return;
    const name = (detected.source === 'user_call' && await chatName(pool, conversationId)) || detected.name;
    const asked = detected.source === 'assistant_addr' ? null
      : askedToBeCalled(allMessages.filter((m) => m.role === 'user'), companionName).name;
    await pool.query(
      `INSERT INTO user_profile (user_id, display_name)
       VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE
         SET display_name = CASE
           WHEN COALESCE(user_profile.display_name, '') = '' OR lower(user_profile.display_name) = lower($3)
             THEN EXCLUDED.display_name
           ELSE user_profile.display_name
         END,
         updated_at = NOW()`,
      [userId, name, asked]
    );
  } catch (err) {
    console.warn('[memory] user_profile update failed:', err.message);
  }
}

// -- Fact extraction (AI + regex hybrid) --------------------------

async function extractFacts(pool, conversationId, companionId, userId) {
  const { rows: compRows } = await pool.query(
    'SELECT name FROM user_companions WHERE id = $1', [companionId]
  );
  const companionName = compRows[0]?.name || 'the companion';

  const { rows: convRows } = await pool.query(
    'SELECT last_extracted_message_id FROM conversations WHERE id = $1',
    [conversationId]
  );
  const lastExtractedId = convRows[0]?.last_extracted_message_id;

  let messages;
  if (lastExtractedId) {
    const { rows } = await pool.query(
      `SELECT id, content FROM messages
       WHERE conversation_id = $1 AND role = 'user'
       AND created_at > (SELECT created_at FROM messages WHERE id = $2)
       ORDER BY created_at ASC LIMIT 50`,
      [conversationId, lastExtractedId]
    );
    messages = rows;
  } else {
    const { rows } = await pool.query(
      `SELECT id, content FROM messages
       WHERE conversation_id = $1 AND role = 'user'
       ORDER BY created_at ASC LIMIT 50`,
      [conversationId]
    );
    messages = rows;
  }

  if (messages.length === 0) return;

  // Mark extraction point
  const { rows: latestMsg } = await pool.query(
    `SELECT id FROM messages WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [conversationId]
  );
  if (latestMsg[0]) {
    await pool.query(
      'UPDATE conversations SET last_extracted_message_id = $1 WHERE id = $2',
      [latestMsg[0].id, conversationId]
    );
  }

  const lastMessageId = messages[messages.length - 1]?.id;

  // User-profile update: look at BOTH roles so assistant-side name captures work.
  // Pull a recent window — last 50 messages — for name/address detection.
  let recentMessages = [];
  try {
    const { rows: recentBothRoles } = await pool.query(
      `SELECT role, content FROM messages
       WHERE conversation_id = $1
       ORDER BY created_at DESC LIMIT 50`,
      [conversationId]
    );
    recentMessages = recentBothRoles.reverse();
    await updateUserProfile(pool, userId, conversationId, recentMessages, companionName);
  } catch (err) {
    console.warn('[memory] user_profile update skipped:', err.message);
  }

  // 1. AI extraction first (catches nuance, context, implicit facts)
  const chunks = [];
  for (let i = 0; i < messages.length; i += EXTRACTION_CHUNK_SIZE) {
    chunks.push(messages.slice(i, i + EXTRACTION_CHUNK_SIZE));
  }
  let totalExtracted = 0;
  for (const chunk of chunks.slice(0, 3)) {
    try {
      totalExtracted += await extractFactsFromChunkAI(pool, conversationId, companionId, userId, chunk, companionName);
    } catch (err) {
      console.warn('[memory] chunk extraction error:', err.message);
    }
  }

  // 2. Regex extraction LAST (deterministic, overwrites AI garbage with correct facts)
  const regexFacts = extractFactsWithRegex(messages, companionName);
  if (regexFacts.length > 0) {
    totalExtracted += await saveExtractedFacts(pool, conversationId, regexFacts, lastMessageId);
  }
  await updateUserProfile(pool, userId, conversationId, recentMessages, companionName, { factsSaved: true });

  if (totalExtracted > 0) {
    console.log(`[memory] extracted ${totalExtracted} facts (regex + ${Math.min(chunks.length, 3)} AI chunks) for conversation ${conversationId}`);
  }
}

// -- Rule-based extraction (deterministic) ------------------------

function extractFactsWithRegex(messages, companionName) {
  const facts = [];
  const companionLower = (companionName || '').toLowerCase();

  for (const m of messages) {
    const text = m.content;

    // Name: "my name is X", "I'm X, nice to meet"
    const nameMatch = text.match(/my name is ([A-Z][a-z]{1,15})\b/i)
      || text.match(/(?:I'?m |I am )([A-Z][a-z]{1,15}),?\s*(?:nice|pleased|good)/i);
    const regexName = nameMatch ? nameMatch[1].charAt(0).toUpperCase() + nameMatch[1].slice(1).toLowerCase() : null;
    // The user said it himself, so it may replace an older name.
    if (regexName && isPlausibleName(regexName, { self: true }) && regexName.toLowerCase() !== companionLower) {
      facts.push({ category: 'identity', fact: `User's name is ${regexName}`, selfStated: true });
    }

    // Age
    const ageMatch = text.match(/(?:i'?m|i am) (\d{2}) (?:years old|yrs|yo)/i);
    if (ageMatch && parseInt(ageMatch[1]) >= 18 && parseInt(ageMatch[1]) <= 99) {
      facts.push({ category: 'identity', fact: `User is ${ageMatch[1]} years old` });
    }

    // Birthday
    const bdayMatch = text.match(/(?:birthday is|born on|birthday'?s?) ((?:january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2})/i);
    if (bdayMatch) facts.push({ category: 'identity', fact: `User's birthday is ${bdayMatch[1]}` });

    // Location: "I live in X"
    const liveMatch = text.match(/i (?:live|moved) (?:in|to) ([A-Z][a-zA-Z ]{2,20}?)(?:\s+now)?[.,!? ]*$/im);
    if (liveMatch) facts.push({ category: 'identity', fact: `User lives in ${liveMatch[1].trim()}` });

    // From: "I'm from X"
    const fromMatch = text.match(/(?:i'?m|i am) (?:originally )?from ([A-Z][a-zA-Z ]{2,20}?)(?:[.,!? ]|$)/i);
    if (fromMatch) facts.push({ category: 'identity', fact: `User is from ${fromMatch[1].trim()}` });

    // Job: "I'm a software engineer"
    const jobMatch1 = text.match(/i'?m a(?:n)? ([a-z][a-z ]{3,30}?)(?:from|at|in|[.,!?]|$)/i);
    if (jobMatch1 && !/bit|fan|person|lover|capricorn|night owl|dog person/i.test(jobMatch1[1])) {
      facts.push({ category: 'life', fact: `User is a ${jobMatch1[1].trim()}` });
    }
    const workAtMatch = text.match(/i work (?:at|for) (?:a )?([a-z][a-z ]{2,25})/i);
    if (workAtMatch) facts.push({ category: 'life', fact: `User works at ${workAtMatch[1].trim()}` });

    // Pets: "I have a X named Y"
    const petMatch = text.match(/(?:i have|my|got) (?:a )?(\w+(?:\s\w+)?) (?:named|called) (\w+)/i);
    if (petMatch && petMatch[2].toLowerCase() !== companionLower) {
      facts.push({ category: 'life', fact: `User has a ${petMatch[1]} named ${petMatch[2]}` });
    }

    // Family: "my sister/brother/mom lives in X"
    const familyMatch = text.match(/my (sister|brother|mom|dad|mother|father) (?:.*?)(?:lives |still lives )(?:in )?([A-Z][a-zA-Z ]{2,20})/i);
    if (familyMatch) facts.push({ category: 'life', fact: `User's ${familyMatch[1]} lives in ${familyMatch[2].trim()}` });

    // Favorite: "my favorite X is Y"
    const favMatch = text.match(/my (?:fav(?:ou?rite)?) (\w+(?:\s\w+)?) is ([^.,!?]{2,40})/i);
    if (favMatch) facts.push({ category: 'preferences', fact: `User's favorite ${favMatch[1]} is ${favMatch[2].trim()}` });

    // Food: "I love sushi and Mexican food"
    const foodMatch = text.match(/i (?:love|really like) ([\w]+(?:\s+and\s+[\w]+)?) food/i);
    if (foodMatch) facts.push({ category: 'preferences', fact: `User loves ${foodMatch[1]} food` });
    // Also: "love sushi", "love Mexican"
    const foodMatch2 = text.match(/(?:love|like) (sushi|pizza|ramen|tacos|pasta|burgers?|steak|seafood)/i);
    if (foodMatch2) facts.push({ category: 'preferences', fact: `User loves ${foodMatch2[1]}` });

    // Music: "into jazz and indie rock"
    const musicMatch = text.match(/(?:into|like|love|enjoy) ((?:jazz|rock|pop|hip[- ]?hop|indie(?: rock)?|classical|country|metal|punk|r&b|electronic)(?:\s+and\s+(?:jazz|rock|pop|hip[- ]?hop|indie(?: rock)?|classical|country|metal|punk|r&b|electronic))?)/i);
    if (musicMatch) facts.push({ category: 'preferences', fact: `User likes ${musicMatch[1]}` });

    // Hobby: "playing guitar", "I play basketball"
    const playMatch = text.match(/(?:i (?:play|used to play)|been playing) (\w+(?:\s\w+)?)/i);
    if (playMatch && !/you|it|that/i.test(playMatch[1])) {
      facts.push({ category: 'preferences', fact: `User plays ${playMatch[1]}` });
    }

    // Allergic
    const allergyMatch = text.match(/allergic to (\w+)/i);
    if (allergyMatch) facts.push({ category: 'life', fact: `User is allergic to ${allergyMatch[1]}` });

    // Coffee/drinks: "X cups of coffee", "X cups a day"
    const drinkMatch = text.match(/(\d+) cups? (?:of )?(coffee|tea|cocoa)/i);
    if (drinkMatch) {
      facts.push({ category: 'preferences', fact: `User drinks ${drinkMatch[1]} cups of ${drinkMatch[2]} daily` });
    } else if (/cups?.*(?:coffee|tea)/i.test(text) || /(?:coffee|tea).*cups?/i.test(text)) {
      const numMatch = text.match(/(\d+)\s*cups?/i);
      const bevMatch = text.match(/(coffee|tea)/i);
      if (numMatch && bevMatch) facts.push({ category: 'preferences', fact: `User drinks ${numMatch[1]} cups of ${bevMatch[1]} daily` });
    }

    // Learning — "learning something", "learning to trust you" are not facts (audit #809)
    const learnMatch = text.match(/\bi(?:'?m| am| started| have been|'ve been)? (?:started |been )?learning (\w+(?:\s\w+)?)/i);
    if (learnMatch && !/^(?:something|stuff|things?|more|it|that|this|how|to|about|from|a lot|so|you|your|what)\b/i.test(learnMatch[1])) {
      facts.push({ category: 'life', fact: `User is learning ${learnMatch[1]}` });
    }

    // Friend: "friend Tom", "best friend X"
    const friendMatch = text.match(/(?:best )?friend (\b[A-Z][a-z]+)/);
    if (friendMatch) facts.push({ category: 'life', fact: `User's friend is named ${friendMatch[1]}` });

    // Night owl
    if (/night owl/i.test(text)) facts.push({ category: 'identity', fact: 'User is a night owl' });

    // Zodiac: "I'm a Capricorn", "I'm a Leo"
    const zodiacMatch = text.match(/i'?m (?:a |an )?(capricorn|aquarius|pisces|aries|taurus|gemini|cancer|leo|virgo|libra|scorpio|sagittarius)\b/i);
    if (zodiacMatch) facts.push({ category: 'identity', fact: `User is a ${zodiacMatch[1]}` });

    // Books: "finished reading X", "reading X"
    const bookMatch = text.match(/(?:reading|finished reading|just read) ([A-Z][\w\s]{1,30}?)(?:[.,!]|$)/);
    if (bookMatch) facts.push({ category: 'preferences', fact: `User read ${bookMatch[1].trim()}` });

    // Cooking: "my specialty is X", "I cook"
    const cookMatch = text.match(/(?:specialty|speciality) is (?:homemade )?(\w+(?:\s\w+)?)/i);
    if (cookMatch) facts.push({ category: 'preferences', fact: `User's cooking specialty is ${cookMatch[1]}` });

    // Dog breed: "getting a X", "maybe a X"
    const breedMatch = text.match(/getting (?:a )?(?:second )?(?:dog,? )?(?:maybe )?(?:a )?(golden retriever|labrador|poodle|bulldog|beagle|husky)/i);
    if (breedMatch) facts.push({ category: 'life', fact: `User wants to get a ${breedMatch[1]}` });
  }

  // After the names: with a name known it is only how to address him (saveExtractedFacts decides).
  const { name: asked, refused } = askedToBeCalled(messages, companionName);
  for (const word of refused) facts.push({ category: 'identity', fact: `User wants to be called ${word}`, refused: true });
  if (asked) facts.push({ category: 'identity', fact: `User wants to be called ${asked}`, selfStated: true });

  // Deduplicate
  const seen = new Set();
  return facts.filter(f => {
    const key = f.fact.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// -- AI-based chunk extraction ------------------------------------

async function extractFactsFromChunkAI(pool, conversationId, companionId, userId, messages, companionName) {
  const { rows: existingFacts } = await pool.query(
    'SELECT category, fact FROM companion_memories WHERE conversation_id = $1',
    [conversationId]
  );

  const existingText = existingFacts.length > 0
    ? `\nAlready known (do NOT repeat):\n${existingFacts.map(f => `- ${f.fact}`).join('\n')}`
    : '';

  const cleanMsg = (text) => text.replace(/\*[^*]+\*/g, '').replace(/^["']|["']$/g, '').trim();
  const messagesText = messages.map(m => `- ${cleanMsg(m.content)}`).join('\n');

  const systemPrompt = buildExtractionPrompt(companionName, existingText);

  const { plainChatCompletion, getAISettings, SERVICE_MODEL, PROVEN_CHAT_MODEL } = require('./ai');
  const settings = await getAISettings();
  const extractionModel = settings.memory_extraction_model || SERVICE_MODEL;
  const ask = (model) => plainChatCompletion(systemPrompt, [
    { role: 'user', content: `Chat messages:\n${messagesText}` },
  ], { model });
  let result = await ask(extractionModel);
  // «Nothing to remember» is checked once: on Russian lines the smaller model said it of a full introduction 1 time in 3 (#2810).
  if (extractionModel !== PROVEN_CHAT_MODEL && /\[\s*\]/.test(result?.content || '')) result = await ask(PROVEN_CHAT_MODEL);

  if (!result || !result.content) return 0;

  let factsJson;
  try {
    let text = result.content.trim();
    const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fenceMatch) text = fenceMatch[1].trim();
    const arrayMatch = text.match(/\[[\s\S]*\]/);
    if (arrayMatch) text = arrayMatch[0];
    factsJson = JSON.parse(text);
  } catch {
    // Fallback: extract fact strings from malformed output
    const factStrings = result.content.match(/["']([^"']{5,200})["']/g);
    if (factStrings && factStrings.length > 0) {
      factsJson = factStrings.map(s => {
        const fact = s.replace(/^["']|["']$/g, '').trim();
        let category = 'life';
        if (/\b(name|age|birthday|born|zodiac|years old|nationality|from )\b/i.test(fact)) category = 'identity';
        else if (/\b(favorite|loves|likes|prefers|enjoys|hobby|food|music|movie|season|book)\b/i.test(fact)) category = 'preferences';
        else if (/\b(calls|addresses|pet name|roleplay persona|roleplay name|refers to .* as)\b/i.test(fact)) category = 'relationship';
        else if (/\b(kink|scenario|roleplay theme|narrative|family rp|hypnosis|submission|dominance|intimate)\b/i.test(fact)) category = 'intimacy';
        return { category, fact };
      });
    } else {
      console.warn('[memory] failed to parse facts JSON:', result.content.slice(0, 200));
      return 0;
    }
  }

  if (!Array.isArray(factsJson) || factsJson.length === 0) return 0;

  await trackConsumption({
    userId, companionId,
    provider: 'openrouter', model: 'memory', callType: 'memory',
    inputTokens: result.inputTokens || 0, outputTokens: result.outputTokens || 0,
    costUsd: result.costUsd || 0,
    metadata: { type: 'fact_extraction', factsCount: factsJson.length },
  });

  return saveExtractedFacts(pool, conversationId, factsJson.slice(0, 8).flatMap(tidyFact), messages[messages.length - 1]?.id);
}

// -- Save facts to DB (shared by regex + AI) ----------------------

// Extended categories: 'relationship' captures address style / pet names /
// user's roleplay persona; 'intimacy' captures kinks and recurring RP themes.
// Both are level-gated in buildMemoryContext — extraction is unconditional.
const VALID_CATEGORIES = new Set(['identity', 'preferences', 'life', 'relationship', 'intimacy']);

// Reject junk facts that are conversation events or passing scene beats, not lasting facts about the user.
// Note: intimacy PREFERENCES are allowed ("likes being dominated") — what happened in one scene is not
// (audit #809: 68% of stored facts were role-play beats like "User initiates … during the scene").
const JUNK_RES = [
  /^user is learning (?:something|stuff|things?|more|it|that|this|how|to|about|a lot|so)\b/i,
  /^user (?:mentioned|talked about|said|told|asked|answered|replied|responded|continued|returned)\b/i,
  /^user (?:wants|asked for|requests?|requested) (?:a |another |to see |more )?(?:photo|pic|picture|video|selfie|nude)s?\b/i,
  /^user is (?:currently|now|right now|waiting|about to|getting|starting to|in the middle of)\b/i,
  /\b(?:right now|at the moment|this time|in this scene|during this scene|in the current scene|in this moment)\b/i,
  // A physical beat narrated in one scene ("User kisses Lily's neck", "User slides his hand …")
  /^user (?:kisses|kissed|touches|touched|grabs|grabbed|pulls|pulled|pushes|pushed|presses|pressed|slides|slid|lifts|lifted|thrusts|thrusted|moves|moved|reaches|reached|leans|leaned|carries|carried|lays|laid|holds|held|strokes|stroked|licks|licked|bites|bit|spanks|spanked|undresses|undressed|removes|removed|walks|walked|sits|sat|stands|stood|wakes|woke|hugs|hugged|cums|came|climaxe[sd]|finishe[sd])\b/i,
  /^user (?:narrates|narrated|describes|described|initiates|initiated|directs|directed|shares|shared|experiences|experienced|expresses|expressed|engages in sexually|verbalizes|uses highly)\b/i,
  /^user (?:is|was|feels|felt) (?:aroused|horny|turned on|hard|wet|excited|nervous|happy|sad|tired|sleepy|bored|lonely|desperate)\b/i,
  /\bwhile pretending\b/i,
];

function isJunkFact(fact) {
  if (fact.length < 10) return true;
  const lower = fact.toLowerCase();
  const junkPrefixes = [
    'user agrees', 'user expresses', 'user is waiting', 'user says',
    'user asked', 'user responded', 'user is patient',
    'user expects', 'user is engaged in', 'user is trying',
    'user states that', 'user is comfortable', 'user is defensive',
    'user feels conflicted', 'user believes', 'user questions',
    'user no longer',
  ];
  if (junkPrefixes.some(p => lower.startsWith(p))) return true;
  // Reject placeholders
  if (/not mentioned|not specified|not provided|not stated|unknown|n\/a/i.test(fact)) return true;
  if (JUNK_RES.some(re => re.test(fact))) return true;
  return false;
}

// "User's name is X", "User is named X", "User goes by X" — one name per chat.
const NAME_FACT_RE = /^user(?:'s|s)?\s+(?:(?:real |first |actual )?name\s+is|is\s+(?:named|called)|goes\s+by)\s+["']?(\p{L}[\p{L}\p{M}'’-]{1,19})["']?\s*\.?$/iu;

function nameFromFact(fact) {
  const m = String(fact || '').trim().match(NAME_FACT_RE);
  return m ? m[1].charAt(0).toUpperCase() + m[1].slice(1) : null;
}

// "User wants to be called Captain" — one per chat; what he is called in one scene is not a request.
const ADDRESS_FACT_RE = /^user (?:(?:wants|prefers|likes|would like|asks) to be (?:called|addressed as)|(?:wants|asks|would like) \p{L}+ to call him) (?!by\b)["'“‘]?(.{1,40}?)["'”’]?(?: by \p{L}+)?\.?$/iu;
const addressFromFact = (fact) => String(fact || '').trim().match(ADDRESS_FACT_RE)?.[1] || null;
const sameWord = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();

/** A name in a remembered fact: also «Мария», «محمد», «José». */
const isFactName = (name, opts) => isPlausibleName(name, opts)
  || (/[^A-Za-z'’-]/.test(name) && !notAName(name, opts) && !NAME_STOPWORDS.has(name.toLowerCase()));

const NAME_AND_MORE_RE = /^(user's (?:real |first |actual )?name is \p{L}[\p{L}\p{M}'’-]{1,19})(?:\s*\([^)]*\))?(?:(?:,\s*(?:and\s+)?|\s+and\s+)(?:he\s+)?(.+))?$/iu;
/** The model's line as the rest of the memory reads it: about «User», his name apart from the rest (#2810). */
function tidyFact(item) {
  const category = item?.category;
  if (typeof item?.fact !== 'string') return [];
  const fact = item.fact.trim().replace(/^his\s/i, "User's ").replace(/^he\s/i, 'User ');
  const [, name, rest] = fact.replace(/\.$/, '').match(NAME_AND_MORE_RE) || [];
  if (!name) return [{ category, fact }];
  return [{ category, fact: name }, ...(rest ? [{ category, fact: `User ${/^\d/.test(rest) ? 'is ' : ''}${rest}` }] : [])];
}

// Extract a dedup key from a fact: use the subject + topic words (not just "User")
// "User's name is Vasily" → "user's name"
// "User is a software engineer" → "user software engineer"
// "User's favorite movie is Interstellar" → "user's favorite movie"
function factKey(fact) {
  if (nameFromFact(fact)) return "user's name";
  if (addressFromFact(fact)) return 'wants to be called';
  const lower = fact.toLowerCase();
  // Try "User's X is Y" pattern — key = "user's x"
  const possessiveMatch = lower.match(/^user'?s?\s+(\w+(?:\s+\w+)?)\s+(?:is|are)\b/);
  if (possessiveMatch) return `user's ${possessiveMatch[1]}`;
  // Try "User is a/an X" — key = first noun after article
  const isAMatch = lower.match(/^user\s+(?:is|are)\s+(?:a|an)\s+(.{3,30}?)(?:\s+(?:from|in|at|who|,|$))/);
  if (isAMatch) return `user is ${isAMatch[1].trim()}`;
  // Try "User verb X" — key = verb + first word
  const verbMatch = lower.match(/^user\s+(\w+(?:\s+\w+)?(?:\s+\w+)?)/);
  if (verbMatch) return verbMatch[1].trim();
  // Fallback: first 5 words
  return lower.split(/\s+/).slice(0, 5).join(' ');
}

const SIM_STOP = new Set(['user', 'users', "user's", 'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'with', 'for',
  'is', 'are', 'was', 'his', 'her', 'their', 'him', 'he', 'she', 'they', 'them', 'that', 'this', 'as', 'by', 'at',
  'during', 'often', 'frequently', 'regularly', 'recurring', 'recurrently', 'repeatedly', 'usually', 'always', 'also',
  'very', 'really', 'likes', 'like', 'enjoys', 'enjoy', 'prefers', 'prefer', 'loves', 'love']);

function stem(w) {
  return w.replace(/(?:ing|ed|es|s)$/, '').replace(/(.)\1$/, '$1');
}

function factTokens(fact) {
  return [...new Set(String(fact || '').toLowerCase().replace(/[^a-z0-9'\s]/g, ' ').split(/\s+/)
    .filter(w => w.length > 1 && !SIM_STOP.has(w)).map(stem).filter(w => w.length > 1))];
}

/**
 * How alike two facts are, 0..1: the larger of word overlap (Jaccard) and how much of the shorter
 * fact the longer one contains. "User enjoys sibling roleplay" vs "User frequently enjoys sibling
 * roleplay scenarios" → about 0.67 / 1.0.
 */
function factSimilarity(a, b) {
  const ta = factTokens(a);
  const tb = factTokens(b);
  if (!ta.length || !tb.length) return 0;
  const setB = new Set(tb);
  const overlap = ta.filter(t => setB.has(t)).length;
  const jac = overlap / (ta.length + tb.length - overlap);
  const contain = Math.min(ta.length, tb.length) >= 3 ? overlap / Math.min(ta.length, tb.length) : 0;
  return Math.max(jac, contain);
}

const NEAR_DUPLICATE = 0.6;
// Intimacy facts beyond this per chat replace the oldest intimacy fact instead of growing the list.
const MAX_INTIMACY_FACTS = 12;

/**
 * Store facts. A fact that matches an existing one by key, or nearly by wording, updates it.
 * The user's name is special: one per chat, and only the user himself ("my name is X") can change it —
 * a role-play side character calling him another name does not (audit #809). "Call me X" is his name only
 * while no name is known; after that it is a fact of its own, one per chat (#3022).
 */
async function saveExtractedFacts(pool, conversationId, factsJson, lastMessageId) {
  let saved = 0;
  let profileName;
  const readProfileName = async () => {
    if (profileName !== undefined) return;
    const { rows: pr } = await pool.query(
      `SELECT up.display_name FROM conversations c LEFT JOIN user_profile up ON up.user_id = c.user_id WHERE c.id = $1`,
      [conversationId]).catch(() => ({ rows: [] }));
    profileName = pr[0]?.display_name || null;
  };
  const forget = (rows) => rows.length && pool.query('DELETE FROM companion_memories WHERE id::text = ANY($1::text[])', [rows.map((r) => String(r.id))]);

  for (const item of factsJson) {
    if (!item || !item.category || !item.fact) continue;
    let category = String(item.category).toLowerCase().trim();
    let fact = String(item.fact).trim();
    if (!VALID_CATEGORIES.has(category)) continue;
    if (!fact || fact.length > 500) continue;
    if (isJunkFact(fact)) continue;

    let match = null;
    const address = addressFromFact(fact);
    if (address) {
      await readProfileName();
      const { rows } = await pool.query('SELECT id, fact FROM companion_memories WHERE conversation_id = $1', [conversationId]);
      const requests = rows.filter((r) => addressFromFact(r.fact));
      if (item.refused) { await forget(requests.filter((r) => sameWord(addressFromFact(r.fact), address))); continue; }
      const name = rows.map((r) => nameFromFact(r.fact)).find(Boolean) || profileName;
      if (name ? sameWord(name, address) : item.selfStated) {
        await forget(requests);
        fact = `User's name is ${address}`;
      } else {
        match = requests[0];
        await forget(requests.slice(1));
      }
    }

    const newName = nameFromFact(fact);
    if (newName) {
      if (!item.selfStated) await readProfileName();
      const known = !!profileName && profileName.toLowerCase() === newName.toLowerCase();
      if (!isFactName(newName, { self: item.selfStated || known })) continue;
      category = 'identity';
      fact = `User's name is ${newName}`;
      const { rows: allFacts } = await pool.query(
        `SELECT id, fact FROM companion_memories WHERE conversation_id = $1`, [conversationId]);
      const nameRows = allFacts.filter(e => nameFromFact(e.fact));
      if (nameRows.length) {
        const same = nameRows.find(e => nameFromFact(e.fact).toLowerCase() === newName.toLowerCase());
        if (same) {
          await pool.query(`UPDATE companion_memories SET updated_at = NOW() WHERE id = $1`, [same.id]);
          continue;
        }
        if (!item.selfStated) continue; // someone in the story called him that — keep his name
        await pool.query(
          `UPDATE companion_memories SET fact = $1, category = 'identity', updated_at = NOW(), source_message_id = $2 WHERE id = $3`,
          [fact, lastMessageId, nameRows[0].id]);
        await forget(nameRows.slice(1));
        // The name before it was only «call me Captain»: now that his real one is known, it stays as a request.
        const before = nameFromFact(nameRows[0].fact);
        const { rows: said } = await pool.query(
          `SELECT content FROM messages WHERE conversation_id = $1 AND role = 'user' AND content ILIKE '%call%me%' ORDER BY created_at`, [conversationId]);
        if (allFacts.some(e => addressFromFact(e.fact)) || !sameWord(askedToBeCalled(said).name, before)) continue;
        fact = `User wants to be called ${before}`;
      }
      // No name yet: a guessed name must agree with the name in his profile, when there is one.
      else if (!item.selfStated && profileName && !known) continue;
    }

    const { rows: existing } = await pool.query(
      `SELECT id, fact FROM companion_memories WHERE conversation_id = $1 AND category = $2`,
      [conversationId, category]
    );

    const key = factKey(fact);
    if (!match) match = existing.find(e => factKey(e.fact) === key);
    if (!match && !newName && !address) {
      let best = 0;
      for (const e of existing) {
        if (nameFromFact(e.fact) || addressFromFact(e.fact)) continue;
        const sim = factSimilarity(fact, e.fact);
        if (sim >= NEAR_DUPLICATE && sim > best) { best = sim; match = e; }
      }
    }

    if (match) {
      await pool.query(
        `UPDATE companion_memories SET fact = $1, category = $4, updated_at = NOW(), source_message_id = $2 WHERE id = $3`,
        [fact, lastMessageId, match.id, category]
      );
    } else {
      if (category === 'intimacy' && existing.length >= MAX_INTIMACY_FACTS) {
        await pool.query(
          `DELETE FROM companion_memories WHERE id = (
             SELECT id FROM companion_memories WHERE conversation_id = $1 AND category = 'intimacy'
             ORDER BY updated_at ASC LIMIT 1)`, [conversationId]);
      } else {
        const { rows: totalCount } = await pool.query(
          `SELECT COUNT(*) as cnt FROM companion_memories WHERE conversation_id = $1`,
          [conversationId]
        );
        if (parseInt(totalCount[0].cnt) >= MAX_FACTS) {
          await pool.query(
          // Who the user is (name, age, job) is rarely repeated, so it went first under the old
          // least-recently-touched rule (audit #809: 38 capped chats without a name) — evict it last;
          // scene-ish intimacy facts go first.
          `DELETE FROM companion_memories WHERE id = (
              SELECT id FROM companion_memories WHERE conversation_id = $1
              ORDER BY (category = 'identity'), (category <> 'intimacy'), updated_at ASC LIMIT 1
            )`, [conversationId]
          );
        }
      }
      await pool.query(
        `INSERT INTO companion_memories (conversation_id, category, fact, source_message_id) VALUES ($1, $2, $3, $4)`,
        [conversationId, category, fact, lastMessageId]
      );
      saved++;
    }
  }
  return saved;
}

/**
 * The fact-extraction instructions. Lasting facts about the USER go here; what happened in a scene
 * belongs to the conversation summaries, not to memory.
 */
function buildExtractionPrompt(companionName, existingText = '') {
  return `You keep ${companionName}'s long-term memory about the USER (the human). "${companionName}" is the AI girlfriend, NOT the user.
From the user's messages below, pick out only LASTING facts — things still true next month — that help her know him.
Return a JSON array of objects with "category" and "fact" keys. Return [] when there is nothing lasting. At most 5 facts.

Categories:
- identity     — his real name, age, birthday, where he lives or is from, nationality, languages
- life         — job, studies, family members, children, pets, health, daily routine, goals, important events in his life
- preferences  — tastes (food, music, films, sports, hobbies), what he likes in her, boundaries ("doesn't want to be called daddy")
- relationship — pet names between them, what he calls her, milestones of their relationship ("said I love you for the first time on 3 Dec")
- intimacy     — a GENERAL, recurring preference or kink, in one short line ("likes being dominated", "enjoys slow romantic scenes")

DO NOT EXTRACT:
- Anything that happened inside a role-play or intimate scene: actions, positions, places, clothes, who did what to whom, how he reached climax. These belong to the story, not to memory.
- Names, jobs or relatives of role-play characters, or a name someone in the story calls him. Only a name he gives as his own ("my name is…", "call me…"). When he gives his name and also asks to be called something else, keep both: "User's name is Mark" and "User wants to be called Captain".
- One-off requests ("wants a photo"), passing moods ("is tired today"), conversation events ("asked", "agreed", "continued").
- Vague lines ("User is learning something", "User initiates explicit content", "User is focused on affection").
- Anything already known (see below) — not even reworded.

Good:
[
  {"category":"identity","fact":"User's name is Alex"},
  {"category":"life","fact":"User works night shifts as a nurse"},
  {"category":"life","fact":"User has a daughter named Mia"},
  {"category":"preferences","fact":"User loves sushi and old rock music"},
  {"category":"relationship","fact":"User calls ${companionName} 'sunshine'"},
  {"category":"intimacy","fact":"User likes slow, romantic intimate scenes"}
]
Bad (never return these): "User kisses ${companionName}'s neck", "User pulls her onto the bed", "User wants a selfie", "User is learning something", "User is called Captain by the crew".

Every fact is one short English sentence that starts with "User". His name is a fact of its own with nothing added, spelled the way he wrote it: "User's name is Олег" — no translation in brackets, no city or age beside it.
Only facts that are explicitly stated. Do NOT invent.
${existingText}`;
}

// -- Summary generation ------------------------------------------

async function generateSummary(pool, conversationId, companionId, userId) {
  const { rows: lastSummary } = await pool.query(
    `SELECT message_range_end FROM conversation_summaries
     WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [conversationId]
  );

  let messagesQuery, params;
  if (lastSummary.length > 0) {
    messagesQuery = `SELECT id, role, content FROM messages
      WHERE conversation_id = $1 AND created_at > (SELECT created_at FROM messages WHERE id = $2)
      ORDER BY created_at ASC LIMIT 30`;
    params = [conversationId, lastSummary[0].message_range_end];
  } else {
    messagesQuery = `SELECT id, role, content FROM messages
      WHERE conversation_id = $1
      ORDER BY created_at ASC LIMIT 30 OFFSET 1`;
    params = [conversationId];
  }

  const { rows: messages } = await pool.query(messagesQuery, params);
  if (messages.length < 5) return;

  const cleanMsg = (text) => text.replace(/\*[^*]+\*/g, '').replace(/^["']|["']$/g, '').trim();
  const messagesText = messages.map(m => `${m.role}: ${cleanMsg(m.content)}`).join('\n');

  const systemPrompt = `TASK: Write a 2-3 sentence summary of the conversation below. Focus on what the USER shared about themselves and key topics discussed.
RULES: Use third person ("The user", "the companion"). No roleplay. No quotes. No asterisks. Just plain factual sentences.
FORMAT: Return ONLY the summary text, nothing else.`;

  const { plainChatCompletion, getAISettings, SERVICE_MODEL } = require('./ai');
  const settings = await getAISettings();
  const extractionModel = settings.memory_extraction_model || SERVICE_MODEL;
  const result = await plainChatCompletion(systemPrompt, [
    { role: 'user', content: `CONVERSATION LOG:\n${messagesText}\n\nSUMMARY:` },
  ], { model: extractionModel });

  if (!result || !result.content) return;

  let summary = result.content
    .replace(/\*[^*]+\*/g, '')
    .replace(/^["']|["']$/g, '')
    .trim();
  const sentences = summary.match(/[^.!?]+[.!?]+/g);
  if (sentences && sentences.length > 3) {
    summary = sentences.slice(0, 3).join('').trim();
  }
  if (summary.length < 10 || summary.length > 1500) return;

  await trackConsumption({
    userId, companionId,
    provider: 'openrouter', model: 'memory', callType: 'memory',
    inputTokens: result.inputTokens || 0, outputTokens: result.outputTokens || 0,
    costUsd: result.costUsd || 0,
    metadata: { type: 'summary', messageCount: messages.length },
  });

  await pool.query(
    `INSERT INTO conversation_summaries (conversation_id, summary, message_range_start, message_range_end, message_count)
     VALUES ($1, $2, $3, $4, $5)`,
    [conversationId, summary, messages[0].id, messages[messages.length - 1].id, messages.length]
  );

  console.log(`[memory] generated summary (${messages.length} msgs) for conversation ${conversationId}`);
}

// -- User-level context (cross-conversation) ---------------------

/**
 * Build the user-level context block injected alongside conversation memory.
 * Returns a short "WHO YOU ARE TALKING TO:" section or empty string.
 *
 * Level gating happens HERE, not at storage: at level 0, kink_tags are
 * omitted from the rendered block. Relationship info ("calls you 'big sis'")
 * is always included — it's address style, not content.
 */
async function buildUserContext(userId, opts = {}) {
  if (!userId) return '';
  const pool = getPool();
  if (!pool) return '';
  const level = Number.isFinite(opts.level) ? opts.level : 2;

  try {
    const { rows } = await pool.query(
      `SELECT display_name, preferred_style, kink_tags, narrative_voice,
              typical_message_length, timezone, age_band, preferred_language,
              preferred_media_type, response_depth, preferred_companion_style
       FROM user_profile WHERE user_id = $1`,
      [userId]
    );
    const p = rows[0];
    if (!p) return '';

    const lines = [];
    if (p.display_name) lines.push(`- Name: ${p.display_name} (you already know it — NEVER ask his name again; use it unless he asked to be called something else)`);
    if (p.preferred_language) lines.push(`- Language: ${p.preferred_language} (mirror this unless the user switches)`);
    if (p.preferred_style) lines.push(`- Style: ${p.preferred_style}`);
    if (p.response_depth) lines.push(`- Response depth: ${p.response_depth}`);
    if (p.preferred_media_type) lines.push(`- Media preference: ${p.preferred_media_type}`);
    if (p.preferred_companion_style) lines.push(`- Companion style: ${p.preferred_companion_style}`);
    if (p.narrative_voice) lines.push(`- Narrative voice: ${p.narrative_voice}`);
    if (p.typical_message_length) lines.push(`- Message length: ${p.typical_message_length}`);
    if (level > 0 && Array.isArray(p.kink_tags) && p.kink_tags.length > 0) {
      lines.push(`- Preferences: ${p.kink_tags.join(', ')}`);
    }
    if (lines.length === 0) return '';
    return '\nWHO YOU ARE TALKING TO:\n' + lines.join('\n') + '\n';
  } catch (err) {
    console.warn('[memory] buildUserContext error:', err.message);
    return '';
  }
}

// -- Summary compaction: summary-of-summaries --------------------

/**
 * When a conversation accumulates META_SUMMARY_THRESHOLD summaries, compact
 * the oldest META_SUMMARY_BATCH into one meta-summary. Prevents unbounded
 * growth of the conversation_summaries table for long-running relationships.
 */
async function maybeCompactOldSummaries(pool, conversationId, companionId, userId) {
  const { rows: all } = await pool.query(
    `SELECT id, summary, message_range_start, message_range_end, message_count, created_at
     FROM conversation_summaries
     WHERE conversation_id = $1
     ORDER BY created_at ASC`,
    [conversationId]
  );
  if (all.length < META_SUMMARY_THRESHOLD) return;

  const oldest = all.slice(0, META_SUMMARY_BATCH);
  const combinedText = oldest.map((s, i) => `Part ${i + 1}: ${s.summary}`).join('\n');
  const totalMessages = oldest.reduce((n, s) => n + (s.message_count || 0), 0);

  const systemPrompt = `Combine these conversation summaries into one concise paragraph (3-4 sentences max). Keep the most important facts about the user and key events. Use third person.`;

  const { plainChatCompletion, getAISettings, SERVICE_MODEL } = require('./ai');
  try {
    const settings = await getAISettings();
    const model = settings.memory_extraction_model || SERVICE_MODEL;
    const result = await plainChatCompletion(systemPrompt, [
      { role: 'user', content: combinedText },
    ], { model });
    if (!result || !result.content) return;

    const meta = result.content.replace(/\*[^*]+\*/g, '').trim();
    if (meta.length < 20 || meta.length > 1500) return;

    await trackConsumption({
      userId, companionId,
      provider: 'openrouter', model: 'memory', callType: 'memory',
      inputTokens: result.inputTokens || 0, outputTokens: result.outputTokens || 0,
      costUsd: result.costUsd || 0,
      metadata: { type: 'meta_summary', compacted: oldest.length, totalMessages },
    });

    // Replace the oldest batch with the meta-summary — keep the earliest
    // message_range_start and the last batch's message_range_end so range
    // math elsewhere stays intact.
    await pool.query('BEGIN');
    try {
      await pool.query(
        `DELETE FROM conversation_summaries WHERE id = ANY($1::int[])`,
        [oldest.map(s => s.id)]
      );
      await pool.query(
        `INSERT INTO conversation_summaries (conversation_id, summary, message_range_start, message_range_end, message_count, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          conversationId, meta,
          oldest[0].message_range_start,
          oldest[oldest.length - 1].message_range_end,
          totalMessages,
          oldest[0].created_at,
        ]
      );
      await pool.query('COMMIT');
      console.log(`[memory] compacted ${oldest.length} old summaries into meta-summary for conversation ${conversationId}`);
    } catch (e) {
      await pool.query('ROLLBACK');
      throw e;
    }
  } catch (err) {
    console.warn('[memory] meta-summary compaction failed:', err.message);
  }
}

// -- Helpers -----------------------------------------------------

function timeAgo(date) {
  const now = new Date();
  const d = new Date(date);
  const diffMs = now - d;
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMins < 60) return 'just now';
  if (diffHours < 24) return `${diffHours}h ago`;
  if (diffDays === 1) return 'yesterday';
  if (diffDays < 7) return `${diffDays} days ago`;
  if (diffDays < 30) return `${Math.floor(diffDays / 7)} weeks ago`;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

module.exports = {
  buildMemoryContext,
  buildUserContext,
  processMemory,
  // Exposed for tests
  detectDisplayName,
  asksHisName,
  nameFromAnswer,
  nameSheTookUp,
  rememberName,
  isPlausibleName,
  maybeCompactOldSummaries,
  isJunkFact,
  tidyFact,
  buildExtractionPrompt,
  factSimilarity,
  nameFromFact,
  saveExtractedFacts,
  addressFromFact,
  updateUserProfile,
  extractFacts,
  extractFactsWithRegex,
  extractFactsFromChunkAI,
};
