/** Choosing a girl before paying (tracker #1863): free, nothing generated, talking stays paid. */
process.env.OPENROUTER_API_KEY = '';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-000';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret-000';

const express = require('express');
const { test, expect } = require('@playwright/test');
const { createTestUser } = require('./helpers');
const { getPool } = require('../server/src/db');
const ai = require('../server/src/ai');
const { FREE_PICKS } = require('../server/src/free-pick');

test.describe.configure({ mode: 'serial' });

test.describe('A girl before the paywall', () => {
  let pool, server, base, realChat, cutover, asked;
  const set = (key, value) => pool.query(
    'INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO UPDATE SET value = $2::jsonb', [key, JSON.stringify(value)]);

  test.beforeAll(async () => {
    pool = getPool();
    realChat = ai.chatCompletion;
    asked = 0;
    ai.chatCompletion = async () => { asked += 1; return { content: 'generated' }; };
    process.env.PAYWALL_ENFORCE = '1';
    cutover = (await pool.query("SELECT value FROM app_settings WHERE key = 'hard_paywall_cutover_at'")).rows[0].value;
    const app = express();
    app.use(express.json());
    app.use('/api/chat', require('../server/src/chat-api'));
    app.use('/api/companions', require('../server/src/companion-api'));
    app.use('/api/billing', require('../server/src/billing-api'));
    await new Promise((r) => { server = app.listen(0, r); });
    base = `http://127.0.0.1:${server.address().port}`;
    await set('taste_enabled', false);
    await set('hard_paywall_enabled', true);
    await set('hard_paywall_cutover_at', '2000-01-01T00:00:00Z');
  });
  test.afterAll(async () => {
    ai.chatCompletion = realChat;
    delete process.env.PAYWALL_ENFORCE;
    await set('hard_paywall_cutover_at', cutover);
    await set('hard_paywall_enabled', false);
    server.close();
  });

  const call = async (u, method, path, data) => {
    const r = await fetch(base + path, { method, headers: u.authHeaders, body: data && JSON.stringify(data) });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const pick = async (u) => (await call(u, 'GET', '/api/billing/status')).body.pickGirl;
  const template = async (n) => (await pool.query('SELECT id, name, opener_line FROM companion_templates WHERE is_active = TRUE ORDER BY id LIMIT 1 OFFSET $1', [n])).rows[0];

  test('picks one, changes his mind, sees her own hello; the chat stays closed', async ({ request }) => {
    const u = await createTestUser(request);
    expect(await pick(u)).toBe('first');
    const one = await call(u, 'POST', '/api/companions', { templateId: (await template(0)).id });
    expect(one.status, JSON.stringify(one.body)).toBeLessThan(300);
    expect(await pick(u)).toBe('again');
    const t = await template(1);
    const two = await call(u, 'POST', '/api/companions', { templateId: t.id });
    expect(two.status).toBeLessThan(300);
    const { rows } = await pool.query('SELECT id FROM user_companions WHERE user_id = $1 AND is_active', [u.userId]);
    expect(rows.map((r) => r.id)).toEqual([two.body.companion.id]);
    const { rows: [hello] } = await pool.query(
      'SELECT content FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.companion_id = $1', [two.body.companion.id]);
    expect(hello.content).toBe(t.opener_line || `Hey, I'm ${t.name} 😊 How's your day going?`);
    expect(asked, 'nothing generated before he pays').toBe(0);

    const say = await fetch(`${base}/api/chat/${two.body.companion.id}/message`, { method: 'POST', headers: u.authHeaders, body: JSON.stringify({ content: 'hi' }) });
    expect(await say.text()).toContain('subscription_required');
    expect(asked).toBe(0);
  });

  test('not after he has written to someone', async ({ request }) => {
    const u = await createTestUser(request);
    const { body } = await call(u, 'POST', '/api/companions', { templateId: (await template(0)).id });
    await pool.query(`INSERT INTO messages (conversation_id, role, content) SELECT id, 'user', 'hi' FROM conversations WHERE companion_id = $1`, [body.companion.id]);
    expect(await pick(u)).toBeFalsy();
    expect((await call(u, 'POST', '/api/companions', { templateId: (await template(1)).id })).status).toBe(403);
  });

  test('not without end', async ({ request }) => {
    const u = await createTestUser(request);
    await pool.query(`INSERT INTO user_companions (user_id, name, personality, age, is_active) SELECT $1, 'Ann', 'kind', 25, FALSE FROM generate_series(1, $2)`, [u.userId, FREE_PICKS]);
    expect(await pick(u)).toBeFalsy();
    expect((await call(u, 'POST', '/api/companions', { templateId: (await template(0)).id })).status).toBe(403);
  });

  test('a girl described as a minor is refused and written down', async ({ request }) => {
    const u = await createTestUser(request);
    const r = await call(u, 'POST', '/api/companions', { name: 'Ann', personality: 'a shy schoolgirl', age: 18 });
    expect(r.status).toBe(400);
    expect(r.body.error).toContain('adult');
    await expect.poll(async () => (await pool.query(
      "SELECT metadata->>'reason' AS reason FROM user_events WHERE user_id = $1 AND event_type = 'girl_create_failed'", [u.userId])).rows[0]?.reason).toBe('underage_text');
  });
});
