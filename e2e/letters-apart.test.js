// A newcomer never gets two letters at once: the day-1 letter and the "no subscription" one are 12 hours apart (negotiate #1818).
process.env.NODE_ENV = 'test';
process.env.RESEND_API_KEY = 'test-key';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';

const { test, expect } = require('@playwright/test');
const { Pool } = require('pg');
const { runLetters } = require('../server/src/scheduler');

test('a day after signup the letters go out 12 hours apart, each once', async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const address = `conativer.apart${Date.now()}@gmail.com`;
  const { rows: [u] } = await pool.query(
    `INSERT INTO users (email, password_hash, email_verified, birth_month, birth_year, terms_accepted, privacy_accepted, ai_consent_at, created_at)
     VALUES ($1, 'hash', TRUE, 1, 1995, true, true, NOW(), NOW() - INTERVAL '24 hours 30 minutes') RETURNING id`, [address]);
  await pool.query(
    `INSERT INTO email_reminders (user_id, reminder_type, sent_at) VALUES ($1, 'welcome_day0', NOW() - INTERVAL '24 hours')`, [u.id]);
  const realFetch = global.fetch;
  global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ id: 'x' }), text: async () => '' });
  const types = async () => (await pool.query(
    `SELECT reminder_type FROM email_reminders WHERE user_id = $1 ORDER BY reminder_type`, [u.id])).rows.map((r) => r.reminder_type);
  try {
    await runLetters();
    await runLetters();
    expect(await types()).toEqual(['welcome_day0', 'welcome_day1']);
    await pool.query(`UPDATE email_reminders SET sent_at = sent_at - INTERVAL '13 hours' WHERE user_id = $1`, [u.id]);
    await pool.query(`UPDATE users SET created_at = created_at - INTERVAL '13 hours' WHERE id = $1`, [u.id]);
    await runLetters();
    expect(await types()).toEqual(['abandoned_payment', 'welcome_day0', 'welcome_day1']);
  } finally {
    global.fetch = realFetch;
    await pool.query('DELETE FROM users WHERE id = $1', [u.id]);
    await pool.end();
  }
});
