// Holiday looks, what she sends unasked, and the letter (#1529, #1530).
const { test, expect } = require('@playwright/test');
const { Pool } = require('pg');
const { BASE, createTestUser } = require('./helpers');

const DB_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';
const NOW = new Date('2026-12-26T19:00:00Z');

test.describe.serial('Holidays and drops', () => {
  let pool, user, girl, conv;
  const face = `https://cdn.test/face-${Date.now()}.jpg`;
  const set = (key, value) => pool.query('UPDATE app_settings SET value = $2 WHERE key = $1', [key, JSON.stringify(value)]);

  test.beforeAll(async ({ request }) => {
    pool = new Pool({ connectionString: DB_URL });
    process.env.DATABASE_URL = DB_URL;
    user = await createTestUser(request);
    ({ rows: [{ id: girl }] } = await pool.query(
      `INSERT INTO user_companions (user_id, name, personality, avatar_url) VALUES ($1, 'Mira', 'warm', $2) RETURNING id`, [user.userId, face]));
    ({ rows: [{ id: conv }] } = await pool.query('INSERT INTO conversations (user_id, companion_id) VALUES ($1, $2) RETURNING id', [user.userId, girl]));
  });
  test.afterAll(async () => {
    for (const key of ['holiday_prepare_enabled', 'holiday_live', 'holiday_mail_live', 'media_drops_enabled']) await set(key, false);
    await pool.end();
  });

  test('pictures are made once per face, at the store level', async () => {
    const { HOLIDAYS, prepareFace } = require('../server/src/holidays');
    let n = 0;
    const calls = [];
    const generate = async (avatar, prompt, opts) => { calls.push(opts.platform); return { url: `https://cdn.test/images/${girl}/h${Date.now()}-${n++}.jpg`, cost: 0.035 }; };
    expect(await prepareFace(pool, HOLIDAYS[0], { avatarUrl: face, companionId: girl }, generate)).toBe(3);
    expect(await prepareFace(pool, HOLIDAYS[0], { avatarUrl: face, companionId: girl }, generate)).toBe(0);
    expect(calls).toEqual(['playstore', 'playstore', 'playstore']);
  });

  test('a face that keeps failing the check is not paid for again (#1666)', async () => {
    const { HOLIDAYS, prepareFace } = require('../server/src/holidays');
    const bad = `${face}?refused=${Date.now()}`;
    let calls = 0;
    const refuse = async () => { calls++; throw new Error('image generation failed — check_failed: other_face'); };
    for (let i = 0; i < 5; i++) await prepareFace(pool, HOLIDAYS[0], { avatarUrl: bad, companionId: girl }, refuse);
    expect(calls).toBe(2 * HOLIDAYS[0].scenes.length);
  });

  test('a visit brings one holiday photo, once, and only when switched on', async ({ request }) => {
    const { deliverHoliday } = require('../server/src/holidays');
    expect(await deliverHoliday(user.userId, { now: NOW })).toBeNull();
    await set('holiday_live', true);
    expect(await deliverHoliday(user.userId, { now: NOW })).toBeTruthy();
    expect(await deliverHoliday(user.userId, { now: NOW })).toBeNull();
    // New Year's Eve brings a second, different one.
    // The first one is of NOW, whatever day the test runs on: on 31.12 itself it would count as the second.
    await pool.query('UPDATE media_drops SET created_at = $2 WHERE user_id = $1', [user.userId, NOW]);
    expect(await deliverHoliday(user.userId, { now: new Date('2026-12-31T19:00:00Z') })).toBeTruthy();
    const { rows } = await pool.query(`SELECT media_url, content FROM messages WHERE conversation_id = $1 AND proactive_slot = 'holiday'`, [conv]);
    expect(new Set(rows.map((r) => r.media_url)).size).toBe(2);
    expect(rows.every((r) => r.content)).toBeTruthy();
    const res = await request.get(`${BASE}/api/chat/${girl}`, { headers: { Authorization: `Bearer ${user.accessToken}` } });
    expect(res.ok()).toBeTruthy();
  });

  test('the letter goes once, only to a confirmed address that did not opt out', async () => {
    const { runHolidayMail } = require('../server/src/holiday-mail');
    await set('holiday_mail_live', true);
    const email = `holiday.letter.${Date.now()}@gmail.com`; // never sent: send is a stub
    await pool.query('UPDATE users SET email = $2, email_verified = TRUE, last_activity = NOW() + INTERVAL \'1 day\' WHERE id = $1', [user.userId, email]);
    const to = [];
    const send = async (row) => to.push(row.email);
    await runHolidayMail({ now: NOW, send, limit: 1 });
    await runHolidayMail({ now: NOW, send, limit: 1 });
    expect(to.filter((e) => e === email)).toHaveLength(1);
  });

  test('a letter the mail route refused is sent on a later pass (#1664)', async () => {
    const { runHolidayMail } = require('../server/src/holiday-mail');
    await set('holiday_mail_live', true);
    await pool.query(`DELETE FROM media_drops WHERE user_id = $1 AND key LIKE 'mail:%'`, [user.userId]);
    await pool.query(`UPDATE users SET email = $2, email_verified = TRUE, last_activity = NOW() + INTERVAL '2 days' WHERE id = $1`,
      [user.userId, `holiday.retry.${Date.now()}@gmail.com`]);
    expect(await runHolidayMail({ now: NOW, send: async () => ({ failed: true }), limit: 1 })).toBe(0);
    expect(await runHolidayMail({ now: NOW, send: async () => ({}), limit: 1 })).toBe(1);
  });

  test('due drops: first day, then morning and evening, rarer after silence, never at night', () => {
    const { dueDrops } = require('../server/src/drops');
    const now = new Date('2026-12-26T19:00:00Z');
    const ago = (h) => new Date(now - h * 3600000);
    const keys = (o) => dueDrops({ day: '2026-12-26', now, hour: 19, ...o }).map((d) => d.key);
    expect(keys({ boughtAt: ago(1), lastUserAt: ago(0.1) })).toEqual(['first:photo', 'first:video']);
    expect(keys({ boughtAt: ago(5), lastUserAt: ago(4) })).toEqual(['first:photo', 'first:video', 'first:quiet30', 'first:quiet3h']);
    expect(keys({ boughtAt: ago(100), lastUserAt: ago(2) })).toContain('day:2026-12-26:pm');
    expect(keys({ boughtAt: ago(100), lastUserAt: ago(2), hour: 10 })).toEqual(['day:2026-12-26:am']);
    expect(keys({ boughtAt: ago(100), lastUserAt: ago(2), hour: 3 })).toEqual([]);
    expect(keys({ boughtAt: ago(900), lastUserAt: ago(96) }).length).toBeLessThanOrEqual(1);
  });

  test('«a little more» follows the photo at once or waits for a pause (#2065)', async ({ request }) => {
    const { runDrops } = require('../server/src/drops');
    await set('media_drops_enabled', true);
    const start = new Date('2026-12-26T10:00:00Z');
    const at = (h) => new Date(start.getTime() + h * 3600000);
    const him = await createTestUser(request);
    const avatar = `https://cdn.test/day-${Date.now()}.jpg`;
    await pool.query(`UPDATE users SET timezone = 'UTC' WHERE id = $1`, [him.userId]);
    await pool.query(`DELETE FROM subscriptions WHERE user_id = $1`, [him.userId]);
    await pool.query(`INSERT INTO subscriptions (user_id, plan, payment_provider, status, purchased_at) VALUES ($1, 'monthly', 'revenuecat', 'active', $2)`, [him.userId, start]);
    const { rows: [her] } = await pool.query(`INSERT INTO user_companions (user_id, name, personality, avatar_url) VALUES ($1, 'Ava', 'warm', $2) RETURNING id`, [him.userId, avatar]);
    const { rows: [talk] } = await pool.query('INSERT INTO conversations (user_id, companion_id) VALUES ($1, $2) RETURNING id', [him.userId, her.id]);
    const file = (type, name) => pool.query(`INSERT INTO companion_media (companion_id, media_url, media_type, prompt, content_level, labeled_at) VALUES ($1, $2, $3, 'x', 0, NOW())`, [her.id, `https://cdn.test/images/${her.id}/${name}`, type]);
    const keys = async (h) => {
      await runDrops({ userId: him.userId, now: at(h) });
      return (await pool.query('SELECT key FROM media_drops WHERE user_id = $1 ORDER BY id', [him.userId])).rows.map((r) => r.key).sort();
    };
    await file('image', '1.jpg');
    expect(await keys(0.1)).toEqual(['first:photo']);
    await file('image', '2.jpg');
    await file('video', '1.mp4');
    await pool.query(`INSERT INTO messages (conversation_id, role, content, created_at) VALUES ($1, 'user', 'hey', $2)`, [talk.id, at(2)]);
    expect(await keys(2.05)).toEqual(['first:photo']); // in the middle of the talk — silence
    expect(await keys(2.8)).toEqual(['first:photo', 'first:quiet30']); // one at a time
    expect(await keys(2.9)).toEqual(['first:photo', 'first:quiet30', 'first:video']);
    const { rows: [msg] } = await pool.query(`SELECT content FROM messages WHERE conversation_id = $1 AND media_type = 'video'`, [talk.id]);
    expect(msg.content).not.toMatch(/a little more/i);
  });

  test('her line comes in the language he writes (#1665)', async () => {
    const { drop, currentGirl } = require('../server/src/drops');
    const ai = require('../server/src/ai');
    const real = ai.plainChatCompletion;
    ai.plainChatCompletion = async () => ({ content: 'Pst, ich habe ein Geheimnis.' });
    try {
      await pool.query(`INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'user', 'Ich streichel über deinen Bauch, und du?')`, [conv]);
      const media = { media_url: `https://cdn.test/images/${girl}/de.jpg`, media_type: 'image', content_level: 0 };
      const id = await drop(pool, { user: { user_id: user.userId }, girl: await currentGirl(pool, user.userId), key: 'de:1', media, text: 'Shh, I have a secret.', slot: 'daily_drop', push: false });
      const { rows: [msg] } = await pool.query('SELECT content FROM messages WHERE id = $1', [id]);
      expect(msg.content).toBe('Pst, ich habe ein Geheimnis.');
    } finally { ai.plainChatCompletion = real; }
  });

  test('a surprise with her reply waits for its moment and suits it (#2074)', async ({ request }) => {
    const { milestoneMedia } = require('../server/src/drops');
    await set('media_drops_enabled', true);
    const him = await createTestUser(request);
    const avatar = `https://cdn.test/step-${Date.now()}.jpg`;
    await pool.query(`DELETE FROM subscriptions WHERE user_id = $1`, [him.userId]);
    await pool.query(`INSERT INTO subscriptions (user_id, plan, payment_provider, status, purchased_at) VALUES ($1, 'monthly', 'revenuecat', 'active', NOW() - INTERVAL '1 hour')`, [him.userId]);
    const { rows: [her] } = await pool.query(`INSERT INTO user_companions (user_id, name, personality, avatar_url) VALUES ($1, 'Ava', 'warm', $2) RETURNING *`, [him.userId, avatar]);
    const { rows: [talk] } = await pool.query('INSERT INTO conversations (user_id, companion_id) VALUES ($1, $2) RETURNING id', [him.userId, her.id]);
    const file = async (name, prompt) => {
      const url = `https://cdn.test/images/${her.id}/${name}`;
      await pool.query(`INSERT INTO companion_media (companion_id, media_url, media_type, prompt, content_level) VALUES ($1, $2, 'image', $3, 0)`, [her.id, url, prompt]);
      return url;
    };
    const say = (n) => pool.query(`INSERT INTO messages (conversation_id, role, content) SELECT $1, 'user', 'hey' FROM generate_series(1, $2::int)`, [talk.id, n]);
    const step = (said, replyText = 'I am at home, thinking of you') => milestoneMedia(pool, { userId: him.userId, conversationId: talk.id, girl: her, replyText, said, platform: 'web' });
    await file('1.jpg', 'showing the soles of her feet');
    await file('2.jpg', 'red dress on the beach');
    await file('3.jpg', 'on the last night of the year with a sparkler');
    await say(3);
    expect(await step('hey')).toBeNull();
    await say(1);
    expect(await step('hey')).toBeNull(); // nothing that suits
    const plain = await file('4.jpg', 'smiling selfie on the sofa');
    expect(await step('My father passed away last week')).toBeNull();
    await say(1);
    expect((await step('hey'))?.url).toBe(plain); // the 5th message brings what the 4th could not
    await file('5.jpg', 'smiling selfie in a sweater');
    await say(1);
    expect(await step('hey')).toBeNull(); // once
  });

  test('a drop from the library is never the same file twice', async () => {
    const { drop, unseenMedia, currentGirl } = require('../server/src/drops');
    const url = `https://cdn.test/images/${girl}/lib.jpg`;
    await pool.query(`INSERT INTO companion_media (companion_id, media_url, media_type, prompt, content_level) VALUES ($1, $2, 'image', 'x', 0)`, [girl, url]);
    const her = await currentGirl(pool, user.userId);
    const find = () => unseenMedia(pool, { userId: user.userId, avatarUrl: face, type: 'image', level: 1 });
    const media = await find();
    expect(media.media_url).toBe(url);
    expect(await drop(pool, { user: { user_id: user.userId }, girl: her, key: 'day:x', media, text: 'hi', slot: 'daily_drop', push: false })).toBeTruthy();
    expect(await find()).toBeNull();
  });
});
