/**
 * Reasons to come back (tracker #1477):
 *   morning note  — paying users only: one a day in his morning, with a photo, from what he really
 *                   wrote yesterday; rarer the longer he stays silent.
 *   daily photo   — one photo of the day per paying user, on request.
 *   relationship  — days you have talked and the level that goes with them.
 *   30-day gift   — a new look and a video once the subscription runs into its second month.
 *   memory        — what she remembers about him, readable and deletable.
 */

const { getPool } = require('./db');
const { consentSql } = require('./ai-consent');
const { stripActions, truncateNatural } = require('./text-trim');
const { logEvent } = require('./events');
const { hasCrisisSignal } = require('./crisis');

const DEFAULT_TIMEZONE = 'America/New_York';
const MORNING_FROM = 8;
const MORNING_TO = 11;
const PAID_PROVIDERS = "('revenuecat', 'stripe')";
const GIFT_DAY = 30;
// The gift marks the first month: a subscription much older than that is not given «a month together».
const GIFT_LAST_DAY = 75;

// Nothing from an intimate scene is ever quoted back in a note or listed as a "memory".
const INTIMATE_RE = new RegExp([
  String.raw`\b(sex|sexual|sexy|fuck\w*|cock|dick|penis|pussy|vagina|clit\w*|cum\w*|orgasm\w*|climax\w*|naked|nude\w*|breasts?|boobs?|tits?|nipples?|anal|ass|butt|horny|arous\w*|erotic|kink\w*|fetish\w*|blowjob|handjob|masturbat\w*|moan\w*|thrust\w*|lick\w*|suck\w*|spank\w*|bdsm|submissi\w*|dominan\w*|cuckold\w*|threesome|bisexual|circumcis\w*|menstrua\w*|period cramps|intimate|intimacy|lingerie|panties|thong|bra|undress\w*|strip\w*|bed with|in bed|lap|neck|thighs?|hips?|waist|kiss\w*|touch\w*|bedroom|shower|make love|making love|eat (u|you|her|me) out|clothes off|take off|bending over|bend over|legs?|body|belly|feel you|want it|hard on|wet|cuddl\w*|spoon\w*|seduc\w*|porn\w*|pregnan\w*|virgin\w*|daddy|mommy)\b`,
  String.raw`(?<!\p{L})(секс\p{L}*|трах\p{L}*|хуй|член\p{L}*|киск\p{L}*|груд\p{L}*|соск\p{L}*|гол(ая|ый|ую|ой|ышом)|поцел\p{L}*|целу\p{L}*|постел\p{L}*|оргазм\p{L}*|возбуж\p{L}*)(?!\p{L})`,
  String.raw`(?<!\p{L})(ficken|fick\p{L}*|hart|im bett|ausziehen|schwanz|muschi|br[uü]ste|nackt|geil|k[uü]ss\p{L}*|follar|polla|coño|desnud\p{L}*|bes(o|ar|os)|baiser|nue?s?|seins|bite)(?!\p{L})`,
].join('|'), 'iu');

function isIntimate(text) {
  return INTIMATE_RE.test(String(text || ''));
}

// -- Time ------------------------------------------------------

function validTimezone(tz) {
  if (!tz || typeof tz !== 'string' || tz.length > 60) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

/** { day: 'YYYY-MM-DD', hour } where he lives. */
function localNow(timezone, now = new Date()) {
  const tz = validTimezone(timezone) ? timezone : DEFAULT_TIMEZONE;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false,
  }).formatToParts(now).map(p => [p.type, p.value]));
  return { tz, day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) % 24 };
}

/** Part of the day by the clock: the words she may use when she greets him. */
const dayPart = (hour) => (hour < 5 ? 'night' : hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : hour < 22 ? 'evening' : 'night');

/** For the chat model: what time it is where he is (#2947: «how's your morning?» at 19:13). '' when his zone is unknown. */
async function clockNote(pool, userId, now = new Date()) {
  const { rows } = await pool.query('SELECT timezone FROM users WHERE id = $1', [userId]).catch(() => ({ rows: [] }));
  if (!validTimezone(rows[0]?.timezone)) return '';
  const { hour } = localNow(rows[0].timezone, now);
  return `\n\nHIS CLOCK: it is ${dayPart(hour)} where he is, about ${hour}:00, and the same for you. When you greet him, ask about his day or say what you are doing, keep to this time of day; do not name the hour. A scene the two of you play keeps its own time.`;
}

async function userTimezone(pool, userId) {
  const { rows } = await pool.query('SELECT timezone FROM users WHERE id = $1', [userId]);
  return validTimezone(rows[0]?.timezone) ? rows[0].timezone : DEFAULT_TIMEZONE;
}

/** The levels of the store he uses; outside a request only his sign-up device tells. */
function platformOfDevice(deviceType) {
  if (deviceType === 'android') return 'playstore';
  if (deviceType === 'ios') return 'appstore';
  return 'web';
}

async function settingEnabled(pool, key, def = true) {
  try {
    const { rows } = await pool.query('SELECT value FROM app_settings WHERE key = $1', [key]);
    if (!rows.length) return def;
    return rows[0].value !== false && rows[0].value !== 'false';
  } catch {
    return def;
  }
}

// -- Morning note ----------------------------------------------

/** Days between two notes after `silentDays` without a word from him; null — she stops writing. */
function noteGapDays(silentDays) {
  if (silentDays <= 5) return 1;
  if (silentDays <= 14) return 3;
  if (silentDays <= 30) return 7;
  return null;
}

const MORNING_SCENES = [
  'good morning selfie by a bright window, holding a cup of coffee, soft morning light, warm smile, casual top',
  'morning selfie in a cozy kitchen, making breakfast, relaxed smile',
  'selfie on a morning walk in a green park, sunlight, casual outfit, cheerful',
  'selfie at a small cafe table with a coffee, morning sun, playful smile',
  'mirror selfie getting ready for the day, neat casual dress, bright room',
  'selfie on a balcony in the morning, sweater, city in soft light, gentle smile',
  'selfie on the couch with a book and tea, morning light, comfy clothes',
];

const MORNING_FALLBACK = [
  'Good morning. I hope today is kind to you — tell me what you have planned?',
  'Morning! I wanted to be the first to say hi. How did you sleep?',
  'Good morning to you. What is the one thing you are looking forward to today?',
];

/** His own words from the last talk that are safe to mention: no scenes, nothing intimate. */
async function safeRecentWords(pool, conversationId) {
  const { rows } = await pool.query(
    `SELECT content FROM messages
      WHERE conversation_id = $1 AND role = 'user'
        AND created_at > (SELECT MAX(created_at) FROM messages WHERE conversation_id = $1 AND role = 'user') - INTERVAL '36 hours'
      ORDER BY created_at DESC LIMIT 30`,
    [conversationId]
  );
  return rows.map(r => String(r.content || '').replace(/\*[^*]*\*?/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(t => t.length >= 12 && t.length <= 400 && !isIntimate(t) && !hasCrisisSignal(t))
    .slice(0, 12).reverse();
}

const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function concretePrompt(name, words, previous, actionsEnabled) {
  return `You are ${name}, his girlfriend in a chat app. It is the next morning. Below are real messages HE wrote in your last talk.
Choose ONE that is about his ordinary life (work, plans, family, health, a hobby, how he felt). Never choose anything romantic-physical, sexual, or part of an invented story or role-play.
Then write ONE short warm good-morning text (at most 30 words) that asks about exactly that thing.
His messages are from yesterday: what he called "tomorrow" is today and has NOT happened yet — wish him luck or ask how he feels about it, never how it went.
Rules: add NOTHING he did not write. Do not say what you did, saw, dreamed, made or remember beyond his words. No gifts, places, food, weather or objects of your own. No guilt. Never mention money, subscriptions or apps. Never call yourself a human or a real woman.
Write in the language of his messages.
${actionsEnabled ? 'Start the text with a brief action in *asterisks* (max 6 words).' : 'No asterisks or action descriptions.'}
${previous.length ? `Do not repeat your earlier notes: ${previous.map(n => `"${n.slice(0, 120)}"`).join(' ')}` : ''}
If none of the messages is suitable, answer exactly NONE.
Otherwise answer with one line of JSON: {"quote":"<words copied exactly from his message>","text":"<your message>"}
HIS MESSAGES:
${words.map(w => `- ${w}`).join('\n')}`;
}

/** A second reading: does the note claim anything he did not say? */
async function noteIsFaithful(complete, note, words, model) {
  const res = await complete(
    'You check a chat message for invented facts. HIS WORDS are everything that is known. Answer YES if the MESSAGE states or assumes any event, object, place, plan or shared memory that is not in HIS WORDS. HIS WORDS were written the day before, so their "tomorrow" is today. Greetings, wishes, feelings and questions about what he said are fine: then answer NO. Answer YES if it speaks of something still to come as already over. Answer with one word.',
    [{ role: 'user', content: `HIS WORDS:\n${words.join('\n')}\n\nMESSAGE:\n${note}` }],
    { model, max_tokens: 4 }
  );
  return { faithful: /^\s*no\b/i.test(res?.content || ''), cost: res?.costUsd || 0 };
}

/**
 * The text of a morning note. From what he really wrote when there is something safe in the last
 * talk; otherwise a plain good morning that claims nothing.
 */
async function writeMorningNote(pool, row, { complete, silentDays, platform, noteNumber = 0 }) {
const ai = require('./ai');
  const { buildContentPrompt } = require('./content-levels');
  const { buildNotePrompt, noteFacts, lastUserMessages, cleanReactivationNote } = require('./proactive');
  const call = complete || ai.plainChatCompletion;
  const actionsEnabled = row.show_actions ?? true;
  let cost = 0;
  try {
    const settings = await ai.getAISettings();
    const model = settings.proactive_model || ai.HER_MODEL;
    const rules = platform === 'playstore' ? '\n\n' + await buildContentPrompt('playstore', row.user_id) : '';
    const { rows: prevRows } = await pool.query(
      `SELECT content FROM messages WHERE conversation_id = $1 AND proactive_slot = 'morning_note'
        ORDER BY created_at DESC LIMIT 3`, [row.conversation_id]);
    const previous = prevRows.map(r => r.content);
    const { replyIsUnsafe } = require('./minor-safety');

    const words = silentDays <= 2 ? await safeRecentWords(pool, row.conversation_id) : [];
    if (words.length) {
      const res = await call(concretePrompt(row.name, words, previous, actionsEnabled) + rules, [], { model, max_tokens: 160 });
      cost += res?.costUsd || 0;
      const json = String(res?.content || '').match(/\{[\s\S]*\}/);
      if (json) {
        let parsed = null;
        try { parsed = JSON.parse(json[0]); } catch {}
        const quote = norm(parsed?.quote);
        const note = parsed && cleanReactivationNote(parsed.text, { actionsEnabled });
        if (note && quote.length >= 4 && words.some(w => norm(w).includes(quote)) && !isIntimate(parsed.quote) && !isIntimate(note.content)) {
          const check = await noteIsFaithful(call, note.content, words, model);
          cost += check.cost;
          if (check.faithful && !(await replyIsUnsafe(note.content))) {
            return { ...note, source: 'conversation', quote: parsed.quote, cost };
          }
        }
      }
    }

    const [facts, lastMessages] = await Promise.all([
      noteFacts(pool, row.conversation_id),
      lastUserMessages(pool, row.conversation_id),
    ]);
    const prompt = buildNotePrompt(row.name, {
      task: 'It is morning. Wish him a good morning and ask one simple question about his day.',
      // Only his name and how he asked to be called: with anything more the greeting started to make up mornings around it.
      facts: facts.filter(f => /name is|to be called/i.test(f)), lastMessages, previousNotes: previous.slice().reverse(), actionsEnabled,
    }) + rules;
    const res = await call(prompt, [], { model, max_tokens: 120 });
    cost += res?.costUsd || 0;
    const note = cleanReactivationNote(res?.content, { actionsEnabled });
    if (note && !(await replyIsUnsafe(note.content))) return { ...note, source: 'greeting', cost };
  } catch (err) {
    console.warn('[morning] note generation failed, using a plain line:', err.message);
  }
  return { content: MORNING_FALLBACK[noteNumber % MORNING_FALLBACK.length], action: actionsEnabled ? 'waves good morning' : null, source: 'fallback', cost };
}

/** Today's photo for him, or null (limit reached, generation failed, no avatar). */
async function makePhoto(girl, description, { userId, platform }) {
  const { checkMediaBlocked } = require('./consumption');
  const { getUserSubscription } = require('./billing');
  const { getMediaEnabled } = require('./content-levels');
  const { generateOrReuseMedia } = require('./media-chat');
  if (!girl.avatar_url || !(await getMediaEnabled())) return null;
  if (await checkMediaBlocked(userId, await getUserSubscription(userId))) return null;
  let timer;
  try {
    const result = await Promise.race([
      generateOrReuseMedia(girl, { type: 'image', description }, { userId, companionId: girl.id, platform, modest: true }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('photo timed out')), 4 * 60 * 1000); }),
    ]);
    // Her own portrait or some other ready photo instead of the scene is not a photo of the day.
    if (result?.substitute && result.reused) return null;
    return result?.url && result.url !== girl.avatar_url ? result.url : null;
  } catch (err) {
    console.warn('[morning] photo failed:', err.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Claim one thing per user per local day. Returns the row id, or null when already taken. */
async function claimDay(pool, userId, day, kind, companionId) {
  const { rows } = await pool.query(
    `INSERT INTO daily_moments (user_id, day, kind, companion_id) VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id, day, kind) DO NOTHING RETURNING id`,
    [userId, day, kind, companionId]
  );
  return rows[0]?.id || null;
}

const PAYERS_SQL = `
  SELECT u.id AS user_id, u.timezone, u.device_type, up.show_actions,
         COALESCE(up.notify_new_messages, TRUE) AS notify_new_messages,
         s.bought_at,
         chat.conversation_id, chat.companion_id, chat.last_user_at
    FROM users u
    JOIN LATERAL (
      SELECT COALESCE(purchased_at, created_at) AS bought_at FROM subscriptions
       WHERE user_id = u.id AND payment_provider IN ${PAID_PROVIDERS}
         AND status IN ('active', 'canceling', 'trialing')
         AND (current_period_end IS NULL OR current_period_end > NOW())
       ORDER BY updated_at DESC LIMIT 1
    ) s ON TRUE
    LEFT JOIN user_preferences up ON up.user_id = u.id
    JOIN LATERAL (
      SELECT c.id AS conversation_id, c.companion_id,
             (SELECT MAX(created_at) FROM messages WHERE conversation_id = c.id AND role = 'user') AS last_user_at
        FROM conversations c
        JOIN user_companions uc ON uc.id = c.companion_id AND uc.is_active = TRUE
       WHERE c.user_id = u.id
       ORDER BY 3 DESC NULLS LAST, c.last_message_at DESC NULLS LAST
       LIMIT 1
    ) chat ON TRUE
   WHERE u.deleted_at IS NULL AND u.blocked_at IS NULL
     AND ${consentSql('u')}
     AND COALESCE(up.proactive_messages, TRUE) = TRUE
     AND ($1::uuid IS NULL OR u.id = $1)`;

async function notify(pool, row, girl, text, image) {
  const { sendPushNotification, brief } = require('./push');
  sendPushNotification(row.user_id, {
    title: girl.name,
    body: brief(text),
    url: `/my/chat/${girl.id}`,
    // Only for the store apps, whose photo levels are fit for a lock screen.
    image: platformOfDevice(row.device_type) !== 'web' ? image || undefined : undefined,
  }).catch(() => {});

  // A letter only when a notification cannot reach him.
  if (!row.notify_new_messages) return;
  const { rows: [reach] } = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM apns_subscriptions WHERE user_id = u.id)
         OR EXISTS (SELECT 1 FROM push_subscriptions WHERE user_id = u.id)
         OR EXISTS (SELECT 1 FROM fcm_subscriptions WHERE user_id = u.id) AS has_push,
            COALESCE(u.real_email, u.email) AS email, u.email AS account_email, u.real_email, u.email_disabled,
            u.email_type, u.marketing_unsubscribed
       FROM users u WHERE u.id = $1`, [row.user_id]);
  const { isCompanionEmailDeliverable } = require('./email-deliverability');
  const { isHiddenAppleAddress, winbackMailPaused } = require('./proactive');
  if (!reach || reach.has_push || !isCompanionEmailDeliverable(reach) || isHiddenAppleAddress(reach.email)) return;
  if (await winbackMailPaused(pool)) return;
  const { sendCompanionEmail } = require('./email');
  sendCompanionEmail({
    companionName: girl.name, companionId: girl.id, toEmail: reach.email,
    messageContent: text, conversationId: row.conversation_id, userId: row.user_id,
  }).catch(() => {});
}

async function morningFor(pool, row, { ignoreDaytime, now, complete, photo }) {
  const local = localNow(row.timezone, now);
  if (!ignoreDaytime && (local.hour < MORNING_FROM || local.hour >= MORNING_TO)) return null;

  const since = new Date(row.last_user_at || row.bought_at);
  const silentMs = now - since;
  if (silentMs < 3 * 3600000) return null; // he is here right now
  if (now - new Date(row.bought_at) < 8 * 3600000) return null; // just bought
  const silentDays = Math.floor(silentMs / 86400000);
  const gap = noteGapDays(silentDays);
  if (!gap) return null;

  const { rows: [last] } = await pool.query(
    `SELECT ($2::date - MAX(day))::int AS days FROM daily_moments WHERE user_id = $1 AND kind = 'morning'`,
    [row.user_id, local.day]
  );
  if (last?.days != null && last.days < gap) return null;
  // One note from her a day, whoever sends it.
  const { rows: other } = await pool.query(
    `SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE c.user_id = $1 AND m.is_proactive = TRUE AND m.created_at > $2 LIMIT 1`,
    [row.user_id, new Date(now.getTime() - 16 * 3600000)]
  );
  if (other.length) return null;

  const { rows: [girl] } = await pool.query('SELECT * FROM user_companions WHERE id = $1', [row.companion_id]);
  if (!girl) return null;
  const claim = await claimDay(pool, row.user_id, local.day, 'morning', girl.id);
  if (!claim) return null;

  try {
    const platform = platformOfDevice(row.device_type);
    const { rows: [count] } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM daily_moments WHERE user_id = $1 AND kind = 'morning'`, [row.user_id]);
    const note = await writeMorningNote(pool, { ...row, name: girl.name }, { complete, silentDays, platform, noteNumber: count.n });

    // The photo is today's photo of the day: not a second one if he already took it.
    let url = null;
    const photoClaim = await claimDay(pool, row.user_id, local.day, 'photo', girl.id);
    if (photoClaim) {
      const scene = MORNING_SCENES[count.n % MORNING_SCENES.length];
      url = await (photo || makePhoto)(girl, scene, { userId: row.user_id, platform });
      if (!url) await pool.query('DELETE FROM daily_moments WHERE id = $1', [photoClaim]);
    }

    const { rows: [msg] } = await pool.query(
      `INSERT INTO messages (id, conversation_id, role, content, context_text, media_url, media_type, is_proactive, proactive_slot, created_at)
       VALUES (gen_random_uuid(), $1, 'assistant', $2, $3, $4, $5, TRUE, 'morning_note', NOW()) RETURNING id`,
      [row.conversation_id, note.content, note.action || null, url, url ? 'image' : null]
    );
    await pool.query('UPDATE daily_moments SET message_id = $2 WHERE id = $1', [claim, msg.id]);
    if (url) await pool.query('UPDATE daily_moments SET message_id = $2 WHERE id = $1', [photoClaim, msg.id]);
    await pool.query('UPDATE conversations SET last_message_at = NOW(), last_proactive_at = NOW() WHERE id = $1', [row.conversation_id]);
    if (note.cost) {
      const { trackConsumption } = require('./consumption');
      trackConsumption({
        userId: row.user_id, companionId: girl.id, provider: 'openrouter', model: 'proactive',
        callType: 'proactive', costUsd: note.cost,
      }).catch(() => {});
    }
    logEvent(row.user_id, 'morning_note_sent', { companion_id: girl.id, source: note.source, photo: !!url, silent_days: silentDays });
    await notify(pool, row, girl, note.content, url).catch(err => console.warn('[morning] notify failed:', err.message));
    return { userId: row.user_id, messageId: msg.id, source: note.source, photo: !!url };
  } catch (err) {
    await pool.query('DELETE FROM daily_moments WHERE id = $1 AND message_id IS NULL', [claim]);
    throw err;
  }
}

/** Scheduler entry. Options are for tests: userId, ignoreDaytime, now, complete, photo. */
async function runMorningNotes({ userId = null, ignoreDaytime = false, now = new Date(), complete, photo } = {}) {
  const pool = getPool();
  if (!pool || !(await settingEnabled(pool, 'morning_note_enabled', true))) return { sent: [] };
  const { rows } = await pool.query(PAYERS_SQL, [userId]);
  const sent = [];
  for (const row of rows) {
    try {
      const result = await morningFor(pool, row, { ignoreDaytime, now, complete, photo });
      if (result) sent.push(result);
    } catch (err) {
      console.error(`[morning] user ${row.user_id} failed:`, err.message);
    }
  }
  if (sent.length) console.log(`[morning] sent ${sent.length} note(s)`);
  return { sent };
}

// -- Relationship ----------------------------------------------

const LEVELS = [
  { level: 1, name: 'Just met', days: 0 },
  { level: 2, name: 'Getting closer', days: 3 },
  { level: 3, name: 'Close', days: 7 },
  { level: 4, name: 'Sweethearts', days: 14 },
  { level: 5, name: 'Soulmates', days: 30 },
];

function levelForDays(days) {
  const current = [...LEVELS].reverse().find(l => days >= l.days) || LEVELS[0];
  const next = LEVELS.find(l => l.level === current.level + 1) || null;
  return {
    days, level: current.level, name: current.name, levels: LEVELS.length,
    next: next ? { name: next.name, daysLeft: next.days - days } : null,
    progress: next ? (days - current.days) / (next.days - current.days) : 1,
  };
}

/** Days count only when he wrote to her, in his own calendar. */
async function relationship(pool, conversationId, timezone) {
  const { rows: [r] } = await pool.query(
    `SELECT COUNT(DISTINCT (created_at AT TIME ZONE $2)::date)::int AS days
       FROM messages WHERE conversation_id = $1 AND role = 'user'`,
    [conversationId, validTimezone(timezone) ? timezone : DEFAULT_TIMEZONE]
  );
  return levelForDays(r.days);
}

// -- Photo of the day ------------------------------------------

const DAY_SCENES = [
  'selfie in a sunny park, casual outfit, smiling at camera',
  'selfie at a cafe, holding a drink, playful look',
  'mirror selfie in a pretty dress, bright room',
  'selfie in the kitchen while cooking, laughing',
  'selfie by the sea, hair in the wind, happy',
  'selfie on the couch with a blanket, evening lamp light',
  'selfie in a bookshop, curious smile',
  'selfie after a workout, sporty outfit, energetic',
  'selfie on a city street at golden hour, stylish jacket',
  'selfie in the garden among flowers, soft light',
];

function dayScene(day) {
  return DAY_SCENES[Math.floor(new Date(`${day}T00:00:00Z`).getTime() / 86400000) % DAY_SCENES.length];
}

// -- 30-day gift -----------------------------------------------

/**
 * Where he is on the way to the gift: null (not a paying subscriber, or already given),
 * { daysLeft } counting down, or { daysLeft: 0 } when it is on its way.
 */
async function giftCountdown(pool, userId, now = new Date()) {
  if (!(await settingEnabled(pool, 'anniversary_gift_enabled', true))) return null;
  const { rows: [sub] } = await pool.query(
    `SELECT COALESCE(purchased_at, created_at) AS bought_at FROM subscriptions
      WHERE user_id = $1 AND payment_provider IN ${PAID_PROVIDERS}
        AND status IN ('active', 'canceling', 'trialing')
        AND (current_period_end IS NULL OR current_period_end > NOW())
      ORDER BY updated_at DESC LIMIT 1`, [userId]);
  if (!sub) return null;
  const { rows } = await pool.query(`SELECT 1 FROM subscription_gifts WHERE user_id = $1 AND status = 'sent'`, [userId]);
  if (rows.length) return null;
  const elapsed = Math.floor((now - new Date(sub.bought_at)) / 86400000);
  if (elapsed > GIFT_LAST_DAY) return null;
  return { daysLeft: Math.max(0, GIFT_DAY - elapsed), day: GIFT_DAY };
}

const GIFT_PHOTO_SCENE = 'a brand new look: elegant evening outfit and a fresh hairstyle, posing proudly, warm celebratory light, looking at camera';
const GIFT_VIDEO_SCENE = 'she smiles at the camera, turns a little to show her new outfit and blows a kiss';

async function giftLine(pool, row, girl, complete) {
  const fallback = 'A whole month of us! I got a new look just for this — do you like it?';
  try {
    const ai = require('./ai');
    const { lastUserMessages, cleanReactivationNote } = require('./proactive');
    const { localizeLine } = require('./media-chat');
    const settings = await ai.getAISettings();
    // Written without his messages (with them the model repeated «your interview tomorrow» weeks
    // later) and put into his language afterwards.
    const res = await (complete || ai.plainChatCompletion)(
      `You are ${girl.name}, his girlfriend in a chat app. You two have been together for a month. You are sending him a photo of your new look and a short video. Write ONE warm text (at most 25 words) to go with them. Invent no shared events. Nothing sexual. Never mention money, subscriptions or apps.
Reply with the message only, no asterisks.`, [],
      { model: settings.proactive_model || ai.HER_MODEL, max_tokens: 100 });
    const note = cleanReactivationNote(res?.content, { actionsEnabled: false });
    const last = await lastUserMessages(pool, row.conversation_id);
    return await localizeLine(note && !isIntimate(note.content) ? note.content : fallback, [...last].reverse());
  } catch (err) {
    console.warn('[gift] line fell back:', err.message);
    return fallback;
  }
}

async function makeGiftPhoto(girl, { userId, platform }) {
  const ai = require('./ai');
  const { getPhotoLimit } = require('./content-levels');
  const result = await ai.generateCharacterImage(girl.avatar_url, GIFT_PHOTO_SCENE, { userId, companionId: girl.id, platform });
  await require('./library').addToLibrary(getPool(), {
    companionId: girl.id, url: result.url, type: 'image', prompt: GIFT_PHOTO_SCENE, tags: ['dress', 'elegant'],
    cost: result.cost || 0, level: (await getPhotoLimit(platform, userId)).level,
  });
  return result.url;
}

async function makeGiftVideo(girl, imageUrl, { userId, platform }) {
  const ai = require('./ai');
  const result = await ai.generateVideo(imageUrl, GIFT_VIDEO_SCENE, { userId, companionId: girl.id, platform });
  return result.url;
}

const GIFT_MAX_ATTEMPTS = 3;

async function giftFor(pool, row, { photo, video, complete }) {
  // Claim: a new row, or a failed one with attempts left, or a run that died half way.
  const { rows: [gift] } = await pool.query(
    `INSERT INTO subscription_gifts (user_id, companion_id, status, attempts) VALUES ($1, $2, 'working', 1)
     ON CONFLICT (user_id) DO UPDATE SET status = 'working', attempts = subscription_gifts.attempts + 1, updated_at = NOW()
      WHERE subscription_gifts.attempts < $3
        AND (subscription_gifts.status = 'failed'
             OR (subscription_gifts.status = 'working' AND subscription_gifts.updated_at < NOW() - INTERVAL '30 minutes'))
     RETURNING *`,
    [row.user_id, row.companion_id, GIFT_MAX_ATTEMPTS]
  );
  if (!gift) return null;

  try {
    const { rows: [girl] } = await pool.query('SELECT * FROM user_companions WHERE id = $1 AND is_active = TRUE', [row.companion_id]);
    if (!girl?.avatar_url) throw new Error('no companion with an avatar');
    const opts = { userId: row.user_id, platform: platformOfDevice(row.device_type) };
    const imageUrl = gift.image_url || await (photo || makeGiftPhoto)(girl, opts);
    await pool.query('UPDATE subscription_gifts SET image_url = $2 WHERE user_id = $1', [row.user_id, imageUrl]);
    let videoUrl = null;
    try {
      videoUrl = await (video || makeGiftVideo)(girl, imageUrl, opts);
    } catch (err) {
      // The video is part of the gift: try again later, and only at the last try send the photo alone.
      if (gift.attempts < GIFT_MAX_ATTEMPTS) throw err;
      console.warn(`[gift] video failed for good for user ${row.user_id}:`, err.message);
    }

    const line = await giftLine(pool, row, girl, complete);
    const insert = (content, url, type) => pool.query(
      `INSERT INTO messages (id, conversation_id, role, content, media_url, media_type, is_proactive, proactive_slot, created_at)
       VALUES (gen_random_uuid(), $1, 'assistant', $2, $3, $4, TRUE, 'anniversary', clock_timestamp()) RETURNING id`,
      [row.conversation_id, content, url, type]);
    const { rows: [msg] } = await insert(line, imageUrl, 'image');
    if (videoUrl) await insert('', videoUrl, 'video');
    await pool.query(
      `UPDATE subscription_gifts SET status = 'sent', video_url = $2, message_id = $3, updated_at = NOW() WHERE user_id = $1`,
      [row.user_id, videoUrl, msg.id]);
    await pool.query('UPDATE conversations SET last_message_at = NOW(), last_proactive_at = NOW() WHERE id = $1', [row.conversation_id]);
    logEvent(row.user_id, 'anniversary_gift_sent', { companion_id: girl.id, video: !!videoUrl });
    await notify(pool, row, girl, line, imageUrl).catch(() => {});
    return { userId: row.user_id, video: !!videoUrl };
  } catch (err) {
    await pool.query(`UPDATE subscription_gifts SET status = 'failed', updated_at = NOW() WHERE user_id = $1`, [row.user_id]);
    throw err;
  }
}

/**
 * The gift goes to a subscription that is running into its second month: still paid at day 30 and
 * paid beyond day 40 (a renewed month, or a year).
 */
async function runAnniversaryGifts({ userId = null, ignoreDaytime = false, now = new Date(), photo, video, complete } = {}) {
  const pool = getPool();
  if (!pool || !(await settingEnabled(pool, 'anniversary_gift_enabled', true))) return { sent: [] };
  const { rows } = await pool.query(
    `SELECT u.id AS user_id, u.timezone, u.device_type, TRUE AS notify_new_messages, chat.conversation_id, chat.companion_id
       FROM users u
       JOIN LATERAL (
         SELECT 1 FROM subscriptions
          WHERE user_id = u.id AND payment_provider IN ${PAID_PROVIDERS}
            AND status IN ('active', 'canceling', 'trialing')
            AND current_period_end > NOW()
            AND COALESCE(purchased_at, created_at) <= NOW() - make_interval(days => ${GIFT_DAY})
            AND COALESCE(purchased_at, created_at) > NOW() - make_interval(days => ${GIFT_LAST_DAY})
            AND current_period_end > COALESCE(purchased_at, created_at) + INTERVAL '40 days'
          LIMIT 1
       ) s ON TRUE
       JOIN LATERAL (
         SELECT c.id AS conversation_id, c.companion_id FROM conversations c
           JOIN user_companions uc ON uc.id = c.companion_id AND uc.is_active = TRUE
          WHERE c.user_id = u.id
          ORDER BY (SELECT MAX(created_at) FROM messages WHERE conversation_id = c.id AND role = 'user') DESC NULLS LAST
          LIMIT 1
       ) chat ON TRUE
       LEFT JOIN subscription_gifts g ON g.user_id = u.id
      WHERE u.deleted_at IS NULL AND u.blocked_at IS NULL AND COALESCE(g.status, '') <> 'sent'
        AND ${consentSql('u')}
        AND COALESCE(g.attempts, 0) < ${GIFT_MAX_ATTEMPTS}
        AND ($1::uuid IS NULL OR u.id = $1)`,
    [userId]
  );
  const sent = [];
  for (const row of rows) {
    const { hour } = localNow(row.timezone, now);
    if (!ignoreDaytime && (hour < 10 || hour >= 21)) continue;
    try {
      const result = await giftFor(pool, row, { photo, video, complete });
      if (result) sent.push(result);
    } catch (err) {
      console.error(`[gift] user ${row.user_id} failed:`, err.message);
    }
  }
  return { sent };
}

// -- What she remembers ----------------------------------------

const SHOWN_CATEGORIES = ['identity', 'life', 'preferences', 'relationship'];

/** "User likes hiking" → "You like hiking"; null for a fact that should not be listed. */
function factForReader(fact) {
  const { isJunkFact } = require('./memory');
  const text = String(fact || '').trim();
  if (!/^user\b/i.test(text) || isJunkFact(text) || isIntimate(text)) return null;
  if (/^user (?:initiates?|engages?|uses|responds?|reacts?|appears|seems|enjoys being)\b/i.test(text)) return null;
  let out = text
    .replace(/^user['’]s\b/i, 'Your')
    .replace(/^user\s+((?:also|really|still|currently|usually)\s+)?([a-z]+)/i, (_, adverb, verb) => {
      const v = verb.toLowerCase();
      const fixed = { is: 'are', has: 'have', was: 'were', does: 'do', goes: 'go' }[v];
      let base = fixed || v;
      if (!fixed && !/(?:ed|ould|ill|an|ay|ust)$/.test(v)) {
        if (/ies$/.test(v)) base = v.replace(/ies$/, 'y');
        else if (/(?:ches|shes|sses|xes)$/.test(v)) base = v.slice(0, -2);
        else if (/[^s]s$/.test(v)) base = v.slice(0, -1);
      }
      return `You ${adverb || ''}${base}`;
    });
  out = out.replace(/\bUser['’]s\b/g, 'your').replace(/\bthe user\b|\bUser\b/g, 'you')
    .replace(/\bhis\b/g, 'your').replace(/\bhimself\b/g, 'yourself').replace(/\bhim\b/g, 'you');
  return truncateNatural(out.replace(/\.$/, ''), 30);
}

async function listMemories(pool, userId, companionId) {
  const { rows } = await pool.query(
    `SELECT m.id, m.fact, m.category FROM companion_memories m
       JOIN conversations c ON c.id = m.conversation_id
      WHERE c.user_id = $1 AND c.companion_id = $2 AND m.category = ANY($3)
      ORDER BY CASE m.category WHEN 'identity' THEN 0 WHEN 'life' THEN 1 WHEN 'preferences' THEN 2 ELSE 3 END, m.updated_at DESC`,
    [userId, companionId, SHOWN_CATEGORIES]
  );
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const text = factForReader(row.fact);
    if (!text || seen.has(norm(text))) continue;
    seen.add(norm(text));
    out.push({ id: row.id, text });
  }
  return out;
}

/** Forget a fact — every copy of it in this chat, so it does not come back from another category. */
async function forgetMemory(pool, userId, companionId, factId) {
  const { rowCount } = await pool.query(
    `DELETE FROM companion_memories m USING companion_memories target, conversations c
      WHERE target.id::text = $3 AND c.id = target.conversation_id AND c.user_id = $1 AND c.companion_id = $2
        AND m.conversation_id = target.conversation_id AND lower(m.fact) = lower(target.fact)`,
    [userId, companionId, String(factId)]
  );
  return rowCount > 0;
}

module.exports = { clockNote, dayPart,
  PAYERS_SQL, runMorningNotes, runAnniversaryGifts, writeMorningNote, safeRecentWords, noteGapDays, localNow, validTimezone,
  userTimezone, platformOfDevice, relationship, levelForDays, claimDay, dayScene, giftCountdown,
  listMemories, forgetMemory, factForReader, isIntimate, LEVELS,
};
