/** The «taste before the paywall» test (tracker #1772): three messages, selfies among the replies, then the paywall. */
process.env.OPENROUTER_API_KEY = '';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-000';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret-000';

const express = require('express');
const { test, expect } = require('@playwright/test');
const { createTestUser } = require('./helpers');
const { getPool } = require('../server/src/db');
const ai = require('../server/src/ai');
const taste = require('../server/src/taste');
const { autoProvisionFirstCompanion } = require('../server/src/onboarding');
const { pValue, report } = require('../scripts/taste-report');

test.describe.configure({ mode: 'serial' });

test.describe('Three messages before the paywall', () => {
  let pool, server, base, realChat, cutover, reply, prompts;
  const set = (key, value) => pool.query(
    'INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = $2::jsonb', [key, JSON.stringify(value)]);

  test.beforeAll(async () => {
    pool = getPool();
    realChat = ai.chatCompletion;
    ai.chatCompletion = async (system) => { prompts.push(system); if (reply instanceof Error) throw reply; return { content: 'Hey you, how was your day?', ...reply }; };
    process.env.PAYWALL_ENFORCE = '1'; // without it everyone counts as subscribed in tests
    cutover = (await pool.query("SELECT value FROM app_settings WHERE key = 'hard_paywall_cutover_at'")).rows[0].value;
    const app = express();
    app.use(express.json());
    app.use('/api/chat', require('../server/src/chat-api'));
    app.use('/api/chat', require('../server/src/tts-api'));
    app.use('/api/billing', require('../server/src/billing-api'));
    await new Promise((r) => { server = app.listen(0, r); });
    base = `http://127.0.0.1:${server.address().port}`;
    await set('hard_paywall_enabled', true);
    await set('hard_paywall_cutover_at', '2000-01-01T00:00:00Z');
  });
  test.beforeEach(() => { reply = {}; prompts = []; });
  test.afterAll(async () => {
    ai.chatCompletion = realChat;
    delete process.env.PAYWALL_ENFORCE;
    await set('hard_paywall_cutover_at', cutover);
    await set('hard_paywall_enabled', false);
    await set('taste_enabled', false);
    await set('taste_pct', 50);
    server.close();
  });

  /** A new person with Lily and `files` of her photos in the library. */
  async function newcomer(request, { mode = true, pct = 100, levels = [0, 0, 0, 0] } = {}) {
    await set('taste_enabled', false); // the server gives her at sign-up by itself
    const user = await createTestUser(request);
    await set('taste_enabled', mode);
    await set('taste_pct', pct);
    const girl = await autoProvisionFirstCompanion(user.userId, pool, { force: true });
    expect(girl.companionId).toBeTruthy();
    await pool.query("UPDATE user_companions SET avatar_url = $2 WHERE id = $1", [girl.companionId, `https://x.test/${girl.companionId}.jpg`]);
    for (const [i, level] of levels.entries()) {
      await pool.query(
        `INSERT INTO companion_media (companion_id, media_url, media_type, prompt, tags, content_level) VALUES ($1, $2, 'image', '', $3, $4)`,
        [girl.companionId, `https://x.test/${girl.companionId}-${level}-${i}.jpg`, i ? ['beach'] : ['selfie', 'red dress'], level]);
    }
    return { ...user, girl: girl.companionId };
  }
  async function say(u, content, { path = 'message' } = {}) {
    const r = await fetch(`${base}/api/chat/${u.girl}/${path}`, { method: 'POST', headers: { ...u.authHeaders, 'User-Agent': 'Mozilla/5.0 (iPhone) Capacitor lovetta-ios' }, body: JSON.stringify({ content }) });
    const events = (await r.text()).split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
    return { done: events.find((e) => e.type === 'done'), error: events.find((e) => e.type === 'error') };
  }
  const status = async (u) => (await fetch(`${base}/api/billing/status`, { headers: u.authHeaders })).json();

  test('three replies with selfies on the first and the third, then the paywall', async ({ request }) => {
    const u = await newcomer(request);
    expect((await status(u)).taste).toEqual({ companionId: u.girl, left: 3 });
    const one = await say(u, 'hi');
    expect(one.done).toMatchObject({ mediaType: 'image', mediaPending: false, tasteLeft: 2, shouldRequestTip: false });
    expect(one.done.mediaUrl, 'a selfie before any other photo').toContain('-0-0.jpg');
    expect(prompts[0]).toContain('selfie of you is attached');
    expect(prompts[0], 'her words must match the photo').toContain('it shows: red dress');
    const two = await say(u, 'good, and you?');
    expect(two.done).toMatchObject({ mediaUrl: null, tasteLeft: 1 });
    const three = await say(u, 'tell me more');
    expect(three.done.tasteLeft).toBe(0);
    expect(three.done.mediaUrl).toBeTruthy();
    expect(three.done.mediaUrl, 'never the same twice').not.toBe(one.done.mediaUrl);
    const four = await say(u, 'and?');
    expect(four.done).toBeUndefined();
    expect(four.error.code).toBe('subscription_required');
    expect((await status(u)).taste).toEqual({ companionId: u.girl, left: 0 });
    const chat = await (await fetch(`${base}/api/chat/${u.girl}`, { headers: u.authHeaders })).json();
    expect(chat.taste.left).toBe(0);
    expect(chat.messages.filter((m) => m.media_type === 'image' && m.media_url)).toHaveLength(2);
  });

  test('he writes Dutch and the reply came out in English: he sees Dutch, an English chat is untouched (#3020)', async ({ request }) => {
    const realPlain = ai.plainChatCompletion;
    ai.plainChatCompletion = async (system) => ({ content: /two lines/.test(system) ? 'LANGUAGE: Dutch\nLINE: Rustig aan schat, ik wil je eerst plagen.' : 'NO', costUsd: 0 });
    try {
      const u = await newcomer(request);
      reply = { content: 'Not so fast, let me tease you a little first.' };
      const saved = async () => (await pool.query(
        `SELECT m.content, m.quality_flags FROM messages m JOIN conversations c ON c.id = m.conversation_id
          WHERE c.user_id = $1 AND m.role = 'assistant' ORDER BY m.created_at DESC LIMIT 1`, [u.userId])).rows[0];
      expect((await say(u, 'Ik wil je kussen, kom bij mij')).done).toBeTruthy();
      expect((await saved()).content).toBe('Rustig aan schat, ik wil je eerst plagen.');
      expect((await saved()).quality_flags).toContain('translated_reply');
      await say(u, 'I want to kiss you now');
      expect((await saved()).content).toBe('Not so fast, let me tease you a little first.');
      expect((await saved()).quality_flags).not.toContain('translated_reply');
    } finally { ai.plainChatCompletion = realPlain; }
  });

  test('a photo he asks for comes at once and nothing is generated', async ({ request }) => {
    const u = await newcomer(request);
    reply = { content: 'Here you go [IMAGE: me on the beach]' };
    await say(u, 'hello');
    const asked = await say(u, 'send me a photo');
    expect(asked.done.mediaUrl).toBeTruthy();
    expect(asked.done.mediaPending).toBe(false);
  });

  test('asked for a photo of a girl who has none: she does not act as if she sent it (#2203)', async ({ request }) => {
    const u = await newcomer(request, { levels: [] });
    reply = { content: "You caught me with paint on my hands. Here's me in the studio. What are you up to?" };
    const asked = await say(u, 'send me a photo');
    expect(asked.done.mediaUrl).toBeNull();
    expect(prompts[prompts.length - 1]).toContain('none can go out with this reply');
    const chat = await (await fetch(`${base}/api/chat/${u.girl}`, { headers: u.authHeaders })).json();
    const hers = chat.messages[chat.messages.length - 1].content;
    expect(hers).toContain('paint on my hands');
    expect(hers).not.toContain("Here's me");
  });

  test('she writes as if a photo went, in his language: a real one goes, or the words change (#2203)', async ({ request }) => {
    const realPlain = ai.plainChatCompletion;
    // the small model's yes/no: any handing over in Russian counts
    ai.plainChatCompletion = async (q, [m]) => ({ content: /as if a photo/.test(q) && /Держи|лови/.test(m.content) ? 'YES' : 'NO' });
    try {
      const u = await newcomer(request);
      await say(u, 'привет');
      reply = { content: 'Держи, только что сняла.' };
      const two = await say(u, 'как дела');
      expect(two.done.mediaUrl, 'she has an unseen selfie, so it goes').toBeTruthy();
      const bare = await newcomer(request, { levels: [] });
      const none = await say(bare, 'Скинь селфи');
      expect(none.done.mediaUrl).toBeNull();
      expect(none.done.content).not.toContain('Держи');
    } finally { ai.plainChatCompletion = realPlain; }
  });

  test('she names a dress her photo does not show: written again, then a ready line; a match, a dream and a silent check go as they are (#3213)', async ({ request }) => {
    const realPlain = ai.plainChatCompletion;
    let silent = false; const asked = [];
    ai.plainChatCompletion = async (q, [m]) => {
      if (!/VERDICT:/.test(q)) return { content: 'NO' };
      asked.push(q);
      if (silent) throw new Error('not configured');
      if (/blue dress|платье/.test(m.content)) return { content: `WORDS: ${/платье/.test(m.content) ? 'я в синем платье' : 'I am in a blue dress'}\nVERDICT: CLASH` };
      return { content: /picnic/.test(m.content) ? 'WORDS: none\nVERDICT: OFFER' : 'WORDS: none\nVERDICT: FINE' };
    };
    // each call of the chat model takes the next answer, the last one stays
    const inTurn = (...list) => { reply = { get content() { return list.length > 1 ? list.shift() : list[0]; } }; };
    const person = async () => {
      const u = await newcomer(request);
      await pool.query("UPDATE companion_media SET prompt = 'morning selfie by the window in a cream sweater', tags = ARRAY['selfie','sweater'] WHERE companion_id = $1", [u.girl]);
      return u;
    };
    try {
      const u = await person();
      inTurn('Another photo of me, I am in a blue dress.', 'Here I am in my sweater.');
      expect((await say(u, 'hi')).done.content).toBe('Here I am in my sweater.');
      expect(asked[0], 'the check knows the photo, not its hour').toContain('selfie by the window in a cream sweater; sweater.');
      expect(prompts[0], 'so does she').toContain('it shows: selfie by the window in a cream sweater');
      expect(prompts[1]).toContain('WRITE THIS REPLY AGAIN');

      const twice = await person();
      inTurn('Вот другое моё фото — я в синем платье.');
      const { done } = await say(twice, 'hi');
      expect(done.mediaUrl).toBeTruthy();
      expect(done.content).toBe(taste.SELFIE_LINE);

      for (const fine of ['Me by the window in my sweater.', 'Imagine us at a picnic, me in a sundress.']) {
        const v = await person();
        inTurn(fine); prompts = [];
        expect((await say(v, 'hi')).done.content).toBe(fine);
        expect(prompts).toHaveLength(1);
      }

      silent = true;
      const w = await person();
      inTurn('I am in a blue dress.');
      expect((await say(w, 'hi')).done.content).toBe('I am in a blue dress.');
    } finally { ai.plainChatCompletion = realPlain; }
  });

  test('a blank cheque never reaches him: rewritten, then her ready honest line (#2237)', async ({ request }) => {
    const u = await newcomer(request);
    reply = { content: "You're right, I keep steering. So no redirects — tell me what you want and I'll listen." };
    const { done } = await say(u, 'and you change again');
    expect(done.content).toContain('honest bit');
    expect(done.content).not.toContain('redirects');
    expect(prompts[1]).toContain('WRITE THIS REPLY AGAIN');
  });

  test('only modest photos (level 0), a crisis reply none at all, the next one brings it', async ({ request }) => {
    const u = await newcomer(request, { levels: [1, 1, 0] });
    reply = { crisis: true };
    expect((await say(u, 'hi')).done.mediaUrl).toBeNull();
    reply = {};
    expect((await say(u, 'thanks')).done.mediaUrl).toContain('-0-2.jpg');
  });

  test('a failed reply gives the message back; other paid features stay closed', async ({ request }) => {
    const u = await newcomer(request);
    reply = new Error('down');
    expect((await say(u, 'hi')).error).toBeTruthy();
    expect((await status(u)).taste.left).toBe(3);
    reply = {};
    for (const path of ['next', 'request-media']) {
      const { done, error } = await say(u, '', { path });
      expect(done, path).toBeUndefined();
      expect(['subscription_required', 'media_disabled']).toContain(error.code);
    }
    expect((await status(u)).taste.left).toBe(3);
  });

  test('he can hear her when he taps, nothing is spoken by itself, the other half cannot', async ({ request }) => {
    const hear = async (u, source) => {
      const { rows: [m] } = await pool.query("SELECT m.id FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.companion_id = $1 AND m.role = 'assistant' LIMIT 1", [u.girl]);
      const r = await fetch(`${base}/api/chat/tts`, { method: 'POST', headers: u.authHeaders, body: JSON.stringify({ messageId: m.id, source }) });
      return { status: r.status, code: (await r.json()).code };
    };
    const u = await newcomer(request);
    expect((await hear(u, 'manual')).status, 'let through to the voice service, which has no key here').toBe(500);
    expect((await hear(u, 'auto')).code).toBe('subscription_required');
    expect((await hear(await newcomer(request, { pct: 0 }), 'manual')).code).toBe('subscription_required');
  });

  test('two messages at once cannot go past three', async ({ request }) => {
    const u = await newcomer(request);
    const all = await Promise.all([1, 2, 3, 4, 5].map((n) => say(u, `hi ${n}`)));
    expect(all.filter((r) => r.done)).toHaveLength(3);
  });

  test('the other half, and everyone when it is off, meet the paywall as before', async ({ request }) => {
    const control = await newcomer(request, { pct: 0 });
    expect((await status(control)).taste).toBeNull();
    expect((await say(control, 'hi')).error.code).toBe('subscription_required');
    const off = await newcomer(request, { mode: false });
    expect((await pool.query('SELECT 1 FROM taste_test WHERE user_id = $1', [off.userId])).rowCount).toBe(0);
    expect((await say(off, 'hi')).error.code).toBe('subscription_required');
    // «test» is for our own accounts only
    const own = await newcomer(request, { mode: 'test' });
    expect((await status(own)).taste.left).toBe(3);
    await pool.query("UPDATE users SET email = 'someone' || id || '@gmail.com' WHERE id = $1", [own.userId]);
    expect((await status(own)).taste).toBeNull();
    const r = await report(pool);
    expect(r.taste.people).toBe(1);
  });

  test('the report tells chance from difference', () => {
    expect(pValue(9, 1000, 11, 1000)).toBeGreaterThan(0.5);
    expect(pValue(100, 1000, 150, 1000)).toBeLessThan(0.01);
  });
});
