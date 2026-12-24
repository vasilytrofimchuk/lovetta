// Money tracking, paywall preview and payer retention notes (#809).
const { test, expect } = require('@playwright/test');
const { Pool } = require('pg');
const { BASE, adminHeaders, createTestUser } = require('./helpers');

const RC_SECRET = process.env.REVENUECAT_SECRET_KEY || 'test-revenuecat-secret';
const DB_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';

function rcEvent(request, event) {
  return request.post(`${BASE}/api/webhooks/revenuecat`, {
    headers: { Authorization: `Bearer ${RC_SECRET}`, 'Content-Type': 'application/json' },
    data: { event },
  });
}

async function addCompanion(pool, userId, name = 'Mira') {
  const { rows } = await pool.query(
    `INSERT INTO user_companions (user_id, name, personality, avatar_url)
     VALUES ($1, $2, 'warm and playful', 'https://example.invalid/a.jpg') RETURNING id`,
    [userId, name]
  );
  return rows[0].id;
}

test.describe('Money tracking (#809)', () => {
  let pool;
  test.beforeAll(() => { pool = new Pool({ connectionString: DB_URL }); });
  test.afterAll(async () => { await pool.end(); });

  test('store webhook records who, store, product, price and environment', async ({ request }) => {
    const user = await createTestUser(request);
    const id = `rc_money_${Date.now()}`;
    const res = await rcEvent(request, {
      id, type: 'INITIAL_PURCHASE', app_user_id: user.userId, subscriber_id: `sub_${id}`,
      product_id: 'lovetta_yearly:yearly', store: 'PLAY_STORE', environment: 'PRODUCTION',
      period_type: 'NORMAL', price: 79.5, currency: 'GBP', price_in_purchased_currency: 64.99,
      takehome_percentage: 0.85, country_code: 'GB',
      purchased_at_ms: Date.now(), expiration_at_ms: Date.now() + 365 * 86400000,
    });
    expect(res.ok()).toBeTruthy();
    const { rows: [ev] } = await pool.query('SELECT * FROM billing_events WHERE event_id = $1', [`rc:${id}`]);
    expect(ev.user_id).toBe(user.userId);
    expect(ev.store).toBe('play_store');
    expect(ev.product_id).toBe('lovetta_yearly');
    expect(ev.plan).toBe('yearly');
    expect(ev.environment).toBe('production');
    expect(Number(ev.price_usd)).toBeCloseTo(79.5);
    expect(ev.currency).toBe('GBP');
    expect(Number(ev.price_local)).toBeCloseTo(64.99);
    expect(ev.country).toBe('GB');
    const { rows: [sub] } = await pool.query(
      `SELECT store, product_id, purchased_at FROM subscriptions WHERE user_id = $1`, [user.userId]);
    expect(sub.store).toBe('play_store');
    expect(sub.product_id).toBe('lovetta_yearly');
    expect(sub.purchased_at).toBeTruthy();
  });

  test('auto-renew off queues her note; switching it back on drops it', async ({ request }) => {
    const user = await createTestUser(request);
    const base = `rc_cancel_${Date.now()}`;
    const exp = Date.now() + 30 * 86400000;
    await rcEvent(request, { id: `${base}_a`, type: 'INITIAL_PURCHASE', app_user_id: user.userId, product_id: 'lovetta_monthly', store: 'APP_STORE', price: 19.99, expiration_at_ms: exp });
    const cancel = await rcEvent(request, { id: `${base}_b`, type: 'CANCELLATION', cancel_reason: 'UNSUBSCRIBE', app_user_id: user.userId, product_id: 'lovetta_monthly', store: 'APP_STORE', expiration_at_ms: exp });
    expect(cancel.ok()).toBeTruthy();

    const { rows: touches } = await pool.query(`SELECT * FROM retention_touches WHERE user_id = $1 AND kind <> 'paid_welcome'`, [user.userId]);
    expect(touches).toHaveLength(1);
    expect(touches[0].kind).toBe('cancel_save');
    expect(touches[0].status).toBe('pending');
    const { rows: [sub] } = await pool.query(`SELECT status, cancelled_at FROM subscriptions WHERE user_id = $1`, [user.userId]);
    expect(sub.status).toBe('canceling');
    expect(sub.cancelled_at).toBeTruthy();
    const { rows: [ev] } = await pool.query(
      `SELECT metadata FROM user_events WHERE user_id = $1 AND event_type = 'subscription_cancelled'`, [user.userId]);
    expect(ev.metadata.same_day).toBe(true);
    expect(ev.metadata.reason).toBe('UNSUBSCRIBE');

    // Switching auto-renew back on drops the pending note.
    await rcEvent(request, { id: `${base}_c`, type: 'UNCANCELLATION', app_user_id: user.userId, product_id: 'lovetta_monthly', store: 'APP_STORE', expiration_at_ms: exp });
    const { rows: [after] } = await pool.query(`SELECT status, skip_reason FROM retention_touches WHERE user_id = $1 AND kind <> 'paid_welcome'`, [user.userId]);
    expect(after.status).toBe('skipped');
    expect(after.skip_reason).toBe('uncancelled');
  });

  test('cancel note and day-2 note land in her chat once', async ({ request }) => {
    process.env.NODE_ENV = 'test';
    process.env.TEST_DATABASE_URL = DB_URL;
    const { runRetentionTouches } = require('../server/src/retention');

    // Cancel note
    const a = await createTestUser(request);
    await addCompanion(pool, a.userId, 'Mira');
    const exp = Date.now() + 30 * 86400000;
    const base = `rc_touch_${Date.now()}`;
    await rcEvent(request, { id: `${base}_1`, type: 'INITIAL_PURCHASE', app_user_id: a.userId, product_id: 'lovetta_monthly', store: 'APP_STORE', expiration_at_ms: exp });
    await rcEvent(request, { id: `${base}_2`, type: 'CANCELLATION', cancel_reason: 'UNSUBSCRIBE', app_user_id: a.userId, product_id: 'lovetta_monthly', store: 'APP_STORE', expiration_at_ms: exp });
    await pool.query(`UPDATE retention_touches SET due_at = NOW() - INTERVAL '1 minute' WHERE user_id = $1`, [a.userId]);
    await runRetentionTouches({ ignoreDaytime: true, userId: a.userId });
    await runRetentionTouches({ ignoreDaytime: true, userId: a.userId });
    const { rows: msgsA } = await pool.query(
      `SELECT m.content, m.proactive_slot FROM messages m JOIN conversations c ON c.id = m.conversation_id
        WHERE c.user_id = $1 AND m.proactive_slot LIKE 'retention_%'`, [a.userId]);
    expect(msgsA).toHaveLength(1);
    expect(msgsA[0].proactive_slot).toBe('retention_cancel_save');
    expect(msgsA[0].content).not.toMatch(/subscri|discount|\$/i);

    // Day-2 note: bought 48 h ago, never wrote.
    const b = await createTestUser(request);
    await addCompanion(pool, b.userId, 'Nora');
    await rcEvent(request, { id: `${base}_3`, type: 'INITIAL_PURCHASE', app_user_id: b.userId, product_id: 'lovetta_monthly', store: 'PLAY_STORE', purchased_at_ms: Date.now() - 48 * 3600000, expiration_at_ms: exp });
    await runRetentionTouches({ ignoreDaytime: true, userId: b.userId });
    await runRetentionTouches({ ignoreDaytime: true, userId: b.userId });
    const { rows: msgsB } = await pool.query(
      `SELECT m.proactive_slot FROM messages m JOIN conversations c ON c.id = m.conversation_id
        WHERE c.user_id = $1 AND m.proactive_slot LIKE 'retention_%'`, [b.userId]);
    expect(msgsB.map(r => r.proactive_slot)).toEqual(['retention_day2_checkin']);
    const { rows: [t] } = await pool.query(`SELECT status FROM retention_touches WHERE user_id = $1 AND kind = 'day2_checkin'`, [b.userId]);
    expect(t.status).toBe('sent');
  });

  test('after the period ends one plain note goes; not when he subscribed again (#1478)', async ({ request }) => {
    const { runRetentionTouches } = require('../server/src/retention');
    const user = await createTestUser(request);
    await addCompanion(pool, user.userId, 'Vera');
    const base = `rc_expired_${Date.now()}`;
    const ev = (suffix, type, extra) => rcEvent(request, { id: `${base}_${suffix}`, type, app_user_id: user.userId, product_id: 'lovetta_monthly', store: 'APP_STORE', environment: 'PRODUCTION', ...extra });
    await ev('a', 'INITIAL_PURCHASE', { price: 19.99, expiration_at_ms: Date.now() + 1000 });
    await ev('b', 'EXPIRATION', { expiration_reason: 'UNSUBSCRIBE', expiration_at_ms: Date.now() - 1000 });
    const { rows: [touch] } = await pool.query(`SELECT kind, status, due_at FROM retention_touches WHERE user_id = $1 AND kind = 'expired'`, [user.userId]);
    expect(touch.kind).toBe('expired');
    expect(touch.status).toBe('pending');
    expect(new Date(touch.due_at).getTime()).toBeGreaterThan(Date.now() + 23 * 3600000);
    await pool.query(`UPDATE retention_touches SET due_at = NOW() - INTERVAL '1 minute' WHERE user_id = $1 AND kind = 'expired'`, [user.userId]);
    await runRetentionTouches({ ignoreDaytime: true, userId: user.userId });
    const { rows: [sent] } = await pool.query(
      `SELECT m.content FROM messages m JOIN conversations c ON c.id = m.conversation_id
        WHERE c.user_id = $1 AND m.proactive_slot = 'retention_expired'`, [user.userId]);
    expect(sent.content).not.toMatch(/subscri|discount|\$/i);
  });

  test('paywall preview is about her: own girl first, else the welcome girl', async ({ request }) => {
    const user = await createTestUser(request);
    const none = await (await request.get(`${BASE}/api/billing/paywall-preview`, { headers: user.authHeaders })).json();
    if (none.girl) {
      expect(none.girl.isOwn).toBe(false);
      expect(none.girl.line).toContain('waiting for you');
    }
    const cid = await addCompanion(pool, user.userId, 'Mira');
    const own = await (await request.get(`${BASE}/api/billing/paywall-preview?companionId=${cid}`, { headers: user.authHeaders })).json();
    expect(own.girl.name).toBe('Mira');
    expect(own.girl.isOwn).toBe(true);
    expect(own.girl.id).toBe(cid);
    expect(own.girl.line).toMatch(/waiting for you/);
  });

  test('paywall funnel events are accepted with server-side platform; others refused', async ({ request }) => {
    const user = await createTestUser(request);
    for (const type of ['paywall_shown', 'paywall_cta_tap', 'purchase_started', 'purchase_failed']) {
      const r = await request.post(`${BASE}/api/user/events`, {
        headers: { ...user.authHeaders, 'X-Lovetta-Platform': 'android-native' },
        data: { type, metadata: { surface: 'hard_gate', plan: 'yearly', platform: 'spoofed' } },
      });
      expect(r.ok()).toBeTruthy();
    }
    const bad = await request.post(`${BASE}/api/user/events`, { headers: user.authHeaders, data: { type: 'signup' } });
    expect(bad.status()).toBe(400);
    const { rows } = await pool.query(
      `SELECT event_type, metadata FROM user_events WHERE user_id = $1 AND event_type LIKE ANY(ARRAY['paywall_%','purchase_%'])`, [user.userId]);
    expect(rows).toHaveLength(4);
    expect(rows.every(r => r.metadata.platform === 'android')).toBe(true);
  });

  test('admin money endpoint answers', async ({ request }) => {
    const res = await request.get(`${BASE}/api/admin/money?days=7`, { headers: adminHeaders() });
    expect(res.ok()).toBeTruthy();
    const d = await res.json();
    expect(d.funnel).toHaveProperty('paywall_shown');
    expect(Array.isArray(d.byPlatform)).toBe(true);
    expect(Array.isArray(d.revenue)).toBe(true);
    expect(Array.isArray(d.touches)).toBe(true);
  });

  test('retention: day 2/7, auto-renew on day 7, reasons; sandbox is not counted (#1478)', async ({ request }) => {
    const buyer = await createTestUser(request);
    const real = `conativer_ret_${Date.now()}@relaysoftnorth.com`;
    await pool.query('UPDATE users SET email = $2 WHERE id = $1', [buyer.userId, real]);
    const read = async () => (await (await request.get(`${BASE}/api/admin/money?days=30`, { headers: adminHeaders() })).json()).retention;
    const before = (await read()).buyers;

    const boughtAt = new Date(Date.now() - 10 * 86400000);
    await pool.query(
      `INSERT INTO billing_events (event_id, event_type, user_id, plan, environment, event_at, processed_at)
       VALUES ($1, 'revenuecat:INITIAL_PURCHASE', $2, 'monthly', 'production', $3, $3),
              ($4, 'revenuecat:CANCELLATION', $2, 'monthly', 'production', $3, $5)`,
      [`rc:ret_${Date.now()}_a`, buyer.userId, boughtAt, `rc:ret_${Date.now()}_b`, new Date(boughtAt.getTime() + 3600000)]);
    const girl = await addCompanion(pool, buyer.userId);
    const { rows: [conv] } = await pool.query(
      'INSERT INTO conversations (user_id, companion_id) VALUES ($1, $2) RETURNING id', [buyer.userId, girl]);
    await pool.query(`INSERT INTO messages (conversation_id, role, content, created_at) VALUES ($1, 'user', 'hi', $2)`,
      [conv.id, new Date(boughtAt.getTime() + 30 * 3600000)]);

    // The app screen: facts about her, then the events.
    const auth = { Authorization: `Bearer ${buyer.accessToken}` };
    const summary = await (await request.get(`${BASE}/api/billing/leaving-summary`, { headers: auth })).json();
    expect(summary.girl).toMatchObject({ name: 'Mira', messages: 1 });
    for (const [type, metadata] of [['cancel_screen_shown', {}], ['cancel_reason', { reason: 'photos' }], ['cancel_screen_continued', {}]]) {
      expect((await request.post(`${BASE}/api/user/events`, { headers: auth, data: { type, metadata } })).ok()).toBeTruthy();
    }

    // A sandbox purchase of another account changes nothing.
    const tester = await createTestUser(request);
    await pool.query('UPDATE users SET email = $2 WHERE id = $1', [tester.userId, `sandbox_${Date.now()}@relaysoftnorth.com`]);
    await pool.query(
      `INSERT INTO billing_events (event_id, event_type, user_id, plan, environment, event_at, processed_at)
       VALUES ($1, 'revenuecat:INITIAL_PURCHASE', $2, 'monthly', 'sandbox', $3, $3)`,
      [`rc:ret_${Date.now()}_s`, tester.userId, boughtAt]);

    const after = await read();
    expect(after.buyers.buyers - before.buyers).toBe(1);
    expect(after.buyers.d2_back - before.d2_back).toBe(1);
    expect(after.buyers.d7_back - before.d7_back).toBe(0);
    expect(after.buyers.d7_base - before.d7_base).toBe(1);
    expect(after.buyers.d7_renew_on - before.d7_renew_on).toBe(0);
    expect(after.reasons.find((r) => r.reason === 'photos')?.users).toBeGreaterThanOrEqual(1);
    expect(after.screen.continued).toBeGreaterThanOrEqual(1);
    expect(after.weeks.length).toBeGreaterThan(0);
  });

  test('no AI without the named consent; «Not now» and turning it off are honoured (#1482)', async ({ request }) => {
    const user = await createTestUser(request);
    const headers = { Authorization: `Bearer ${user.accessToken}` };
    const girl = await addCompanion(pool, user.userId);
    const consent = (granted) => request.put(`${BASE}/api/user/ai-consent`, { headers, data: { granted } });
    const allowed = async () => (await pool.query(
      `SELECT ${require('../server/src/ai-consent').consentSql()} AS ok FROM users u WHERE u.id = $1`, [user.userId])).rows[0].ok;

    expect((await consent(false)).ok()).toBeTruthy();
    for (const path of [`chat/${girl}/message`, `chat/${girl}/next`, `chat/${girl}/request-media`, `chat/${girl}/daily-photo`, 'chat/tts', 'companions/imagine-personality', 'companions']) {
      const url = path === 'chat/tts' ? `${BASE}/api/chat/tts` : `${BASE}/api/${path}`;
      const res = await request.post(url, { headers, data: { content: 'hi' } });
      expect(res.status(), path).toBe(403);
      expect((await res.json()).code, path).toBe('ai_consent_required');
    }
    expect(await allowed()).toBeFalsy();
    await consent(true);
    expect(await allowed()).toBeTruthy();
    expect((await (await request.get(`${BASE}/api/user/ai-consent`, { headers })).json()).granted).toBe(true);
  });

  test('consent given at sign-up before the named screen still counts (#1495)', async ({ request }) => {
    const user = await createTestUser(request, 'consent_old');
    const headers = { Authorization: `Bearer ${user.accessToken}` };
    const granted = async () => (await (await request.get(`${BASE}/api/user/ai-consent`, { headers })).json()).granted;
    const set = (at) => pool.query('UPDATE users SET ai_named_consent_at = NULL, ai_consent_declined_at = NULL, ai_consent_at = $2 WHERE id = $1', [user.userId, at]);

    await set('2026-12-01T00:00:00Z');
    expect(await granted()).toBe(true);
    await set('2027-01-01T00:00:00Z');
    expect(await granted()).toBe(false);
    await set('2026-12-01T00:00:00Z');
    await request.put(`${BASE}/api/user/ai-consent`, { headers, data: { granted: false } });
    expect(await granted()).toBe(false);
  });

  test('deleting the account erases his chats and what she remembers (#1502)', async ({ request }) => {
    const user = await createTestUser(request, 'erase');
    const { rows: [c] } = await pool.query(`INSERT INTO user_companions (user_id, name, personality, age) VALUES ($1, 'Lily', 'warm', 24) RETURNING id`, [user.userId]);
    const { rows: [conv] } = await pool.query('INSERT INTO conversations (user_id, companion_id) VALUES ($1, $2) RETURNING id', [user.userId, c.id]);
    await pool.query(`INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'user', 'private words')`, [conv.id]);

    const res = await request.delete(`${BASE}/api/auth/account`, { headers: { Authorization: `Bearer ${user.accessToken}` } });
    expect(res.ok()).toBeTruthy();
    const count = async (sql, id) => (await pool.query(sql, [id])).rows[0].n;
    expect(await count('SELECT count(*)::int n FROM messages WHERE conversation_id = $1', conv.id)).toBe(0);
    expect(await count(`SELECT count(*)::int n FROM user_companions WHERE user_id = $1 AND personality <> ''`, user.userId)).toBe(0);
  });

  test('leftovers of old deletions are erased their photos stay for others (#1511, #1515)', async ({ request }) => {
    const { eraseLeftovers } = require('../server/src/erase');
    const user = await createTestUser(request, 'leftover');
    const other = await createTestUser(request, 'neighbour');
    const girl = async (u) => (await pool.query(`INSERT INTO user_companions (user_id, name, personality, age) VALUES ($1, 'Lily', 'warm', 24) RETURNING id`, [u.userId])).rows[0].id;
    const mine = await girl(user);
    const theirs = await girl(other);
    const own = `images/${mine}/a.jpg`, shared = 'images/misc/shared.jpg', template = 'videos/templates/8/t.mp4';
    for (const [u, c, urls] of [[user, mine, [own, shared, template]], [other, theirs, [shared]]]) {
      const { rows: [conv] } = await pool.query('INSERT INTO conversations (user_id, companion_id) VALUES ($1, $2) RETURNING id', [u.userId, c]);
      for (const key of urls) await pool.query(`INSERT INTO messages (conversation_id, role, content, media_url) VALUES ($1, 'assistant', 'x', $2)`, [conv.id, `https://cdn.test/${key}`]);
    }
    const { rows: [still] } = await pool.query(`INSERT INTO companion_media (companion_id, media_url, media_type, prompt) VALUES ($1, 'https://cdn.test/images/misc/s.jpg', 'image', 'x') RETURNING id`, [mine]);
    await pool.query(`INSERT INTO companion_media (companion_id, media_url, media_type, prompt, source_image_id) VALUES ($1, 'https://cdn.test/videos/misc/v.mp4', 'video', 'x', $2)`, [mine, still.id]);
    await pool.query('UPDATE users SET deleted_at = NOW() WHERE id = $1', [user.userId]);
    const deleted = [];
    const storage = { keyOf: (u) => u && u.replace('https://cdn.test/', ''), listKeys: async () => [], deleteKeys: async (k) => deleted.push(...k) };

    expect(await eraseLeftovers(pool, storage)).toBeGreaterThanOrEqual(1);
    expect(deleted).toEqual([]);
    expect((await pool.query('SELECT count(*)::int n FROM companion_media WHERE companion_id = $1', [mine])).rows[0].n).toBe(2);
    const n = async (id) => (await pool.query('SELECT count(*)::int n FROM conversations WHERE user_id = $1', [id])).rows[0].n;
    expect(await n(user.userId)).toBe(0);
    expect(await n(other.userId)).toBe(1);
  });
});

