// Store payments are not lost: failed events stay open for the retry, payers always have a girl (#1465).
const { test, expect } = require('@playwright/test');
const { Pool } = require('pg');
const { BASE, createTestUser } = require('./helpers');
const { RECONCILE_SQL } = require('../server/src/billing-guard');

const RC_SECRET = process.env.REVENUECAT_SECRET_KEY || 'test-revenuecat-secret';
const DB_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';

const send = (request, event) => request.post(`${BASE}/api/webhooks/revenuecat`, {
  headers: { Authorization: `Bearer ${RC_SECRET}`, 'Content-Type': 'application/json' },
  data: { event },
});
const purchase = (userId, id) => ({
  id, type: 'INITIAL_PURCHASE', app_user_id: userId, product_id: 'lovetta_monthly', store: 'APP_STORE',
  environment: 'PRODUCTION', price: 19.99, expiration_at_ms: Date.now() + 30 * 86400000,
});

test.describe('Store payments are never lost (#1465)', () => {
  let pool;
  test.beforeAll(() => { pool = new Pool({ connectionString: DB_URL }); });
  test.afterAll(async () => { await pool.end(); });
  const appliedAt = async (id) => (await pool.query('SELECT applied_at FROM billing_events WHERE event_id = $1', [`rc:${id}`])).rows[0]?.applied_at;
  const subs = async (userId) => (await pool.query('SELECT status FROM subscriptions WHERE user_id = $1', [userId])).rows;

  test('an event that failed is applied by the retry, and only once', async ({ request }) => {
    const user = await createTestUser(request);
    const id = `guard_fail_${Date.now()}`;
    await pool.query(`CREATE OR REPLACE FUNCTION guard_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'database hiccup'; END $$`);
    await pool.query(`CREATE TRIGGER guard_fail BEFORE INSERT ON subscriptions FOR EACH ROW WHEN (NEW.user_id = '${user.userId}') EXECUTE FUNCTION guard_fail()`);
    try {
      expect((await send(request, purchase(user.userId, id))).status()).not.toBe(200);
      expect(await appliedAt(id)).toBeNull();
      expect(await subs(user.userId)).toHaveLength(0);
    } finally {
      await pool.query('DROP TRIGGER guard_fail ON subscriptions');
    }
    expect((await send(request, purchase(user.userId, id))).status()).toBe(200);
    expect(await appliedAt(id)).toBeTruthy();
    expect((await send(request, purchase(user.userId, id))).status()).toBe(200);
    expect(await subs(user.userId)).toHaveLength(1);
  });

  test('an event cut off by a restart (recorded, never applied) is applied by the retry', async ({ request }) => {
    const user = await createTestUser(request);
    const id = `guard_cut_${Date.now()}`;
    await pool.query(`INSERT INTO billing_events (event_id, event_type, user_id, event_at) VALUES ($1, 'revenuecat:INITIAL_PURCHASE', $2, NOW())`, [`rc:${id}`, user.userId]);
    expect((await pool.query(RECONCILE_SQL)).rows.map(r => r.user_id)).toContain(user.userId);
    expect((await send(request, purchase(user.userId, id))).status()).toBe(200);
    expect(await subs(user.userId)).toHaveLength(1);
  });

  test('an old event retried late does not undo a newer one', async ({ request }) => {
    const user = await createTestUser(request);
    const now = Date.now();
    await send(request, { ...purchase(user.userId, `guard_new_${now}`), event_timestamp_ms: now });
    const late = await send(request, { ...purchase(user.userId, `guard_old_${now}`), type: 'EXPIRATION', expiration_at_ms: now - 1000, event_timestamp_ms: now - 3600000 });
    expect(late.status()).toBe(200);
    expect((await subs(user.userId))[0].status).toBe('active');
  });

  test('a new payer without a girl gets one with her first line', async ({ request }) => {
    const user = await createTestUser(request);
    await pool.query('DELETE FROM user_companions WHERE user_id = $1', [user.userId]);
    expect((await send(request, purchase(user.userId, `guard_girl_${Date.now()}`))).status()).toBe(200);
    const { rows } = await pool.query(
      `SELECT uc.name, m.content FROM user_companions uc JOIN conversations c ON c.companion_id = uc.id
         JOIN messages m ON m.conversation_id = c.id WHERE uc.user_id = $1`, [user.userId]);
    // her opener, then her greeting for the payment — once, even when the store sends more events
    expect((await send(request, { ...purchase(user.userId, `guard_renew_${Date.now()}`), type: 'RENEWAL' })).status()).toBe(200);
    const after = await pool.query(
      `SELECT m.content FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.user_id = $1`, [user.userId]);
    expect(rows).toHaveLength(2);
    expect(after.rows).toHaveLength(2);
    expect(after.rows.filter(r => r.content.includes('glad you stayed'))).toHaveLength(1);
  });

  test('the hourly check picks a buyer without access and a renewal that never came', async ({ request }) => {
    const buyer = await createTestUser(request);
    const renewing = await createTestUser(request);
    await pool.query(`INSERT INTO user_events (user_id, event_type) VALUES ($1, 'purchase_succeeded')`, [buyer.userId]);
    await pool.query(`INSERT INTO subscriptions (user_id, plan, status, payment_provider, current_period_end)
                      VALUES ($1, 'monthly', 'active', 'revenuecat', NOW() - INTERVAL '5 hours')`, [renewing.userId]);
    const ids = (await pool.query(RECONCILE_SQL)).rows.map(r => r.user_id);
    expect(ids).toEqual(expect.arrayContaining([buyer.userId, renewing.userId]));
  });
});
