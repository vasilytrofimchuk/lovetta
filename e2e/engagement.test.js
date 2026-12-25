process.env.NODE_ENV = 'test';
process.env.OPENROUTER_API_KEY = '';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';

const { test, expect } = require('@playwright/test');
const { getPool } = require('../server/src/db');
const e = require('../server/src/engagement');
const { BASE, createTestUser } = require('./helpers');

test.describe.configure({ mode: 'serial' });

test.describe('Reasons to come back (#1477)', () => {
  let pool;
  const userIds = [];

  async function payer({ lastDaysAgo = 1, boughtDaysAgo = 5, endsInDays = 25, provider = 'revenuecat', words = [], proactive = null, tz = 'UTC' } = {}) {
    const email = `conativer.engage${Date.now()}${Math.random().toString(36).slice(2, 8)}@gmail.com`;
    const { rows: [u] } = await pool.query(
      `INSERT INTO users (email, password_hash, email_verified, birth_month, birth_year, terms_accepted, privacy_accepted, ai_consent_at, ai_named_consent_at, timezone)
       VALUES ($1, 'hash', TRUE, 1, 1995, true, true, NOW(), NOW(), $2) RETURNING id`, [email, tz]);
    userIds.push(u.id);
    const { rows: [c] } = await pool.query(
      `INSERT INTO user_companions (user_id, name, personality, age, avatar_url) VALUES ($1, 'Lily', 'warm', 24, 'https://x.test/a.jpg') RETURNING id`, [u.id]);
    const { rows: [conv] } = await pool.query(
      `INSERT INTO conversations (user_id, companion_id, last_message_at) VALUES ($1, $2, NOW()) RETURNING id`, [u.id, c.id]);
    for (const [i, w] of words.entries()) {
      await pool.query(`INSERT INTO messages (conversation_id, role, content, created_at)
        VALUES ($1, 'user', $2, NOW() - make_interval(days => $3) + make_interval(secs => $4))`, [conv.id, w, lastDaysAgo, i]);
    }
    await pool.query(
      `INSERT INTO subscriptions (user_id, plan, status, payment_provider, current_period_end, purchased_at)
       VALUES ($1, 'monthly', 'active', $2, NOW() + make_interval(days => $3), NOW() - make_interval(days => $4))`,
      [u.id, provider, endsInDays, boughtDaysAgo]);
    if (proactive === false) await pool.query('INSERT INTO user_preferences (user_id, proactive_messages) VALUES ($1, FALSE)', [u.id]);
    return { id: u.id, conv: conv.id, companion: c.id };
  }

  // The model: picks the first real message, answers the check with "NO" (nothing invented).
  const model = (quote, text) => async (prompt) => {
    if (prompt.startsWith('You check')) return { content: 'NO', costUsd: 0 };
    if (prompt.includes('HIS MESSAGES')) return { content: JSON.stringify({ quote, text }), costUsd: 0 };
    return { content: 'Good morning, how did you sleep?', costUsd: 0 };
  };
  const photo = async () => 'https://x.test/morning.jpg';
  const notes = async (p) => (await pool.query(`SELECT content, media_url FROM messages WHERE conversation_id = $1 AND proactive_slot = 'morning_note'`, [p.conv])).rows;
  const run = (p, extra = {}) => e.runMorningNotes({ userId: p.id, ignoreDaytime: true, photo, complete: model('job interview today', '*smiles* Morning! How did the job interview go?'), ...extra });

  test.beforeAll(() => { pool = getPool(); });
  test.afterAll(async () => { for (const id of userIds) await pool.query('DELETE FROM users WHERE id = $1', [id]); });

  test('morning note: from his words, with a photo, once a day', async () => {
    const p = await payer({ words: ['I have a job interview today, wish me luck'] });
    await run(p);
    await run(p);
    const sent = await notes(p);
    expect(sent).toHaveLength(1);
    expect(sent[0].content).toContain('job interview');
    expect(sent[0].media_url).toBe('https://x.test/morning.jpg');
    const { rows } = await pool.query(`SELECT kind FROM daily_moments WHERE user_id = $1 ORDER BY kind`, [p.id]);
    expect(rows.map(r => r.kind)).toEqual(['morning', 'photo']);
  });

  test('a quote he never wrote is not used; intimate words are never passed on', async () => {
    const p = await payer({ words: ['I want to kiss your neck in bed tonight', 'I have a job interview today, wish me luck'] });
    expect(await e.safeRecentWords(pool, p.conv)).toEqual(['I have a job interview today, wish me luck']);
    await run(p, { complete: model('the jasmine tea you liked', '*smiles* I made the jasmine tea you liked.') });
    expect((await notes(p))[0].content).toBe('Good morning, how did you sleep?');
  });

  test('not to free users, gifts, people who switched it off, or at night; rarer when silent', async () => {
    const off = await payer({ words: ['hello there my friend'], proactive: false });
    const gifted = await payer({ words: ['hello there my friend'], provider: 'gift' });
    const lapsed = await payer({ words: ['hello there my friend'], endsInDays: -1 });
    const night = await payer({ words: ['hello there my friend'] });
    for (const p of [off, gifted, lapsed]) await run(p);
    await run(night, { ignoreDaytime: false, now: new Date(new Date().setUTCHours(2, 0, 0, 0) + 86400000) });
    for (const p of [off, gifted, lapsed, night]) expect(await notes(p)).toHaveLength(0);

    expect([1, 5, 6, 14, 15, 30, 31].map(e.noteGapDays)).toEqual([1, 1, 3, 3, 7, 7, null]);
    const quiet = await payer({ words: ['hello there my friend'], lastDaysAgo: 8, boughtDaysAgo: 10 });
    const today = e.localNow('UTC').day;
    await pool.query(`INSERT INTO daily_moments (user_id, day, kind) VALUES ($1, $2::date - 2, 'morning')`, [quiet.id, today]);
    await run(quiet);
    expect(await notes(quiet)).toHaveLength(0);
    await pool.query(`UPDATE daily_moments SET day = $2::date - 3 WHERE user_id = $1`, [quiet.id, today]);
    await run(quiet);
    expect(await notes(quiet)).toHaveLength(1);
  });

  test('30-day gift: only a renewed subscription, once; a failed video is tried again', async () => {
    const young = await payer({ words: ['hello there my friend'], boughtDaysAgo: 29, endsInDays: 31 });
    const leaving = await payer({ words: ['hello there my friend'], boughtDaysAgo: 30, endsInDays: 1 });
    const renewed = await payer({ words: ['hello there my friend'], boughtDaysAgo: 31, endsInDays: 29 });
    const image = async () => 'https://x.test/new-look.jpg';
    const complete = async () => ({ content: 'A month together! Do you like my new look?' });
    const gift = (p, video) => e.runAnniversaryGifts({ userId: p.id, ignoreDaytime: true, photo: image, video, complete });
    const old = await payer({ words: ['hello there my friend'], boughtDaysAgo: 180, endsInDays: 185 });
    expect(await e.giftCountdown(pool, old.id)).toBeNull();
    for (const p of [young, leaving, old]) expect((await gift(p, async () => 'v')).sent).toHaveLength(0);

    expect((await gift(renewed, async () => { throw new Error('no video'); })).sent).toHaveLength(0);
    expect((await gift(renewed, async () => 'https://x.test/kiss.mp4')).sent).toHaveLength(1);
    expect((await gift(renewed, async () => 'https://x.test/kiss.mp4')).sent).toHaveLength(0);
    const { rows } = await pool.query(`SELECT media_type FROM messages WHERE conversation_id = $1 AND proactive_slot = 'anniversary' ORDER BY created_at`, [renewed.conv]);
    expect(rows.map(r => r.media_type)).toEqual(['image', 'video']);
    expect(await e.giftCountdown(pool, renewed.id)).toBeNull();
    expect((await e.giftCountdown(pool, young.id)).daysLeft).toBe(1);
  });

  test('memory is readable, without scenes, and a fact can be deleted by its owner only', async ({ request }) => {
    const user = await createTestUser(request);
    userIds.push(user.userId);
    const { rows: [c] } = await pool.query(
      `INSERT INTO user_companions (user_id, name, personality, age) VALUES ($1, 'Lily', 'warm', 24) RETURNING id`, [user.userId]);
    const today = await request.get(`${BASE}/api/chat/${c.id}/today`, { headers: user.authHeaders });
    expect((await today.json()).relationship).toMatchObject({ days: 0, level: 1, name: 'Just met' });
    const { rows: [conv] } = await pool.query('SELECT id FROM conversations WHERE companion_id = $1', [c.id]);
    for (const [category, fact] of [['life', 'User works as a nurse'], ['preferences', 'User likes hiking'],
      ['preferences', 'User has a cuckolding kink'], ['intimacy', 'User enjoys being watched'], ['life', 'User initiates a scene with Lily']]) {
      await pool.query('INSERT INTO companion_memories (conversation_id, category, fact) VALUES ($1, $2, $3)', [conv.id, category, fact]);
    }
    const url = `${BASE}/api/companions/${c.id}/memory`;
    const list = (await (await request.get(url, { headers: user.authHeaders })).json()).memories;
    expect(list.map(m => m.text)).toEqual(['You work as a nurse', 'You like hiking']);

    const other = await createTestUser(request);
    userIds.push(other.userId);
    expect((await request.delete(`${url}/${list[0].id}`, { headers: other.authHeaders })).status()).toBe(404);
    expect((await request.delete(`${url}/${list[0].id}`, { headers: user.authHeaders })).ok()).toBe(true);
    expect((await (await request.get(url, { headers: user.authHeaders })).json()).memories).toHaveLength(1);

    const tz = await request.put(`${BASE}/api/user/timezone`, { headers: user.authHeaders, data: { timezone: 'Europe/Berlin' } });
    expect(tz.ok()).toBe(true);
    expect((await request.put(`${BASE}/api/user/timezone`, { headers: user.authHeaders, data: { timezone: 'Mars/Base' } })).status()).toBe(400);
  });
});

test.describe('Android push (#1477)', () => {
  test('sends through Firebase only with a key, and forgets a dead device', async ({ request }) => {
    const { generateKeyPairSync } = require('crypto');
    const { sendFcmPushToUser, fcmConfigured } = require('../server/src/push-fcm');
    const user = await createTestUser(request);
    for (const token of ['alive', 'dead']) {
      expect((await request.post(`${BASE}/api/user/push/subscribe-fcm`, { headers: user.authHeaders, data: { token: `${token}-${user.userId}` } })).ok()).toBe(true);
    }
    delete process.env.FCM_SERVICE_ACCOUNT_B64;
    expect(fcmConfigured()).toBe(false);
    expect((await (await request.get(`${BASE}/api/app-config`)).json()).androidPush).toBe(false);

    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    process.env.FCM_SERVICE_ACCOUNT_B64 = Buffer.from(JSON.stringify({ project_id: 'p', client_email: 'a@p.test', private_key: privateKey })).toString('base64');
    const sent = [];
    const fake = async (url, opts) => {
      if (url.includes('oauth2')) return { ok: true, json: async () => ({ access_token: 't', expires_in: 3600 }) };
      const { message } = JSON.parse(opts.body);
      if (message.token.startsWith('dead')) return { ok: false, status: 404, text: async () => 'UNREGISTERED' };
      sent.push(message);
      return { ok: true };
    };
    expect(await sendFcmPushToUser(user.userId, { title: 'Lily', body: 'Good morning', url: '/my/chat/1', image: 'https://cdn.test/a.jpg' }, { request: fake })).toBe(1);
    expect(sent[0]).toMatchObject({ notification: { title: 'Lily', image: 'https://cdn.test/a.jpg' }, data: { url: '/my/chat/1' } });
    const pool = require('../server/src/db').getPool();
    const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM fcm_subscriptions WHERE user_id = $1', [user.userId]);
    expect(rows[0].n).toBe(1);
    await pool.query('DELETE FROM users WHERE id = $1', [user.userId]);
    delete process.env.FCM_SERVICE_ACCOUNT_B64;
  });
});
