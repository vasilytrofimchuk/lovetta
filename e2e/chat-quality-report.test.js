const { test, expect } = require('@playwright/test');
const { Pool } = require('pg');
const { BASE, adminHeaders } = require('./helpers');

// Card #809: weekly chat-quality report in admin Chat Insights.
const TEST_DB_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';

test.describe('Chat quality report', () => {
  let pool;
  let userId;
  let conv;

  test.beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DB_URL });
    ({ rows: [{ id: userId }] } = await pool.query(
      `INSERT INTO users (email, password_hash, birth_month, birth_year, terms_accepted, privacy_accepted)
       VALUES ($1, 'hash', 1, 1990, true, true) RETURNING id`, [`conativer.quality${Date.now()}@gmail.com`]));
    const { rows: [{ id: girl }] } = await pool.query(
      `INSERT INTO user_companions (user_id, name, personality) VALUES ($1, 'Cleo', 'kind') RETURNING id`, [userId]);
    ({ rows: [{ id: conv }] } = await pool.query(
      `INSERT INTO conversations (user_id, companion_id, last_message_at) VALUES ($1, $2, NOW()) RETURNING id`, [userId, girl]));
    const ago = (min) => new Date(Date.now() - min * 60000);
    let t = 200;
    const msg = (role, content, action = null) => pool.query(
      `INSERT INTO messages (conversation_id, role, content, context_text, created_at) VALUES ($1, $2, $3, $4, $5)`,
      [conv, role, content, action, ago(t--)]);
    for (let i = 0; i < 10; i++) await msg('user', `hello ${i}`);
    await msg('assistant', 'Same words again', 'sets down my pen');
    await msg('assistant', 'Same words again', 'sets down my pen');                        // stuck + action repeat
    await msg('assistant', "*steps back, serious* No. Nothing involving kids or anyone under 18 — not ever.", 'steps back, serious');
    await msg('assistant', "Here's a photo of me just for you [I sent him a photo of myself]", 'curls up on the couch with a'); // fake photo + cut
    await pool.query(`INSERT INTO companion_memories (conversation_id, category, fact) VALUES ($1, 'life', 'User works as a nurse')`, [conv]);
    await pool.query(`INSERT INTO user_events (user_id, event_type, metadata) VALUES ($1, 'level_explicit_rewrite', '{}')`, [userId]);
  });

  test.afterAll(async () => {
    await pool.query('DELETE FROM user_events WHERE user_id = $1', [userId]);
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    await pool.end();
  });

  test('the function counts each problem', async () => {
    const { computeChatQualityReport } = require('../server/src/chat-quality');
    const r = await computeChatQualityReport(pool, { days: 7, conversationIds: [conv] });
    expect(r).toMatchObject({
      assistant_replies: 4, stuck_repeats: 1, refusals: 1, fake_photo_text: 1, explicit_rewrites: 1,
      action_repeats: 1, cut_actions: 1, active_chats: 1, facts_per_chat: 1, long_chats: 1, chats_without_name: 1,
    });
  });

  test('the admin API returns the report', async ({ request }) => {
    const res = await request.get(`${BASE}/api/admin/chat-quality?days=7`, { headers: adminHeaders() });
    expect(res.ok()).toBeTruthy();
    const d = await res.json();
    expect(d.days).toBe(7);
    expect(d.stuck_repeats).toBeGreaterThanOrEqual(1);
    expect(d.chats_without_name).toBeGreaterThanOrEqual(1);
    expect(d).toHaveProperty('facts_per_chat');
  });
});
