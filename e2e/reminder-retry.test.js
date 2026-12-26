process.env.NODE_ENV = 'test';

const { test, expect } = require('@playwright/test');
const { Pool } = require('pg');

const TEST_DB_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';

// #1420: a letter the mail service refused must not be marked as sent.
test.describe('Scheduled letters are marked only when accepted', () => {
  let pool;
  let userId;
  let address;
  let scheduler;
  let reply;
  const sent = [];
  const saved = {};
  const modules = ['../server/src/email', '../server/src/scheduler'].map((m) => require.resolve(m));

  const accepted = () => ({ ok: true, json: async () => ({ id: 'x' }) });
  const refused = () => ({ ok: false, text: async () => 'daily quota exceeded' });
  const offline = () => { throw new Error('network down'); };

  test.beforeAll(async () => {
    saved.fetch = global.fetch;
    saved.key = process.env.RESEND_API_KEY;
    saved.db = process.env.TEST_DATABASE_URL;
    process.env.RESEND_API_KEY = 'test-key';
    process.env.TEST_DATABASE_URL = TEST_DB_URL;
    modules.forEach((m) => delete require.cache[m]);
    scheduler = require(modules[1]);
    global.fetch = async (_url, opts) => {
      const mail = JSON.parse(opts.body);
      if (mail.to !== address) return accepted();
      sent.push(mail);
      return reply();
    };
    pool = new Pool({ connectionString: TEST_DB_URL });
    // Past the scheduler's own test-address filter (`conativer+%`); fetch is stubbed, nothing leaves.
    address = `conativer.retry${Date.now()}@gmail.com`;
    ({ rows: [{ id: userId }] } = await pool.query(
      `INSERT INTO users (email, password_hash, email_verified, birth_month, birth_year, terms_accepted, privacy_accepted, ai_consent_at, created_at)
       VALUES ($1, 'hash', true, 1, 1995, true, true, NOW(), NOW() - INTERVAL '5 hours') RETURNING id`,
      [address]
    ));
  });

  test.afterAll(async () => {
    global.fetch = saved.fetch;
    if (saved.key === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = saved.key;
    if (saved.db === undefined) delete process.env.TEST_DATABASE_URL; else process.env.TEST_DATABASE_URL = saved.db;
    modules.forEach((m) => delete require.cache[m]);
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    await pool.end();
  });

  async function marks() {
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM email_reminders WHERE user_id = $1 AND reminder_type = 'welcome_day0'`, [userId]
    );
    return rows[0].n;
  }

  test('refused and unreachable leave no mark, the next pass sends and marks once', async () => {
    reply = refused;
    await scheduler.runWelcomeEmailSeries();
    expect(await marks()).toBe(0);
    reply = offline;
    await scheduler.runWelcomeEmailSeries();
    expect(await marks()).toBe(0);
    reply = accepted;
    await scheduler.runWelcomeEmailSeries();
    expect(await marks()).toBe(1);
    await scheduler.runWelcomeEmailSeries();
    expect(sent).toHaveLength(3);
  });

  // #1801: "no such mailbox" is final — one try, no hourly repeats, the address stays on for sign-in codes.
  test('a mailbox that does not exist is tried once', async () => {
    await pool.query(`DELETE FROM email_reminders WHERE user_id = $1`, [userId]);
    sent.length = 0;
    reply = () => ({ ok: false, text: async () => JSON.stringify({ statusCode: 422, message: 'Not sent: this mailbox does not seem to exist', refused: ['no-mailbox'] }) });
    await scheduler.runWelcomeEmailSeries();
    expect(sent.length).toBe(1);
    expect(await marks()).toBe(1);
    await scheduler.runWelcomeEmailSeries();
    expect(sent.length).toBe(1);
    const { rows: [u] } = await pool.query('SELECT email_disabled FROM users WHERE id = $1', [userId]);
    expect(u.email_disabled || false).toBe(false);
  });
});
