/** A sign-in that is renewed in a bad minute (no connection, the server being updated) is not lost (tracker #2896). */
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';
const http = require('http');
const { test, expect } = require('@playwright/test');
const jwt = require('jsonwebtoken');
const { BASE, createTestUser } = require('./helpers');
const { getPool } = require('../server/src/db');

test.describe.configure({ timeout: 45000 }); // the agents' machine is often busy with other suites

/** The real server behind a line of ours; `fate(req, res)` answers instead of it (true) or lets the request through. */
async function line(fate) {
  const srv = http.createServer(async (req, res) => {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    if (fate(req, res)) return;
    const passed = http.request(`${BASE}${req.url}`, { method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    passed.on('error', () => res.destroy());
    passed.end(Buffer.concat(body));
  });
  await new Promise((done) => srv.listen(0, done));
  return { url: `http://localhost:${srv.address().port}`, close: () => { srv.closeAllConnections(); srv.close(); } };
}

for (const [name, fail] of [
  ['the connection drops', (res) => res.destroy()],
  ['the server is being updated', (res) => res.writeHead(502).end()],
]) {
  test(`${name} while the sign-in is renewed: the person stays signed in`, async ({ page, request }) => {
    const user = await createTestUser(request);
    let broken = true;
    let met = 0;
    const server = await line((req, res) => {
      if (!broken || !req.url.startsWith('/api/auth/refresh')) return false;
      met++;
      fail(res);
      return true;
    });
    try {
      await page.goto(`${server.url}/api/health`);
      // The day of the access token is over, the month of the refresh token is not.
      await page.evaluate(([a, b]) => {
        localStorage.setItem('lovetta-token', a);
        localStorage.setItem('lovetta-refresh-token', b);
      }, [`${user.accessToken}old`, user.refreshToken]);
      await page.goto(`${server.url}/my/profile`);
      await expect.poll(() => met, { timeout: 15000 }).toBeGreaterThan(0);
      await page.waitForTimeout(1500);
      expect(await page.evaluate(() => localStorage.getItem('lovetta-refresh-token'))).toBe(user.refreshToken);
      broken = false;
      await page.goto(`${server.url}/my/profile`);
      await expect.poll(() => page.evaluate(() => localStorage.getItem('lovetta-refresh-token')), { timeout: 10000 }).not.toBe(user.refreshToken);
      expect(page.url()).toContain('/my/profile');
    } finally { server.close(); }
  });
}

test('no connection at the start: the app says so and does not ask to sign in again', async ({ page, request }) => {
  const user = await createTestUser(request);
  let broken = true;
  const server = await line((req, res) => {
    if (!broken || !req.url.startsWith('/api/auth/me')) return false;
    res.destroy();
    return true;
  });
  try {
    await page.goto(`${server.url}/api/health`);
    await page.evaluate(([a, b]) => {
      localStorage.setItem('lovetta-token', a);
      localStorage.setItem('lovetta-refresh-token', b);
    }, [user.accessToken, user.refreshToken]);
    await page.goto(`${server.url}/my/profile`);
    await expect(page.getByText('No connection')).toBeVisible({ timeout: 10000 });
    expect(page.url()).toContain('/my/profile');
    broken = false;
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByText('No connection')).toBeHidden({ timeout: 10000 });
    expect(page.url()).toContain('/my/profile');
  } finally { server.close(); }
});

const renew = (request, refreshToken) => request.post(`${BASE}/api/auth/refresh`, { data: { refreshToken } });

test('the answer to a renewal was lost on the way: the old key works two more minutes, not longer', async ({ request }) => {
  const user = await createTestUser(request);
  expect((await renew(request, user.refreshToken)).status()).toBe(200); // the phone never heard this one
  const again = await renew(request, user.refreshToken);
  expect(again.status()).toBe(200);
  const newest = (await again.json()).refreshToken;
  const { rows: [{ sec }] } = await getPool().query(
    'SELECT EXTRACT(EPOCH FROM MIN(expires_at) - NOW())::int AS sec FROM refresh_tokens WHERE user_id = $1', [user.userId]);
  expect(sec).toBeGreaterThan(60);
  expect(sec).toBeLessThanOrEqual(120);
  // Two minutes later, by moving the clock of his keys.
  await getPool().query("UPDATE refresh_tokens SET expires_at = expires_at - INTERVAL '121 seconds' WHERE user_id = $1", [user.userId]);
  expect((await renew(request, user.refreshToken)).status()).toBe(401);
  expect((await renew(request, newest)).status()).toBe(200);
});

test('signing out ends the old key at once', async ({ request }) => {
  const user = await createTestUser(request);
  expect((await renew(request, user.refreshToken)).status()).toBe(200);
  expect((await request.post(`${BASE}/api/auth/logout`, { headers: user.authHeaders })).status()).toBe(200);
  expect((await renew(request, user.refreshToken)).status()).toBe(401);
});

test('trouble in our database is not «your key is wrong»; a wrong key is', async ({ request }) => {
  // A key signed by us for a person whose number the database cannot read: the query itself fails.
  const broken = jwt.sign({ userId: 'not-a-number' }, 'test-refresh-secret-000');
  expect((await renew(request, broken)).status()).toBe(503);
  expect((await renew(request, 'nonsense')).status()).toBe(401);
});

test('a key the server really refused signs the person out', async ({ page, request }) => {
  const user = await createTestUser(request);
  await getPool().query('DELETE FROM refresh_tokens WHERE user_id = $1', [user.userId]);
  await page.goto(`${BASE}/api/health`);
  await page.evaluate(([a, b]) => {
    localStorage.setItem('lovetta-token', a);
    localStorage.setItem('lovetta-refresh-token', b);
  }, [`${user.accessToken}old`, user.refreshToken]);
  await page.goto(`${BASE}/my/profile`);
  await page.waitForURL('**/my/login', { timeout: 10000 });
  // Every refused request leads to the login page, so the page may load twice.
  await expect(async () => expect(await page.evaluate(() => localStorage.getItem('lovetta-refresh-token'))).toBeNull()).toPass({ timeout: 10000 });
});
