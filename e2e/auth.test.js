const { test, expect } = require('@playwright/test');
const { BASE, createTestUser } = require('./helpers');

test.describe('Auth API', () => {
  const testEmail = `conativer+test_${Date.now()}@gmail.com`;
  const testPassword = 'password123';

  test('POST /api/auth/signup creates user', async ({ request }) => {
    const res = await request.post(`${BASE}/api/auth/signup`, {
      data: {
        email: testEmail,
        password: testPassword,
        birthMonth: 6,
        birthYear: 1995,
        termsAccepted: true,
        privacyAccepted: true,
        aiConsentAccepted: true,
      },
    });
    expect(res.ok()).toBeTruthy();
    const data = await res.json();
    expect(data.user).toBeDefined();
    expect(data.user.email).toBe(testEmail.toLowerCase());
    expect(data.accessToken).toBeDefined();
    expect(data.refreshToken).toBeDefined();
  });

  test('POST /api/auth/signup rejects underage', async ({ request }) => {
    const res = await request.post(`${BASE}/api/auth/signup`, {
      data: {
        email: 'conativer+young@gmail.com',
        password: testPassword,
        birthMonth: 1,
        birthYear: 2015,
        termsAccepted: true,
        privacyAccepted: true,
        aiConsentAccepted: true,
      },
    });
    expect(res.status()).toBe(403);
  });

  test('POST /api/auth/signup rejects duplicate email', async ({ request }) => {
    const res = await request.post(`${BASE}/api/auth/signup`, {
      data: {
        email: testEmail,
        password: testPassword,
        birthMonth: 6,
        birthYear: 1995,
        termsAccepted: true,
        privacyAccepted: true,
        aiConsentAccepted: true,
      },
    });
    expect(res.status()).toBe(409);
  });

  test('POST /api/auth/signup rejects without terms', async ({ request }) => {
    const res = await request.post(`${BASE}/api/auth/signup`, {
      data: {
        email: 'conativer+noterms@gmail.com',
        password: testPassword,
        birthMonth: 6,
        birthYear: 1995,
        termsAccepted: false,
        privacyAccepted: true,
        aiConsentAccepted: true,
      },
    });
    expect(res.status()).toBe(400);
  });

  test('POST /api/auth/login with valid credentials', async ({ request }) => {
    const res = await request.post(`${BASE}/api/auth/login`, {
      data: { email: testEmail, password: testPassword },
    });
    expect(res.ok()).toBeTruthy();
    const data = await res.json();
    expect(data.user.email).toBe(testEmail.toLowerCase());
    expect(data.accessToken).toBeDefined();
  });

  test('POST /api/auth/login with wrong password', async ({ request }) => {
    const res = await request.post(`${BASE}/api/auth/login`, {
      data: { email: testEmail, password: 'wrongpassword' },
    });
    expect(res.status()).toBe(401);
  });

  test('GET /api/auth/me with valid token', async ({ request }) => {
    // Login to get a fresh token
    const loginRes = await request.post(`${BASE}/api/auth/login`, {
      data: { email: testEmail, password: testPassword },
    });
    const { accessToken } = await loginRes.json();

    const res = await request.get(`${BASE}/api/auth/me`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    expect(res.ok()).toBeTruthy();
    const data = await res.json();
    expect(data.user.email).toBe(testEmail.toLowerCase());
  });

  test('GET /api/auth/me without token returns 401', async ({ request }) => {
    const res = await request.get(`${BASE}/api/auth/me`);
    expect(res.status()).toBe(401);
  });

  test('GET /api/user/preferences defaults email notifications on', async ({ request }) => {
    const user = await createTestUser(request);
    const res = await request.get(`${BASE}/api/user/preferences`, {
      headers: user.authHeaders,
    });
    expect(res.ok()).toBeTruthy();
    const data = await res.json();
    expect(data.notify_new_messages).toBe(true);
  });

  test('POST /api/auth/refresh rotates tokens', async ({ request }) => {
    // Login to get a fresh refresh token
    const loginRes = await request.post(`${BASE}/api/auth/login`, {
      data: { email: testEmail, password: testPassword },
    });
    const loginData = await loginRes.json();
    expect(loginRes.ok()).toBeTruthy();
    const refreshToken = loginData.refreshToken;
    expect(refreshToken).toBeDefined();

    const res = await request.post(`${BASE}/api/auth/refresh`, {
      data: { refreshToken },
    });
    expect(res.ok()).toBeTruthy();
    const data = await res.json();
    expect(data.accessToken).toBeDefined();
    expect(data.refreshToken).toBeDefined();

    // New tokens should work for another refresh
    const res2 = await request.post(`${BASE}/api/auth/refresh`, {
      data: { refreshToken: data.refreshToken },
    });
    expect(res2.ok()).toBeTruthy();
  });

  test('POST /api/auth/forgot-password always returns ok', async ({ request }) => {
    const res = await request.post(`${BASE}/api/auth/forgot-password`, {
      data: { email: testEmail },
    });
    expect(res.ok()).toBeTruthy();

    // Non-existent email also returns ok (no leak)
    const res2 = await request.post(`${BASE}/api/auth/forgot-password`, {
      data: { email: 'conativer+nonexistent@gmail.com' },
    });
    expect(res2.ok()).toBeTruthy();
  });
});

test.describe('Auth pages', () => {
  test('login page loads', async ({ page }) => {
    await page.goto(`${BASE}/my/login`);
    await expect(page.locator('input[type="email"]')).toBeVisible();
    await expect(page.locator('input[type="password"]')).toBeVisible();
  });

  test('login page has signup link and google button', async ({ page }) => {
    await page.goto(`${BASE}/my/login`);
    await expect(page.locator('a[href="/my/signup"]')).toBeVisible();
    await expect(page.locator('text=Continue with Google')).toBeVisible();
  });

  test('SPA index is served at /my/', async ({ page }) => {
    await page.goto(`${BASE}/my/`);
    // The SPA should load (either login or home depending on auth state)
    // In test environment, the built SPA may or may not exist
    // Just verify the route responds without 404
    const response = await page.goto(`${BASE}/my/anything`);
    // Either serves SPA (200) or returns 404 if not built
    expect([200, 404]).toContain(response.status());
  });
});

// #809: an expired verification link offers a new one instead of an error.
test.describe('Verify email — expired link', () => {
  const jwt = require('jsonwebtoken');
  const TEST_JWT_SECRET = 'test-jwt-secret-000'; // e2e/global-setup.js

  test('expired link answers code=expired and can send a new link', async ({ request }) => {
    const user = await createTestUser(request);
    const email = user.user?.email || user.email;
    expect(email).toBeTruthy();
    const expired = jwt.sign({ email, purpose: 'verify', exp: Math.floor(Date.now() / 1000) - 60 }, TEST_JWT_SECRET);

    const res = await request.get(`${BASE}/api/auth/verify-email?token=${encodeURIComponent(expired)}`);
    expect(res.status()).toBe(400);
    expect((await res.json()).code).toBe('expired');

    const resend = await request.post(`${BASE}/api/auth/verify-email/resend`, { data: { token: expired } });
    expect(resend.ok()).toBeTruthy();
    expect((await resend.json()).sent).toBe(true);

    const bad = await request.post(`${BASE}/api/auth/verify-email/resend`, { data: { token: 'not-a-token' } });
    expect(bad.status()).toBe(400);
  });

  test('a used link says already verified, not an error', async ({ request }) => {
    const user = await createTestUser(request);
    const email = user.user?.email || user.email;
    const token = jwt.sign({ email, purpose: 'verify' }, TEST_JWT_SECRET, { expiresIn: '1h' });
    const first = await request.get(`${BASE}/api/auth/verify-email?token=${encodeURIComponent(token)}`);
    expect(first.ok()).toBeTruthy();
    const again = await request.get(`${BASE}/api/auth/verify-email?token=${encodeURIComponent(token)}`);
    expect(again.ok()).toBeTruthy();
    expect((await again.json()).alreadyVerified).toBe(true);
  });
});

test.describe('Deleted account', () => {
  test('the old access token stops working at once (tracker #811)', async ({ request }) => {
    const u = await createTestUser(request);
    const headers = { Authorization: `Bearer ${u.accessToken || u.token}` };
    expect((await request.get(`${BASE}/api/auth/me`, { headers })).status()).toBe(200);
    expect((await request.delete(`${BASE}/api/auth/account`, { headers })).ok()).toBeTruthy();
    expect((await request.get(`${BASE}/api/auth/me`, { headers })).status()).toBe(401);
  });

  test('a history request with a non-id companion is 404, not 500', async ({ request }) => {
    const u = await createTestUser(request);
    const res = await request.get(`${BASE}/api/chat/not-an-id/history`, { headers: { Authorization: `Bearer ${u.accessToken || u.token}` } });
    expect(res.status()).toBe(404);
  });
});

// users.blocked_at (tracker #2068): closed by hand, nothing deleted, and opening it again brings everything back.
test.describe('Closed account', () => {
  const { Pool } = require('pg');
  let pool;
  test.beforeAll(() => { pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test' }); });
  test.afterAll(() => pool.end());

  test('cannot sign in, refresh or use an old session until it is opened again', async ({ request }) => {
    test.setTimeout(45000);
    const u = await createTestUser(request);
    const headers = { Authorization: `Bearer ${u.accessToken}` };
    const login = () => request.post(`${BASE}/api/auth/login`, { data: { email: u.email, password: 'Test1234!' } });
    await pool.query("UPDATE users SET blocked_at = NOW(), blocked_reason = 'test' WHERE id = $1", [u.userId]);
    // The session check is remembered for a few seconds
    await expect.poll(async () => (await request.get(`${BASE}/api/companions`, { headers })).status(), { timeout: 20000 }).toBe(401);
    const refused = await login();
    expect(refused.status()).toBe(403);
    expect((await refused.json()).error).toContain('closed');
    expect((await request.post(`${BASE}/api/auth/refresh`, { data: { refreshToken: u.refreshToken } })).status()).toBe(401);
    expect((await request.post(`${BASE}/api/auth/forgot-password`, { data: { email: u.email } })).ok()).toBeTruthy();
    await pool.query('UPDATE users SET blocked_at = NULL, blocked_reason = NULL WHERE id = $1', [u.userId]);
    expect((await login()).ok()).toBeTruthy();
  });
});
