/**
 * Voice is the biggest paid cost: over the monthly cost limit nothing new is spoken (card #1406).
 */
const { test, expect } = require('@playwright/test');
const { getPool } = require('../server/src/db');
const { BASE, createTestUser } = require('./helpers');

test('over the monthly cost limit a reply is not voiced', async ({ request }) => {
  const user = await createTestUser(request);
  const pool = getPool();
  const { rows: [{ id: userId }] } = await pool.query('SELECT id FROM users WHERE email = $1', [user.email]);
  const { rows: [companion] } = await pool.query(
    `INSERT INTO user_companions (user_id, name, personality) VALUES ($1, 'Voice Test', 'warm') RETURNING id`, [userId]);
  const { rows: [conv] } = await pool.query(
    `INSERT INTO conversations (user_id, companion_id) VALUES ($1, $2) RETURNING id`, [userId, companion.id]);
  const { rows: [msg] } = await pool.query(
    `INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'assistant', 'Hello there') RETURNING id`, [conv.id]);
  await pool.query(
    `INSERT INTO api_consumption (user_id, provider, model, call_type, cost_usd) VALUES ($1, 'fal', 'x', 'tts', 50)`, [userId]);

  const res = await request.post(`${BASE}/api/chat/tts`, { headers: user.authHeaders, data: { messageId: msg.id } });
  expect(res.status()).toBe(403);
  expect((await res.json()).code).toBe('media_blocked');
});
