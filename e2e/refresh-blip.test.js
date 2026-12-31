/** A sign-in that is renewed in a bad minute (no connection, the server being updated) is not lost (tracker #2896). */
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';
const http = require('http');
const { test, expect } = require('@playwright/test');
const { BASE, createTestUser } = require('./helpers');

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

test('the answer to a renewal was lost on the way: the same key works once more', async ({ request }) => {
  const user = await createTestUser(request);
  const renew = () => request.post(`${BASE}/api/auth/refresh`, { data: { refreshToken: user.refreshToken } });
  await new Promise((done) => setTimeout(done, 1100)); // a key made in the same second is the same key
  expect((await renew()).status()).toBe(200); // the phone never heard this one
  const again = await renew();
  expect(again.status()).toBe(200);
  expect((await again.json()).refreshToken).toBeTruthy();
});
