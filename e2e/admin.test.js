const { test, expect } = require('@playwright/test');
const { BASE, adminHeaders } = require('./helpers');

test.describe('Admin API', () => {
  test('rejects unauthenticated requests', async ({ request }) => {
    const res = await request.get(`${BASE}/api/admin/stats`);
    expect(res.status()).toBe(401);
  });

  test('GET /api/admin/stats returns data', async ({ request }) => {
    const res = await request.get(`${BASE}/api/admin/stats`, {
      headers: adminHeaders(),
    });
    expect(res.ok()).toBeTruthy();
    const data = await res.json();
    expect(data.visitors).toBeDefined();
    expect(data.countries).toBeDefined();
  });

  test('GET /api/admin/settings returns settings', async ({ request }) => {
    const res = await request.get(`${BASE}/api/admin/settings`, {
      headers: adminHeaders(),
    });
    expect(res.ok()).toBeTruthy();
    const data = await res.json();
    expect(data.settings).toBeDefined();
    expect(data.settings.text_level_web).toBeDefined();
  });

  test('GET /api/admin/chat-insights returns aggregate data', async ({ request }) => {
    const res = await request.get(`${BASE}/api/admin/chat-insights?days=7`, {
      headers: adminHeaders(),
    });
    expect(res.ok()).toBeTruthy();
    const data = await res.json();
    expect(data.summary).toBeDefined();
    expect(Array.isArray(data.topics)).toBeTruthy();
    expect(Array.isArray(data.languages)).toBeTruthy();
    expect(data.summary.user_messages).toBeDefined();
  });

  test('PUT /api/admin/settings updates a setting', async ({ request }) => {
    const res = await request.put(`${BASE}/api/admin/settings`, {
      headers: adminHeaders(),
      data: { key: 'text_level_web', value: 3 },
    });
    expect(res.ok()).toBeTruthy();

    // Verify
    const getRes = await request.get(`${BASE}/api/admin/settings`, {
      headers: adminHeaders(),
    });
    const data = await getRes.json();
    expect(data.settings.text_level_web).toBe(3);
  });
});

test.describe('Admin dashboard UI', () => {
  test('shows auth gate', async ({ page }) => {
    await page.goto(`${BASE}/admin.html`);
    await expect(page.locator('#auth-gate')).toBeVisible();
    await expect(page.locator('#token-input')).toBeVisible();
  });
});

test.describe('Admin API: granted subscription', () => {
  const { createTestUser } = require('./helpers');

  test('a grant gives access for N months and a second one extends it', async ({ request }) => {
    const user = await createTestUser(request);
    const grant = (months, reason = 'support compensation') => request.post(
      `${BASE}/api/admin/users/${user.userId}/grant-subscription`,
      { headers: adminHeaders(), data: { months, reason, grantedBy: 'e2e' } }
    );

    const first = await grant(12);
    expect(first.ok(), await first.text()).toBeTruthy();
    const a = (await first.json()).subscription;
    expect(a.paymentProvider).toBe('gift');
    const months = (iso) => (new Date(iso) - Date.now()) / (30.44 * 86400000);
    expect(months(a.currentPeriodEnd)).toBeGreaterThan(11.5);
    expect(months(a.currentPeriodEnd)).toBeLessThan(12.5);

    const status = await (await request.get(`${BASE}/api/billing/status`, { headers: user.authHeaders })).json();
    expect(status).toMatchObject({ hasSubscription: true, paymentProvider: 'gift', status: 'active' });

    const b = (await (await grant(3)).json()).subscription;
    expect(b.id, 'the same row is extended, not a second gift').toBe(a.id);
    expect(months(b.currentPeriodEnd)).toBeGreaterThan(14.5);
  });

  test('a grant needs a reason, a sane length and a real user', async ({ request }) => {
    const user = await createTestUser(request);
    const post = (id, data) => request.post(`${BASE}/api/admin/users/${id}/grant-subscription`, { headers: adminHeaders(), data });
    expect((await post(user.userId, { months: 12 })).status()).toBe(400);
    expect((await post(user.userId, { months: 0, reason: 'x' })).status()).toBe(400);
    expect((await post(user.userId, { months: 120, reason: 'x' })).status()).toBe(400);
    expect((await post('00000000-0000-0000-0000-00000000dead', { months: 1, reason: 'x' })).status()).toBe(400);
    expect((await request.post(`${BASE}/api/admin/users/${user.userId}/grant-subscription`, { data: { months: 1, reason: 'x' } })).status()).toBe(401);
  });
});

test.describe('Admin API: user list', () => {
  const { Pool } = require('pg');
  const { createTestUser } = require('./helpers');
  const IPHONE_APP = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148';

  test('pages, search and the platform filter show the right people with their own numbers (#2323)', async ({ request }) => {
    const db = new Pool({ connectionString: process.env.TEST_DATABASE_URL || process.env.DATABASE_URL });
    const tag = `list2323${Date.now()}`;
    const ip = `ip-${tag}`;
    try {
      const ids = [];
      for (let i = 0; i < 5; i++) {
        const { userId } = await createTestUser(request);
        ids.push(userId);
        await db.query(
          `UPDATE users SET display_name = $2, ip_address = $3, user_agent = $4, utm_source = NULL,
                  created_at = NOW() - make_interval(mins => $5) WHERE id = $1`,
          [userId, `${tag} ${i}`, i === 0 ? ip : `${ip}-${i}`, i === 1 ? IPHONE_APP : 'Mozilla/5.0 Safari/605', i]
        );
      }
      await db.query(
        `INSERT INTO visitors (session_id, ip_address, utm_source, created_at)
         VALUES ($1, $3, 'second', NOW()), ($2, $3, 'first', NOW() - INTERVAL '1 day')`, [`${tag}a`, `${tag}b`, ip]
      );
      await db.query('UPDATE users SET referred_by = $2 WHERE id = $1', [ids[0], ids[4]]);
      await db.query(
        `INSERT INTO subscriptions (user_id, plan, status, payment_provider, created_at)
         VALUES ($1, 'yearly', 'expired', 'stripe', NOW() - INTERVAL '1 day'), ($1, 'monthly', 'active', 'stripe', NOW())`, [ids[0]]
      );
      const girls = await db.query(
        `INSERT INTO user_companions (user_id, name, personality) VALUES ($1, 'A', 'x'), ($1, 'B', 'x') RETURNING id`, [ids[0]]
      );
      const chat = await db.query(
        'INSERT INTO conversations (user_id, companion_id) VALUES ($1, $2) RETURNING id', [ids[0], girls.rows[0].id]
      );
      await db.query(
        `INSERT INTO messages (conversation_id, role, content) SELECT $1, 'user', 'hi' FROM generate_series(1, 3)`, [chat.rows[0].id]
      );

      const list = async (q) => {
        const res = await request.get(`${BASE}/api/admin/users?${q}`, { headers: adminHeaders() });
        expect(res.ok(), await res.text()).toBeTruthy();
        return res.json();
      };
      const pages = [];
      for (const page of [1, 2, 3]) pages.push(await list(`search=${tag}&limit=2&page=${page}`));
      expect(pages.map((p) => p.total)).toEqual([5, 5, 5]);
      expect(pages.map((p) => p.rows.map((r) => r.id))).toEqual([ids.slice(0, 2), ids.slice(2, 4), ids.slice(4)]);

      expect(pages[0].rows[0]).toMatchObject({
        utm_source: 'first', sub_plan: 'monthly', sub_status: 'active', companion_count: 2, message_count: 3,
      });
      expect(pages[0].rows[0].referrer_email).toBe(pages[2].rows[0].email);
      expect(pages[0].rows[1]).toMatchObject({ utm_source: null, sub_plan: null, companion_count: 0, message_count: 0 });

      expect((await list(`search=${tag}&platform=ios`)).rows.map((r) => r.id)).toEqual([ids[1]]);
      expect((await list(`search=${tag}&platform=web`)).rows.map((r) => r.id)).toEqual(ids.filter((_, i) => i !== 1));

      const all = await list('limit=50');
      const times = all.rows.map((r) => new Date(r.created_at).getTime());
      expect(times).toEqual([...times].sort((a, b) => b - a));
      expect(all.total).toBeGreaterThanOrEqual(5);
    } finally {
      await db.end();
    }
  });
});
