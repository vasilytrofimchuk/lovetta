process.env.NODE_ENV = 'test';
const { test, expect } = require('@playwright/test');
const { Pool } = require('pg');

const DB = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';

// #1809: the apology goes once, only to those it may go to; the free month moves the payment once.
test.describe('Apology letters and the promised free month', () => {
  let pool; let mail; let gifts;
  const tag = `ap${Date.now()}`;

  async function person(name, over = {}) {
    const u = { email: `${tag}.${name}@gmail.com`, verified: true, seen: '5 days', off: false, dead: false, ua: 'iPhone', was: false, ...over };
    const { rows: [r] } = await pool.query(
      `INSERT INTO users (email, password_hash, email_verified, birth_month, birth_year, last_activity, marketing_unsubscribed, email_disabled, user_agent)
       VALUES ($1, 'h', $2, 1, 1990, NOW() - $3::interval, $4, $5, $6) RETURNING id`, [u.email, u.verified, u.seen, u.off, u.dead, u.ua]);
    await pool.query('INSERT INTO bak_explicit_content_1802 (user_id, explicit_content, updated_at) VALUES ($1, $2, NOW())', [r.id, u.was]);
    return r.id;
  }

  test.beforeAll(() => {
    process.env.TEST_DATABASE_URL = DB;
    process.env.LIST_UNSUBSCRIBE_HEADER = '1';
    pool = new Pool({ connectionString: DB });
    mail = require('../server/src/apology-mail');
    gifts = require('../server/src/renewal-gifts');
  });
  test.afterAll(async () => {
    delete process.env.LIST_UNSUBSCRIBE_HEADER;
    await pool.query('DELETE FROM bak_explicit_content_1802 WHERE user_id IN (SELECT id FROM users WHERE email LIKE $1)', [`${tag}%`]);
    await pool.query('DELETE FROM users WHERE email LIKE $1', [`${tag}%`]);
    await pool.end();
  });

  test('first wave: only confirmed, recent, reachable people; once; a refusal stops the run', async () => {
    const good = await person('good');
    const good2 = await person('good2', { seen: '6 days' });
    const buyer = await person('buyer');
    await person('hidden', { email: `${tag}h@privaterelay.appleid.com` });
    await person('old', { seen: '100 days' });
    await person('unconfirmed', { verified: false });
    await person('optout', { off: true });
    await person('dead', { dead: true });
    await person('android', { ua: 'Mozilla Capacitor lovetta-android' });
    await person('wason', { was: true });

    const to = [];
    const refuse = await mail.sendFirstWave({ exclude: [buyer], pauseMs: 0, send: async () => ({ failed: true }) });
    expect(refuse.failed).toBe(1);
    expect(refuse.sent).toBe(0);
    const run = await mail.sendFirstWave({ exclude: [buyer], pauseMs: 0, send: async (m) => { to.push(m); return { id: 'x' }; } });
    expect(to.map((m) => m.to).filter((e) => e.startsWith(tag))).toEqual([`${tag}.good@gmail.com`, `${tag}.good2@gmail.com`]);
    expect(run.failed).toBe(0);
    expect(to[0].text).toContain('/api/unsubscribe?uid=');
    expect(to[0].headers['List-Unsubscribe']).toContain('/api/unsubscribe?uid=');
    const again = await mail.sendFirstWave({ exclude: [buyer], pauseMs: 0, send: async () => { throw new Error('sent twice'); } });
    expect(again.people).toBe(0);
    const { rows } = await pool.query('SELECT status FROM apology_letters WHERE user_id = ANY($1)', [[good, good2]]);
    expect(rows.map((r) => r.status)).toEqual(['sent', 'sent']);
  });

  test('free month: waits for auto-renew, moves the payment once, an unclear answer is not repeated', async () => {
    const jws = (o) => `h.${Buffer.from(JSON.stringify(o)).toString('base64url')}.s`;
    const give = async (name) => {
      const id = await person(name);
      await pool.query(`INSERT INTO subscriptions (user_id, plan, status, payment_provider, store, current_period_end)
        VALUES ($1, 'monthly', 'canceling', 'revenuecat', 'app_store', NOW() + INTERVAL '30 days')`, [id]);
      await pool.query(`INSERT INTO renewal_gifts (user_id, days, valid_until) VALUES ($1, 30, NOW() + INTERVAL '30 days')`, [id]);
      return id;
    };
    const turnOn = (id) => pool.query(`UPDATE subscriptions SET status = 'active' WHERE user_id = $1`, [id]);
    const state = async (id) => (await pool.query('SELECT status FROM renewal_gifts WHERE user_id = $1', [id])).rows[0].status;
    const moved = Date.now() + 60 * 86400000;
    let puts = []; let autoRenew = 0; let answer = { status: 200, data: { success: true, effectiveDate: moved } };
    const opts = {
      originalIdFor: async () => '700',
      alert: async (t) => alerts.push(t),
      call: async (method, path, body) => {
        if (method === 'PUT') { puts.push(body); if (!answer) throw new Error('timeout'); return answer; }
        return { status: 200, data: { data: [{ lastTransactions: [{ originalTransactionId: '700', status: 1, signedRenewalInfo: jws({ autoRenewStatus: autoRenew }) }] }] } };
      },
    };
    const alerts = [];

    const a = await give('gift');
    await gifts.applyRenewalGifts(opts);
    expect(puts).toHaveLength(0); // still switched off
    await turnOn(a);
    await gifts.applyRenewalGifts(opts);
    expect(puts).toHaveLength(0); // Apple says it is off
    autoRenew = 1;
    await gifts.applyRenewalGifts(opts);
    await gifts.applyRenewalGifts(opts);
    expect(puts).toHaveLength(1);
    expect(puts[0].extendByDays).toBe(30);
    expect(await state(a)).toBe('applied');
    const { rows: [s] } = await pool.query('SELECT current_period_end FROM subscriptions WHERE user_id = $1', [a]);
    expect(Math.abs(new Date(s.current_period_end) - moved)).toBeLessThan(1000);

    puts = []; answer = null;
    const b = await give('gift2');
    await turnOn(b);
    await gifts.applyRenewalGifts(opts);
    await gifts.applyRenewalGifts(opts);
    expect(puts).toHaveLength(1);
    expect(await state(b)).toBe('failed');
    expect(alerts).toHaveLength(1);
  });
});
