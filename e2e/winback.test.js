process.env.NODE_ENV = 'test';
process.env.OPENROUTER_API_KEY = '';

const { test, expect } = require('@playwright/test');
const { Pool } = require('pg');
const { runFreeUserReactivation, winbackMailPaused, isHiddenAppleAddress } = require('../server/src/proactive');
const { runDeferredVerification } = require('../server/src/verify-later');

const TEST_DB_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';

test.describe.configure({ mode: 'serial' });

test.describe('Win-back notes and deferred verification (#1342)', () => {
  let pool;
  const userIds = [];

  // A person who wrote `days` ago, with her answer as the last message.
  async function person({ days, wrote = true, verified = true, subscribed = false, disabled = false }) {
    const email = `conativer.winback${Date.now()}${Math.random().toString(36).slice(2, 8)}@gmail.com`;
    const at = `NOW() - INTERVAL '${days} days'`;
    const { rows: [u] } = await pool.query(
      `INSERT INTO users (email, password_hash, email_verified, email_disabled, email_disabled_reason, birth_month, birth_year,
                          terms_accepted, privacy_accepted, ai_consent_at, ai_named_consent_at, last_activity)
       VALUES ($1, 'hash', $2, $3, $4, 1, 1995, true, true, NOW(), NOW(), ${at}) RETURNING id`,
      [email, verified, disabled, disabled ? 'bounced' : null]);
    userIds.push(u.id);
    const { rows: [c] } = await pool.query(
      `INSERT INTO user_companions (user_id, name, personality, age) VALUES ($1, 'Lily', 'warm', 24) RETURNING id`, [u.id]);
    const { rows: [conv] } = await pool.query(
      `INSERT INTO conversations (user_id, companion_id, last_message_at) VALUES ($1, $2, ${at}) RETURNING id`, [u.id, c.id]);
    if (wrote) {
      await pool.query(`INSERT INTO messages (conversation_id, role, content, created_at) VALUES ($1, 'user', 'hi', ${at})`, [conv.id]);
    }
    await pool.query(`INSERT INTO messages (conversation_id, role, content, created_at) VALUES ($1, 'assistant', 'hello', ${at} + INTERVAL '1 second')`, [conv.id]);
    if (subscribed) {
      await pool.query(`INSERT INTO subscriptions (user_id, plan, status, current_period_end) VALUES ($1, 'monthly', 'active', NOW() + INTERVAL '20 days')`, [u.id]);
    }
    return { id: u.id, conv: conv.id, email };
  }

  const notes = async (p) => (await pool.query('SELECT COUNT(*)::int AS n FROM reactivation_messages WHERE user_id = $1', [p.id])).rows[0].n;
  // Pretend the earlier notes were sent long enough ago for the 3-day gap.
  const ageNotes = (p, days) => pool.query(`UPDATE reactivation_messages SET created_at = NOW() - INTERVAL '${days} days' WHERE user_id = $1`, [p.id]);
  const silentFor = async (p, days) => {
    await pool.query(`UPDATE messages SET created_at = NOW() - INTERVAL '${days} days' WHERE conversation_id = $1 AND role = 'user'`, [p.conv]);
    await pool.query(`UPDATE users SET last_activity = NOW() - INTERVAL '${days} days' WHERE id = $1`, [p.id]);
  };

  test.beforeAll(() => { pool = new Pool({ connectionString: TEST_DB_URL }); });
  test.afterAll(async () => {
    for (const id of userIds) await pool.query('DELETE FROM users WHERE id = $1', [id]);
    await pool.end();
  });

  test('she writes after 3 days to anyone who ever wrote, not sooner; payers get the morning note instead', async () => {
    const free = await person({ days: 4 });
    const paying = await person({ days: 4, subscribed: true });
    const recent = await person({ days: 1 });
    const silent = await person({ days: 4, wrote: false });
    const gone = await person({ days: 40 });
    await runFreeUserReactivation(pool);
    expect(await notes(free)).toBe(1);
    expect(await notes(paying)).toBe(0); // engagement.js writes to payers (#1477)
    expect(await notes(recent)).toBe(0);
    expect(await notes(silent)).toBe(0);
    expect(await notes(gone)).toBe(0);
  });

  test('three notes at most: days 3, 7 and 14', async () => {
    const p = await person({ days: 4 });
    for (const [days, expected] of [[4, 1], [6, 1], [8, 2], [12, 2], [15, 3], [20, 3]]) {
      await silentFor(p, days);
      await ageNotes(p, 4);
      // notes must stay newer than the last user message
      await runFreeUserReactivation(pool);
      expect(await notes(p), `after ${days} days`).toBe(expected);
    }
  });

  test('letters stop when recipients start bouncing', async () => {
    await pool.query('DELETE FROM reactivation_messages WHERE user_id = ANY($1)', [userIds]);
    expect(await winbackMailPaused(pool)).toBe(false);
    for (let i = 0; i < 3; i++) await person({ days: 4 });
    await runFreeUserReactivation(pool);
    await pool.query(`UPDATE users SET email_disabled = TRUE, email_disabled_reason = 'bounced' WHERE id = ANY($1)`, [userIds.slice(-3)]);
    expect(await winbackMailPaused(pool)).toBe(true);
  });

  test('no win-back letter to a hidden Apple address', () => {
    expect(isHiddenAppleAddress('abc123@privaterelay.appleid.com')).toBe(true);
    expect(isHiddenAppleAddress('dan@icloud.com')).toBe(false);
  });

  test('the confirmation mail waits for the first message, and goes once', async () => {
    const wrote = await person({ days: 0, verified: false });
    const idle = await person({ days: 0, wrote: false, verified: false });
    const dead = await person({ days: 0, verified: false, disabled: true });
    const sent = [];
    const send = async (email) => sent.push(email);
    await runDeferredVerification({ send, pool });
    await runDeferredVerification({ send, pool });
    expect(sent.filter((e) => e === wrote.email)).toHaveLength(1);
    expect(sent).not.toContain(idle.email);
    expect(sent).not.toContain(dead.email);
  });
});
