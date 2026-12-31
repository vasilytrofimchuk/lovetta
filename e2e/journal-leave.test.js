/** The last steps before leaving reach the journal: closed page, no connection, another person on the phone (tracker #2772). */
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';
const http = require('http');
const { test, expect } = require('@playwright/test');
const { BASE, createTestUser } = require('./helpers');
const { getPool } = require('../server/src/db');

const screens = async (id) => (await getPool().query(
  "SELECT metadata, created_at FROM user_events WHERE user_id = $1 AND event_type = 'screen_view' ORDER BY created_at", [id])).rows;
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

test.describe.configure({ timeout: 45000 }); // the agents' machine is often busy with other suites

/** The real server behind a line of ours; `before(res)` holds or drops a batch of steps (true: it never arrives). */
async function line(before) {
  const srv = http.createServer(async (req, res) => {
    const body = [];
    for await (const chunk of req) body.push(chunk);
    if (req.url.startsWith('/api/user/events') && await before(res)) return;
    const passed = http.request(`${BASE}${req.url}`, { method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    passed.on('error', () => res.destroy());
    passed.end(Buffer.concat(body));
  });
  await new Promise((done) => srv.listen(0, done));
  return { url: `http://localhost:${srv.address().port}`, close: () => { srv.closeAllConnections(); srv.close(); } };
}

const signIn = (page, user) => page.evaluate(([a, b]) => {
  localStorage.setItem('lovetta-token', a);
  localStorage.setItem('lovetta-refresh-token', b);
}, [user.accessToken, user.refreshToken]);

async function open(page, server, user) {
  await page.goto(`${server.url}/api/health`); // an address of the same site without the app
  await signIn(page, user);
  await page.goto(`${server.url}/my/profile`);
}

const goTo = (page, path) => page.evaluate((p) => { history.pushState({}, '', p); dispatchEvent(new PopStateEvent('popstate')); }, path);

test('steps already on their way are not lost when the page goes away', async ({ page, request }) => {
  const user = await createTestUser(request);
  let onTheWay = 0;
  // A slow line: the steps arrive in a second and a half, if the phone has not dropped them by then.
  const server = await line(async (res) => { onTheWay++; await wait(1500); return res.destroyed; });
  try {
    await open(page, server, user);
    await expect.poll(() => onTheWay, { timeout: 15000 }).toBeGreaterThan(0);
    await page.goto('about:blank');
    await expect.poll(async () => (await screens(user.userId)).length, { timeout: 10000 }).toBeGreaterThan(0);
  } finally { server.close(); }
});

test('steps wait out a lost connection and keep their own time', async ({ page, request }) => {
  const user = await createTestUser(request);
  let dropped = 0;
  let broken = true;
  const server = await line(async (res) => { if (broken) { dropped++; res.destroy(); } return broken; });
  try {
    await open(page, server, user);
    await expect.poll(() => dropped, { timeout: 15000 }).toBeGreaterThan(0);
    await wait(1000);
    expect(await screens(user.userId)).toHaveLength(0);
    broken = false;
    await goTo(page, '/my/support');
    await expect.poll(async () => (await screens(user.userId)).length, { timeout: 10000 }).toBeGreaterThan(1);
    const all = await screens(user.userId);
    expect(all.at(-1).created_at - all[0].created_at).toBeGreaterThan(2000);
  } finally { server.close(); }
});

test('steps of a person who signed out never go to the next one', async ({ page, request }) => {
  const [first, second] = [await createTestUser(request), await createTestUser(request)];
  let dropped = 0;
  let broken = true;
  const server = await line(async (res) => { if (broken) { dropped++; res.destroy(); } return broken; });
  try {
    await open(page, server, first);
    await expect.poll(() => dropped, { timeout: 15000 }).toBeGreaterThan(0);
    await wait(500);
    broken = false;
    await signIn(page, second); // the same page, another person
    await goTo(page, '/my/support');
    await expect.poll(async () => (await screens(second.userId)).length, { timeout: 10000 }).toBeGreaterThan(0);
    await wait(1000);
    expect(await screens(second.userId)).toHaveLength(1);
    expect(JSON.stringify(await screens(second.userId))).not.toContain('profile');
    expect(await screens(first.userId)).toHaveLength(0);
  } finally { server.close(); }
});

/** The app is put away and taken out again: the screen is hidden, the page lives on. */
const turn = (page, state) => page.evaluate((s) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s });
  document.dispatchEvent(new Event('visibilitychange'));
}, state);

for (const [name, fail] of [
  ['without a connection', (res) => res.destroy()],
  ['while the server is being updated', (res) => res.writeHead(502).end()],
]) {
  test(`an app put away ${name} keeps the steps until it is back (tracker #2892)`, async ({ page, request }) => {
    const user = await createTestUser(request);
    let broken = true;
    let met = 0;
    const server = await line(async (res) => { if (broken) { met++; fail(res); } return broken; });
    const kinds = async () => (await getPool().query(
      "SELECT event_type FROM user_events WHERE user_id = $1 AND event_type IN ('screen_view', 'app_opened', 'app_left', 'app_returned') ORDER BY created_at, id",
      [user.userId])).rows.map((r) => r.event_type).sort();
    try {
      await open(page, server, user);
      await expect.poll(() => met, { timeout: 15000 }).toBeGreaterThan(0);
      await wait(300); // the app has heard that it failed
      await turn(page, 'hidden');
      await wait(500);
      expect(await kinds()).toEqual([]);
      broken = false;
      await turn(page, 'visible');
      await expect.poll(kinds, { timeout: 10000 }).toEqual(['app_left', 'app_opened', 'app_returned', 'screen_view']);
      await wait(3000); // …and only once
      expect(await kinds()).toHaveLength(4);
    } finally { server.close(); }
  });
}

test('an app put away when the day of its key is over keeps the steps (tracker #2892)', async ({ page, request }) => {
  const user = await createTestUser(request);
  const server = await line(async () => false);
  const kinds = async () => (await getPool().query(
    "SELECT event_type FROM user_events WHERE user_id = $1 AND event_type IN ('screen_view', 'app_opened', 'app_left', 'app_returned')",
    [user.userId])).rows.map((r) => r.event_type).sort();
  try {
    await open(page, server, user);
    await expect.poll(kinds, { timeout: 15000 }).toEqual(['app_opened', 'screen_view']);
    await page.evaluate(() => localStorage.setItem('lovetta-token', `${localStorage.getItem('lovetta-token')}old`));
    await turn(page, 'hidden');
    await wait(500);
    await turn(page, 'visible');
    await expect.poll(kinds, { timeout: 10000 }).toEqual(['app_left', 'app_opened', 'app_returned', 'screen_view']);
  } finally { server.close(); }
});
