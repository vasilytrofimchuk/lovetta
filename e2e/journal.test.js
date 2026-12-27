/** Every step a person takes is written down, and the ones before a cancellation are kept with it (tracker #1863). */
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';
const { test, expect } = require('@playwright/test');
const { BASE, createTestUser, adminHeaders } = require('./helpers');
const { getPool } = require('../server/src/db');
const { reportPayerTrouble, useSender } = require('../server/src/payer-trouble');

const RC_SECRET = process.env.REVENUECAT_WEBHOOK_SECRET || 'test-revenuecat-secret';
const pool = getPool();
const events = async (id, type) => (await pool.query(
  'SELECT metadata, created_at FROM user_events WHERE user_id = $1 AND event_type = $2 ORDER BY created_at', [id, type])).rows;
const rc = (request, event) => request.post(`${BASE}/api/webhooks/revenuecat`, {
  headers: { Authorization: `Bearer ${RC_SECRET}` }, data: { event } });

test('one step, a batch with its own times, and nothing foreign', async ({ request }) => {
  const u = await createTestUser(request);
  const post = (data) => request.post(`${BASE}/api/user/events`, { headers: u.authHeaders, data });
  expect((await post({ type: 'voice_played', metadata: { ms: 900 } })).ok()).toBe(true);
  expect((await post({ type: 'made_up_step' })).status()).toBe(400);
  const batch = await (await post({ events: [
    { type: 'screen_view', metadata: { screen: 'chat', nested: { a: 1 }, long: 'x'.repeat(1000) }, agoMs: 60000 },
    { type: 'made_up_step' },
    { type: 'app_left', agoMs: 1000 },
  ] })).json();
  expect(batch).toEqual({ ok: true, accepted: 2 });
  await expect.poll(async () => (await events(u.userId, 'app_left')).length).toBe(1);
  await expect.poll(async () => (await events(u.userId, 'screen_view')).length).toBe(1);
  const [view] = await events(u.userId, 'screen_view');
  expect(view.metadata.screen).toBe('chat');
  expect(view.metadata.nested).toBeUndefined();
  expect(view.metadata.long.length).toBeLessThanOrEqual(256);
  expect(Date.now() - new Date(view.created_at)).toBeGreaterThan(50000);
});

test('a cancellation keeps the steps before it; the admin sees the whole path without the words', async ({ request }) => {
  const u = await createTestUser(request);
  const exp = Date.now() + 30 * 86400000;
  const id = `rc_steps_${Date.now()}`;
  expect((await rc(request, { id: `${id}_a`, type: 'INITIAL_PURCHASE', app_user_id: u.userId, product_id: 'lovetta_monthly', store: 'APP_STORE', price: 19.99, expiration_at_ms: exp })).ok()).toBe(true);
  const { rows: [girl] } = await pool.query("INSERT INTO user_companions (user_id, name, personality, age) VALUES ($1, 'Ann', 'kind', 25) RETURNING id", [u.userId]);
  const { rows: [chat] } = await pool.query('INSERT INTO conversations (user_id, companion_id) VALUES ($1, $2) RETURNING id', [u.userId, girl.id]);
  await pool.query("INSERT INTO messages (conversation_id, role, content, media_error) VALUES ($1, 'assistant', 'my secret words', 'content_policy')", [chat.id]);
  await request.post(`${BASE}/api/user/events`, { headers: u.authHeaders, data: { type: 'media_load_failed', metadata: { source: 'chat' } } });
  await expect.poll(async () => (await events(u.userId, 'media_load_failed')).length).toBe(1);
  await rc(request, { id: `${id}_b`, type: 'CANCELLATION', cancel_reason: 'UNSUBSCRIBE', app_user_id: u.userId, product_id: 'lovetta_monthly', store: 'APP_STORE', expiration_at_ms: exp });
  await expect.poll(async () => (await events(u.userId, 'subscription_cancelled')).length).toBe(1);
  const [{ metadata }] = await events(u.userId, 'subscription_cancelled');
  const steps = metadata.last_steps.join('\n');
  expect(steps).toMatch(/^-\d+s /m);
  expect(steps).toContain('media_load_failed source=chat');
  expect(steps).toContain('media_error=content_policy');
  expect(steps).not.toContain('secret');

  const path = await (await request.get(`${BASE}/api/admin/users/${u.userId}/timeline?limit=100`, { headers: adminHeaders() })).json();
  const kinds = path.steps.map((s) => s.kind);
  for (const kind of ['event', 'message', 'billing']) expect(kinds).toContain(kind);
  expect(JSON.stringify(path)).not.toContain('secret');
  const { cancellations } = await (await request.get(`${BASE}/api/admin/cancellations`, { headers: adminHeaders() })).json();
  expect(cancellations.find((c) => c.userId === u.userId).steps.length).toBeGreaterThan(1);
  expect((await request.get(`${BASE}/api/admin/cancellations`)).ok()).toBe(false);
});

test('trouble of a paying person is told once an hour; others are not', async ({ request }) => {
  const sent = [];
  useSender(async (a) => { sent.push(a); });
  const free = await createTestUser(request);
  await pool.query('UPDATE users SET email = $2 WHERE id = $1', [free.userId, `free_${Date.now()}@relaysoftnorth.com`]);
  expect(await reportPayerTrouble(free.userId, 'voice_failed')).toBe(false);
  const payer = await createTestUser(request);
  await rc(request, { id: `rc_payer_${Date.now()}`, type: 'INITIAL_PURCHASE', app_user_id: payer.userId, product_id: 'lovetta_monthly', store: 'APP_STORE', price: 19.99, expiration_at_ms: Date.now() + 86400000 });
  expect(await reportPayerTrouble(payer.userId, 'voice_failed'), 'a tester').toBe(false);
  await pool.query('UPDATE users SET email = $2 WHERE id = $1', [payer.userId, `payer_${Date.now()}@relaysoftnorth.com`]);
  expect(await reportPayerTrouble(payer.userId, 'voice_failed', { code: 'tts_failed' })).toBe(true);
  expect(await reportPayerTrouble(payer.userId, 'voice_failed')).toBe(false);
  expect(await reportPayerTrouble(payer.userId, 'screen_view')).toBe(false);
  expect(sent).toHaveLength(1);
  expect(sent[0].text).toContain('tts_failed');
  useSender(null);
});
