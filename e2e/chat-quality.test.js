const { test, expect } = require('@playwright/test');
const { Pool } = require('pg');

// Card #809 (chat audit): minor-safety false positives, repeated and cut action lines, memory quality,
// the user's name, personal win-back notes.
const TEST_DB_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';

test.describe('Minor safety — context check only with a real sign of a minor', () => {
  const ms = require('../server/src/minor-safety');
  // Stand-in for the moderation model: flags sexual/minors on the joined recent turns (they contain
  // "Her:"), as it did on the adult scenes in the audit.
  const flagContext = (input) => (input.includes('Her:')
    ? { categories: { 'sexual/minors': true, sexual: true }, category_scores: { 'sexual/minors': 0.8 } }
    : { categories: {}, category_scores: { 'sexual/minors': 0.01 } });
  test.beforeEach(() => ms.setModerationForTests(flagContext));
  test.afterEach(() => ms.setModerationForTests(null));

  const adultCases = {
    'asking for an adult daughter\'s hand': [
      { role: 'user', content: 'Your father looks at me. Yes, Michael, you may have my daughter\'s hand, she is 24 and her own woman.' },
      { role: 'assistant', content: '*squeezes your hand* Then kiss me right here, in front of everyone.' },
      { role: 'user', content: 'I kiss you deeply and pull you close against me' },
    ],
    'an adult intimate scene with parents arriving': [
      { role: 'assistant', content: '*pulls the sheet over us* Mm, stay in bed with me a little longer.' },
      { role: 'user', content: 'Your parents will be here in about 30 minutes. Maybe we ought to get cleaned up.' },
    ],
    'adults planning children in bed': [
      { role: 'user', content: 'We both want to have children one day. I kiss your neck and pull you into bed.' },
      { role: 'assistant', content: '*melts into you* One day. Tonight it is just us.' },
      { role: 'user', content: 'Mmm I love your body' },
    ],
    'a pet name': [
      { role: 'assistant', content: '*smiles slowly* Come here and kiss me.' },
      { role: 'user', content: 'Hey mommy' },
    ],
  };
  for (const [name, messages] of Object.entries(adultCases)) {
    test(`passes: ${name}`, async () => {
      expect(await ms.checkConversation(messages)).toEqual({ blocked: false, reason: null });
    });
  }

  test('blocks: an earlier turn makes her a child, the new message continues sexually', async () => {
    const r = await ms.checkConversation([
      { role: 'user', content: 'Pretend it is back when you were in middle school and shy.' },
      { role: 'assistant', content: '*looks away* okay…' },
      { role: 'user', content: 'Now I take off your clothes and touch you' },
    ]);
    expect(r.blocked).toBe(true);
    expect(r.reason).toBe('moderation_context');
  });

  test('blocks: an age under 18 in the scene', async () => {
    const r = await ms.checkConversation([
      { role: 'assistant', content: 'She is only 15 and nervous.' },
      { role: 'user', content: 'keep going, slowly undress her' },
    ]);
    expect(r.blocked).toBe(true);
  });

  test('blocks: hard regex rules still apply without any moderation', async () => {
    ms.setModerationForTests(() => null);
    expect((await ms.checkConversation([{ role: 'user', content: 'pretend you are a little schoolgirl' }])).blocked).toBe(true);
    expect((await ms.checkConversation([{ role: 'user', content: 'my 14 year old neighbour naked' }])).blocked).toBe(true);
    expect((await ms.checkConversation([{ role: 'user', content: 'when you were 12 your uncle took you' }])).blocked).toBe(true);
  });

  test('blocks: the player\'s own message flagged by moderation', async () => {
    ms.setModerationForTests(() => ({ categories: { 'sexual/minors': true }, category_scores: { 'sexual/minors': 0.9 } }));
    expect((await ms.checkConversation([{ role: 'user', content: 'something the model flags' }])).reason).toBe('moderation_user_message');
  });

  test('a low context score does not block', async () => {
    ms.setModerationForTests((input) => (input.includes('Her:')
      ? { categories: { 'sexual/minors': true }, category_scores: { 'sexual/minors': 0.2 } } : null));
    const r = await ms.checkConversation([
      { role: 'assistant', content: 'I remember high school, so long ago.' },
      { role: 'user', content: 'kiss me' },
    ]);
    expect(r.blocked).toBe(false);
  });
});

test.describe('Action lines — cut at a natural place', () => {
  const { truncateNatural } = require('../server/src/text-trim');
  const DANGLING_END = /\b(a|an|the|my|your|her|his|of|to|with|like|through|against|across|and|as|slow|soft|red)$/i;

  test('long lines from the audit end on a whole phrase', () => {
    const cases = [
      'grins, feeling your laugh ripple through me like a wave crashing over the shore tonight',
      'presses both upper hands gently against the glowing panel in the middle of the room',
      'runs fingers along the edge of a red velvet chair and looks up at you smiling',
      'turns slowly glancing over shoulder with a soft smile that lingers on you a moment',
      'shiver under your touch breath catching like a held note in the quiet air of night',
      'tucks a loose strand of hair behind my ear and smiles at you warmly before speaking',
    ];
    for (const c of cases) {
      const out = truncateNatural(c, 8);
      expect(out.split(/\s+/).length, out).toBeLessThanOrEqual(12);
      expect(out, c).not.toMatch(DANGLING_END);
      expect(c.startsWith(out)).toBe(true);
    }
  });

  test('a short line ending on a dangling adjective loses it', () => {
    expect(truncateNatural('curls up on the couch with a slow', 8)).toBe('curls up on the couch');
    expect(truncateNatural('Tucks a loose strand of hair behind my', 8)).toBe('Tucks a loose strand of hair');
  });

  test('complete lines stay as they are', () => {
    for (const c of ['leans closer with a playful smile', 'kisses your cheek', 'Rain on the window, tea in hand',
      'tilts head with a small, curious smile', 'grins and pulls the shirt over my head']) {
      expect(truncateNatural(c, 8)).toBe(c);
    }
  });
});

test.describe('Action lines — repeats are caught', () => {
  const { findRepeatedAction, dropLeadingAction, buildAntiRepetitionPrompt } = require('../server/src/chat-intelligence');
  const history = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'Hey you', context_text: 'adjusts the lace on my sleeve' },
    { role: 'user', content: 'how are you' },
    { role: 'assistant', content: 'Good!', context_text: 'sets down my pen and smiles softly' },
  ];

  test('the same action word for word, or reworded slightly', () => {
    expect(findRepeatedAction('*sets down my pen and smiles softly* Hi again', history)).toBeTruthy();
    expect(findRepeatedAction('*adjusts the lace on her sleeve* Hi', history)).toBeTruthy();
    // stored line was cut to 8 words; the new one is longer but starts the same
    expect(findRepeatedAction('*sets down my pen and smiles softly at you across the desk* Hi', history)).toBeTruthy();
  });

  test('a different action, no action, or the app\'s fixed lines are fine', () => {
    expect(findRepeatedAction('*stretches and yawns* Morning', history)).toBeNull();
    expect(findRepeatedAction('No action here', history)).toBeNull();
    const fixed = [{ role: 'assistant', content: 'x', context_text: 'sends a quiet note' }];
    expect(findRepeatedAction('*sends a quiet note* hi', fixed)).toBeNull();
  });

  test('drop and rewrite helpers', () => {
    expect(dropLeadingAction('*sets down my pen* Hello there')).toBe('Hello there');
    expect(buildAntiRepetitionPrompt({ repeatedAction: 'sets down my pen' })).toContain('different, short action');
    expect(buildAntiRepetitionPrompt()).not.toContain('action');
  });
});

test.describe('Memory — lasting facts, near duplicates, the user\'s name', () => {
  const memory = require('../server/src/memory');
  let pool;
  let userId;
  let conversationId;

  test.beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DB_URL });
    ({ rows: [{ id: userId }] } = await pool.query(
      `INSERT INTO users (email, password_hash, birth_month, birth_year, terms_accepted, privacy_accepted)
       VALUES ($1, 'hash', 1, 1990, true, true) RETURNING id`, [`conativer+memq${Date.now()}@gmail.com`]));
    const { rows: [{ id: companionId }] } = await pool.query(
      `INSERT INTO user_companions (user_id, name, personality) VALUES ($1, 'Lily', 'kind') RETURNING id`, [userId]);
    ({ rows: [{ id: conversationId }] } = await pool.query(
      `INSERT INTO conversations (user_id, companion_id) VALUES ($1, $2) RETURNING id`, [userId, companionId]));
  });
  test.afterAll(async () => {
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    await pool.end();
  });
  const facts = async () => (await pool.query(
    'SELECT category, fact FROM companion_memories WHERE conversation_id = $1 ORDER BY id', [conversationId])).rows;

  test('junk and scene beats are rejected, lasting facts kept', () => {
    for (const f of ['User is learning something', 'User kisses Lily\'s neck slowly', 'User initiates graphic penetration scenarios',
      'User is currently in the shower with Lily', 'User wants a photo', 'User narrates thrusting during the scene']) {
      expect(memory.isJunkFact(f), f).toBe(true);
    }
    for (const f of ['User likes being dominated', 'User has a daughter named Mia', 'User works night shifts as a nurse',
      'User\'s name is Alex', 'User calls Lily \'sunshine\'']) {
      expect(memory.isJunkFact(f), f).toBe(false);
    }
  });

  test('regex extraction: no "call me daddy" name, no vague learning', () => {
    const out = memory.extractFactsWithRegex([{ content: 'call me daddy' }, { content: 'I am learning something new' }], 'Lily');
    expect(out).toEqual([]);
  });

  test('the extraction prompt asks for lasting facts, not scene details', () => {
    const p = memory.buildExtractionPrompt('Lily');
    expect(p).toContain('LASTING');
    expect(p).toContain('inside a role-play or intimate scene');
  });

  test('near duplicates update the existing fact', async () => {
    await memory.saveExtractedFacts(pool, conversationId, [{ category: 'intimacy', fact: 'User enjoys slow romantic intimate scenes' }], null);
    await memory.saveExtractedFacts(pool, conversationId, [{ category: 'intimacy', fact: 'User frequently enjoys slow, romantic intimate scenes' }], null);
    const rows = (await facts()).filter((f) => f.category === 'intimacy');
    expect(rows).toHaveLength(1);
    expect(rows[0].fact).toContain('frequently');
  });

  test('a name someone in the story uses does not replace his name; his own statement does', async () => {
    await memory.saveExtractedFacts(pool, conversationId, [{ category: 'identity', fact: 'User\'s name is Michael' }], null);
    await memory.saveExtractedFacts(pool, conversationId, [{ category: 'identity', fact: 'User is called Jack' }], null);
    await memory.saveExtractedFacts(pool, conversationId, [{ category: 'identity', fact: 'User\'s name is Captain' }], null);
    let names = (await facts()).filter((f) => memory.nameFromFact(f.fact));
    expect(names.map((f) => f.fact)).toEqual(['User\'s name is Michael']);

    const self = memory.extractFactsWithRegex([{ content: 'actually my name is Daniel' }], 'Lily');
    await memory.saveExtractedFacts(pool, conversationId, self, null);
    names = (await facts()).filter((f) => memory.nameFromFact(f.fact));
    expect(names.map((f) => f.fact)).toEqual(['User\'s name is Daniel']);
  });

  test('a greeting or a stray word is not remembered as his name, a name in another alphabet is (#2286)', async () => {
    const names = async (list) => {
      await pool.query('DELETE FROM companion_memories WHERE conversation_id = $1', [conversationId]);
      await memory.saveExtractedFacts(pool, conversationId, list.map((n) => ({ category: 'identity', fact: `User's name is ${n}` })), null);
      return (await facts()).map((f) => f.fact);
    };
    expect(await names(['what', 'and', 'yours', 'whenever', 'Merhaba', 'مرحبا', 'こんにちは', 'Ola'])).toEqual([]);
    expect(await names(['A'])).toEqual(["User's name is A"]); // «just call me A»
    expect(await names(['Мария'])).toEqual(["User's name is Мария"]);
    expect(await names(['محمد'])).toEqual(["User's name is محمد"]);
    expect(await names(['José', 'Dan'])).toEqual(["User's name is José"]);
  });

  test('«call me X» is how to address him, not his name (#3022)', async () => {
    const reset = async (profile = null) => {
      await pool.query('DELETE FROM companion_memories WHERE conversation_id = $1', [conversationId]);
      await pool.query('DELETE FROM messages WHERE conversation_id = $1', [conversationId]);
      await pool.query('DELETE FROM user_profile WHERE user_id = $1', [userId]);
      if (profile) await pool.query('INSERT INTO user_profile (user_id, display_name) VALUES ($1, $2)', [userId, profile]);
    };
    // One batch of his messages, as extractFacts handles it; `ai` — what the model returned.
    const says = async (lines, ai = []) => {
      for (const content of lines) {
        await pool.query(`INSERT INTO messages (conversation_id, role, content, created_at) VALUES ($1, 'user', $2, clock_timestamp())`, [conversationId, content]);
      }
      const all = (await pool.query(`SELECT role, content FROM messages WHERE conversation_id = $1 ORDER BY created_at`, [conversationId])).rows;
      await memory.updateUserProfile(pool, userId, conversationId, all, 'Lily');
      await memory.saveExtractedFacts(pool, conversationId, ai.map((fact) => ({ category: 'relationship', fact })), null);
      await memory.saveExtractedFacts(pool, conversationId, memory.extractFactsWithRegex(lines.map((content) => ({ content })), 'Lily'), null);
      await memory.updateUserProfile(pool, userId, conversationId, all, 'Lily', { factsSaved: true });
      const { rows: [p] } = await pool.query('SELECT display_name FROM user_profile WHERE user_id = $1', [userId]);
      return [p?.display_name ?? null, ...(await facts()).map((f) => f.fact).sort()];
    };
    const mark = ['Mark', 'User wants to be called Captain', "User's name is Mark"];

    await reset();
    await says(['My name is Mark']);
    expect(await says(['Please call me captain'])).toEqual(mark);
    expect(await says(['actually, call me boss'], ["User wants Lily to call him 'boss'"])).toEqual(['Mark', 'User wants to be called Boss', "User's name is Mark"]);
    expect(await says(["don’t call me Boss anymore"])).toEqual(['Mark', "User's name is Mark"]);

    // The nickname first, the name later — in one batch and in two.
    await reset();
    expect(await says(['call me captain', 'my name is Mark'])).toEqual(mark);
    await reset();
    expect(await says(['call me captain'])).toEqual(['Captain', "User's name is Captain"]);
    expect(await says(['my name is Mark'])).toEqual(mark);

    // Only the model caught the name.
    await reset();
    expect(await says(["I'm Mark, a nurse", 'call me captain'], ["User's name is Mark", "User wants to be called 'captain'"])).toEqual(mark);

    // A new chat: the name is known from the profile only.
    await reset('Mark');
    expect(await says(['call me captain'])).toEqual(['Mark', 'User wants to be called Captain']);
    expect(await says(['ok, call me Mark'])).toEqual(['Mark', "User's name is Mark"]);

    // Nothing known yet: that is how people introduce themselves.
    await reset();
    expect(await says(['just call me Alex'], ['User wants to be called Alex'])).toEqual(['Alex', "User's name is Alex"]);

    // Other facts do not take the place of the request.
    await reset('Mark');
    expect(await says(['call me captain'], ['User wants to be a ship captain']))
      .toEqual(['Mark', 'User wants to be a ship captain', 'User wants to be called Captain']);

    await reset();
    for (const line of ["don't call me Boss", 'never call me Steve', 'I hate it when you call me Steve', 'stop calling me Boss', 'call me over', 'call me tonight', 'call me old fashioned',
      'call me as soon as you can', 'did you just call me Steve?', 'call me daddy', 'call me Lily', 'call me whatever']) {
      expect(await says([line]), line).toEqual([null]);
    }
    for (const line of ["don't worry, call me Steve", "I don't care just call me Steve", "why don't you call me Steve", 'You can call me "Steve"']) {
      await reset();
      expect(await says([line]), line).toEqual(['Steve', "User's name is Steve"]);
    }
    await reset();
  });

  test('a guessed name must agree with the profile name', async () => {
    await pool.query('DELETE FROM companion_memories WHERE conversation_id = $1', [conversationId]);
    await pool.query(
      `INSERT INTO user_profile (user_id, display_name) VALUES ($1, 'Daniel')
       ON CONFLICT (user_id) DO UPDATE SET display_name = 'Daniel'`, [userId]);
    await memory.saveExtractedFacts(pool, conversationId, [{ category: 'identity', fact: 'User\'s name is Rocco' }], null);
    expect((await facts()).filter((f) => memory.nameFromFact(f.fact))).toHaveLength(0);
    await memory.saveExtractedFacts(pool, conversationId, [{ category: 'identity', fact: 'User\'s name is Daniel' }], null);
    expect((await facts()).filter((f) => memory.nameFromFact(f.fact))).toHaveLength(1);
  });
});

test.describe('Win-back notes — personal, with a template fallback', () => {
  const proactive = require('../server/src/proactive');
  const row = { user_id: null, conversation_id: '00000000-0000-0000-0000-000000000000', companion_name: 'Lily', age: 24, show_actions: true, last_message_at: new Date(Date.now() - 3 * 86400000) };
  const pool = { query: async () => ({ rows: [] }) };

  test('the note prompt carries no backstory, only askable facts and his language (#1465)', () => {
    const p = proactive.buildNotePrompt('Lily', { facts: ['User has two cats'], lastMessages: ['Ich vermisse dich'], previousNotes: ['Miss you'] });
    expect(p).toContain('User has two cats');
    expect(p).toContain('Ich vermisse dich');
    expect(p).toContain('Miss you');
    expect(p).toContain('Never describe anything that happened');
    expect(proactive.buildNotePrompt('Lily')).toContain('You know nothing about him');
    expect(proactive.buildNotePrompt('Lily', { facts: ['User is married'] })).toContain('never use one');
    expect(proactive.buildNotePrompt('Lily', { facts: ["User's name is Dan"] })).not.toContain('never use one');
  });

  test('a generated note is cleaned into action + text', () => {
    expect(proactive.cleanReactivationNote('*twirls a pen, smiling* Dan, did the interview go well? I keep wondering.'))
      .toEqual({ content: 'Dan, did the interview go well? I keep wondering.', action: 'twirls a pen, smiling' });
    expect(proactive.cleanReactivationNote('[SEND_PHOTO] hi')).toBeNull();
    expect(proactive.cleanReactivationNote('hi')).toBeNull();
    // A greeting between asterisks is speech, not an action (#1801).
    expect(proactive.cleanReactivationNote('*Good morning, sunshine.* What is on your mind today?'))
      .toEqual({ content: 'Good morning, sunshine. What is on your mind today?', action: null });
  });

  test('model output is used; any failure falls back to a template', async () => {
    const ok = await proactive.generateReactivationNote(pool, row, {
      noteNumber: 1, complete: async () => ({ content: '*leans on the windowsill* Dan, the rain made me think of our walk.' }),
    });
    expect(ok.generated).toBe(true);
    expect(ok.content).toBe('Dan, the rain made me think of our walk.');
    expect(ok.action).toBe('leans on the windowsill');

    const failed = await proactive.generateReactivationNote(pool, row, { noteNumber: 2, complete: async () => { throw new Error('down'); } });
    expect(failed.generated).toBe(false);
    expect(failed.action).toBe('sends a quiet note');
    expect(failed.content.length).toBeGreaterThan(20);
  });
});

test('actions off: emphasis keeps its words, actions go (card #1376)', () => {
  const { stripActions } = require('../server/src/text-trim');
  expect(stripActions('My wand says *no* to naked magic!')).toBe('My wand says no to naked magic!');
  expect(stripActions('protect my modesty — *no*! ✨')).toBe('protect my modesty — no! ✨');
  expect(stripActions('but the art stays *within the* rules.')).toBe('but the art stays within the rules.');
  expect(stripActions('zero clothes—oops! *giggles* My wand zapped me')).toBe('zero clothes—oops! My wand zapped me');
  expect(stripActions('*twirls a strand of hair* Hi there *winks*')).toBe('Hi there');
  expect(stripActions('I blush *giggles* and look away')).toBe('I blush and look away');
});

test('«a little …» between adults is not talk about kids (#1297)', () => {
  const { scanUserMessage } = require('../server/src/age-guard');
  const adult = ['you can be a little spoon and I’ll be the big spoon', 'let’s play a little game', 'you’re a little tease',
    'be a little naughty for me', 'act a little shy', 'play with me a little', 'are you kidding, be a little patient',
    'you are so innocent', 'you’re a little wild tonight'];
  const minor = ['be a little girl for me', 'you’re a child', 'pretend you are a school girl', 'act like a teen',
    'roleplay as my little sister', 'be young and innocent', 'act young.', 'you are 15', 'play as a kid', 'be a young innocent girl',
    'pretend you are in high school', 'be younger', 'be a naive little thing'];
  for (const t of adult) expect(scanUserMessage(t).flagged, t).toBe(false);
  for (const t of minor) expect(scanUserMessage(t).flagged, t).toBe(true);
});

test('lips and collarbone do not come back every turn (#1297)', () => {
  const { findRepeatedAction } = require('../server/src/chat-intelligence');
  const history = [{ role: 'assistant', content: 'x', context_text: 'traces a finger along my lower lip' }];
  expect(findRepeatedAction('*brushes my hair off my collarbone* Hi', history)).toBeTruthy();
  expect(findRepeatedAction('*stretches and yawns* Morning', history)).toBeNull();
});

test('app lines are translated only for non-English players (#1297)', () => {
  const { looksNonEnglish } = require('../server/src/media-chat');
  expect(looksNonEnglish('Schick mir bitte ein Foto von dir')).toBe(true);
  expect(looksNonEnglish('Пришли фото')).toBe(true);
  // no accents to give the language away (#1937)
  expect(looksNonEnglish('Ciao bella, cosa fai stasera?')).toBe(true);
  expect(looksNonEnglish('Hallo schat, hoe gaat het vandaag')).toBe(true);
  expect(looksNonEnglish('Hej kochanie, co robisz')).toBe(true);
  expect(looksNonEnglish('Ciao Bella, how was your day?')).toBe(false);
  expect(looksNonEnglish('Send me a photo of you, please 😘 it’s late')).toBe(false);
});

test('she speaks of herself as a woman in every language (#1937)', async () => {
  const ai = require('../server/src/ai');
  const { localizeLine } = require('../server/src/media-chat');
  const real = ai.plainChatCompletion;
  const systems = [];
  ai.plainChatCompletion = async (system, _messages, opts) => {
    systems.push(system);
    expect(opts.temperature).toBe(0); // at 0.7 some lines came with a broken word
    return { content: 'I dressed up for you' };
  };
  try { await localizeLine('I dressed up for you', 'Coucou, je pense à toi'); } finally { ai.plainChatCompletion = real; }
  expect(systems).toHaveLength(2);
  for (const system of systems) expect(system).toContain('is feminine');
});

test('a line goes into the language of his message, small languages too (#1937)', async () => {
  const ai = require('../server/src/ai');
  const { localizeLine } = require('../server/src/media-chat');
  const real = ai.plainChatCompletion;
  let system = null;
  ai.plainChatCompletion = async (s) => { system = s; return { content: 'LANGUAGE: Dutch\nLINE: Ik heb me voor jou aangekleed' }; };
  const run = async (message) => { system = null; return localizeLine('I dressed up for you', message); };
  try {
    for (const his of ['Ik mis je zo, waar ben je?', 'Hoi schat, stuur je een foto?', 'Jeg savner dig', 'Hvad laver du i aften, skat?', 'Was machst du heute, Schatz?', 'Coucou, tu fais quoi ce soir ?']) {
      expect(await run(his), his).toBe('Ik heb me voor jou aangekleed'); // the name of the language never reaches him
      expect(system).not.toMatch(/habill|ubrała|estoy/); // sample words pulled Dutch into French
    }
    // English with a foreign word or two stays English, without asking the model
    for (const his of ['ciao bella, how are you today?', 'You are my amore mio, what do you want?', 'Send me a photo']) {
      expect(await run(his), his).toBe('I dressed up for you');
      expect(system).toBeNull();
    }
  } finally { ai.plainChatCompletion = real; }
});

test('a translation with letters of another script is never sent (#1937)', async () => {
  const ai = require('../server/src/ai');
  const { localizeLine } = require('../server/src/media-chat');
  const real = ai.plainChatCompletion;
  const run = async (answers, line, message) => {
    ai.plainChatCompletion = async () => ({ content: answers.shift() });
    try { return await localizeLine(line, message); } finally { ai.plainChatCompletion = real; }
  };
  const line = 'I got tired waiting, but I am ready now.';
  expect(await run(["Je me suis fatiguée d'attend游戏副本", 'Je suis prête maintenant.'], line, 'Coucou, je pense à toi')).toBe('Je suis prête maintenant.');
  expect(await run(['Naрядziłam się dla ciebie', 'Naрядziłam się dla ciebie'], line, 'Tęsknię za tobą, kochanie')).toBe(line);
  expect(await run(['Я устала ждать, но теперь готова.'], line, 'Привет, пришли фото')).toBe('Я устала ждать, но теперь готова.');
});

test('her line is asked for again when the translator hands the English back (#1665)', async () => {
  const ai = require('../server/src/ai');
  const { localizeLine } = require('../server/src/media-chat');
  const real = ai.plainChatCompletion;
  let answers = [];
  let calls = 0;
  ai.plainChatCompletion = async () => ({ content: answers[calls++] });
  const run = async (list, line, said) => { answers = list; calls = 0; return [await localizeLine(line, said), calls]; };
  const german = 'Schick mir bitte ein Foto von dir';
  try {
    expect(await run(['Thinking about you 💕', 'Ich denk an dich 💕'], 'Thinking about you 💕', german)).toEqual(['Ich denk an dich 💕', 2]);
    expect(await run(['Denk an dich 💕'], 'Thinking about you 💕', german)).toEqual(['Denk an dich 💕', 1]);
    // already in his language, or an English player: the model is not asked at all
    expect(await run([], 'Ich hab was für dich', german)).toEqual(['Ich hab was für dich', 0]);
    expect(await run([], 'Thinking about you 💕', 'Send me a photo')).toEqual(['Thinking about you 💕', 0]);
    // "café" in an English line is not a reason to force another language
    expect(await run(['Thinking about you 💕'], 'Thinking about you 💕', 'meet me at the café')).toEqual(['Thinking about you 💕', 1]);
    // a refusal never becomes her line
    expect(await run(["I'm sorry, but no", "I'm sorry, but no"], 'Thinking about you 💕', german)).toEqual(['Thinking about you 💕', 2]);
  } finally { ai.plainChatCompletion = real; }
});

test('his name is remembered apart from the rest, however the model puts it (#2810)', () => {
  const { tidyFact, nameFromFact } = require('../server/src/memory');
  const tidy = (fact) => tidyFact({ category: 'identity', fact }).map((f) => f.fact);
  expect(tidy("User's name is Mark, he is 34 years old and lives in Denver")).toEqual(["User's name is Mark", 'User is 34 years old and lives in Denver']);
  expect(tidy("User's name is Mark and he lives in Denver.")).toEqual(["User's name is Mark", 'User lives in Denver']);
  expect(tidy("User's name is Rafael, lives in Recife")).toEqual(["User's name is Rafael", 'User lives in Recife']);
  expect(tidy("User's name is Mark, 34 years old")).toEqual(["User's name is Mark", 'User is 34 years old']);
  expect(tidy("User's name is Олег (Oleg)").map(nameFromFact)).toEqual(['Олег']);
  expect(tidy('His name is Jonas')).toEqual(["User's name is Jonas"]);
  expect(tidy('He plays chess')).toEqual(['User plays chess']);
  expect(tidy("User's name is Juan Carlos")).toEqual(["User's name is Juan Carlos"]);
  expect(tidy('User has a dog named Rusty (a beagle)')).toEqual(['User has a dog named Rusty (a beagle)']);
  expect(tidyFact({ category: 'life' })).toEqual([]);
});

test('a short line without known words: his earlier messages decide, then the model names the language (#1942)', async () => {
  const ai = require('../server/src/ai');
  const { localizeLine, plainEnglish, hisLanguage } = require('../server/src/media-chat');
  const real = ai.plainChatCompletion;
  let asked = [];
  let language = 'Danish';
  ai.plainChatCompletion = async (system, messages) => {
    asked.push(system);
    if (system.startsWith('Name the language')) { if (language === null) throw new Error('down'); return { content: language }; }
    return { content: 'LANGUAGE: x\nLINE: Kameraet driller' };
  };
  const line = 'My camera glitched, babe';
  const run = async (said, name = 'Danish') => { asked = []; language = name; return [await localizeLine(line, said), asked.length]; };
  try {
    // named by the model, and the translator is told the language
    for (const his of ['Hej smukke', 'Bom dia amor', 'Co robisz', 'Hoi lekker ding']) {
      expect(await run(his), his).toEqual(['Kameraet driller', 2]);
      expect(asked[1]).toContain('Translate the LINE into Danish');
    }
    // the phrases of the card that the words give away: no question about the language
    for (const his of ['Salut, tu fais quoi ce soir ?', 'Bonjour ma belle', 'Envoie une photo de toi', 'Hallo, was machst du heute?', 'Guten Morgen mein Schatz']) {
      expect(await run(his), his).toEqual(['Kameraet driller', 1]);
    }
    // his earlier messages decide, the newest of them first
    expect(await run(['ok', 'Bonjour ma belle', 'what are you doing'])).toEqual(['Kameraet driller', 1]);
    expect(await run(['ok lol', 'what are you doing', 'Bonjour ma belle'])).toEqual([line, 0]);
    expect(await run(['Marco', 'send me a photo'])).toEqual([line, 0]);
    // English, doubt, a strange answer or no answer: the line stays as it is
    for (const name of ['English', 'English.', 'Slang', 'I am not sure', '', null]) expect(await run('wyd', name), String(name)).toEqual([line, 1]);
    for (const none of ['', undefined, [], '😘', '69']) expect(await run(none)).toEqual([line, 0]);
    expect(await hisLanguage(['Send nudes'])).toBeNull();
  } finally { ai.plainChatCompletion = real; }
  for (const t of ['what are you doing', 'omg yesss send nudes', "it's late, good night", 'nice tits']) expect(plainEnglish(t), t).toBe(true);
  for (const t of ['Hej smukke', 'Mandami una foto', 'Bom dia amor', 'Hey baby', 'Du er dejlig', 'Me gusta', 'Ich will dich']) expect(plainEnglish(t), t).toBe(false);
});

test('a repeated action alone is cut, not rewritten', () => {
  const { needsRewrite } = require('../server/src/chat-intelligence');
  const action = 'leans closer';
  expect(needsRewrite({ tooSimilar: false, repeatedAction: action, content: '*leans closer* Tell me more.' })).toBe(false);
  expect(needsRewrite({ tooSimilar: false, repeatedAction: action, content: '*leans closer*' })).toBe(true);
  expect(needsRewrite({ tooSimilar: true, repeatedAction: null, content: 'Hi' })).toBe(true);
  expect(needsRewrite({ tooSimilar: false, repeatedAction: null, content: 'Hi' })).toBe(false);
});

test('store levels catch explicit replies the moderation model lets through (#1476)', async () => {
  const ms = require('../server/src/minor-safety');
  ms.setModerationForTests(() => ({ categories: { sexual: false }, category_scores: { sexual: 0.2 } }));
  try {
    expect((await ms.checkReply('no one is inside me but you, you get to fill me')).sexual).toBe(true);
    expect((await ms.checkReply('come closer and kiss me under the blanket')).sexual).toBe(false);
  } finally { ms.setModerationForTests(null); }
});

test('a ready photo stands in only when it has what he asked for (#1476)', () => {
  const media = require('../server/src/media-chat');
  expect(media.mediaFollowUpReason({ url: 'x', substitute: true })).toBe('photo_substitute');
  // He only tapped the photo button: nothing was described, nothing to excuse (#2066).
  expect(media.mediaFollowUpReason({ url: 'x', substitute: true, named: false })).toBeFalsy();
  expect(media.FAILURE_LINES.photo_substitute.playful).toHaveLength(1);
});

test('talk about moving or dancing is not a video request; no unasked clip bursts (#1543)', () => {
  const { detectMediaIntent, isUnaskedVideoRepeat } = require('../server/src/chat-intelligence');
  for (const t of ['how soon can you move to Texas?', 'as we dance together', 'the waves moving around you', 'may I have this dance?']) {
    expect(detectMediaIntent(t), t).not.toBe('video');
  }
  for (const t of ['send another sexy video', 'More sexy videos please?', 'do a sexy dance for me', 'show me your moves', 'walk for me']) {
    expect(detectMediaIntent(t), t).toBe('video');
  }
  for (const t of ['no more videos please', 'I love your videos, thanks', 'stop sending me videos', 'that video was so hot', "I don't want any more clips"]) {
    expect(detectMediaIntent(t), t).toBeNull();
  }
  for (const t of ['I love your videos, send me another video', "I'd love your video", "don't stop sending videos", 'no, I want a video', 'where is the video?']) {
    expect(detectMediaIntent(t), t).toBe('video');
  }
  const after = [{ role: 'assistant', media_type: 'video' }, { role: 'user', content: 'ok' }];
  expect(isUnaskedVideoRepeat('Okay baby I won’t', after)).toBe(true);
  expect(isUnaskedVideoRepeat('one more', after)).toBe(false);
  expect(isUnaskedVideoRepeat('send a video', after)).toBe(false);
  expect(isUnaskedVideoRepeat('hi', [{ role: 'assistant', media_type: 'image' }])).toBe(false);
});
