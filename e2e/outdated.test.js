// The app stays open across a release: a part it loads later is gone from the server (#1937).
const { test, expect } = require('@playwright/test');
const { BASE } = require('./helpers');

const SCRIPT = /\/my\/assets\/[^/]+\.js$/;

async function openApp(page, missing) {
  let loads = 0;
  let main = null;
  await page.addInitScript(() => { window.webkit = { messageHandlers: { bridge: { postMessage() {} } } }; });
  await page.route('**/accounts.google.com/**', (r) => r.abort());
  page.on('request', (r) => { if (r.isNavigationRequest() && r.frame() === page.mainFrame()) loads++; });
  await page.route(SCRIPT, async (route) => {
    const url = route.request().url();
    main = main || url; // the first script is the page's own bundle; the rest are loaded later
    if (url === main || !missing(loads)) return route.continue();
    // the real answer of the server for a file it does not have
    const answer = await route.fetch({ url: `${BASE}/my/assets/gone-00000000.js` });
    return route.fulfill({ response: answer });
  });
  await page.goto(`${BASE}/my/login`);
  await page.waitForTimeout(2500);
  return () => loads;
}

test('a missing file is 404, not the page', async ({ request }) => {
  const res = await request.get(`${BASE}/my/assets/gone-00000000.js`);
  expect(res.status()).toBe(404);
  expect((await request.get(`${BASE}/my/login`)).status()).toBe(200);
});

test('an app older than the release takes the new version by itself', async ({ page }) => {
  const loads = await openApp(page, (n) => n === 1);
  expect(loads()).toBe(2);
  await expect(page.locator('#root')).not.toBeEmpty();
});

test('a file missing from the new version too does not reload for ever', async ({ page }) => {
  const loads = await openApp(page, () => true);
  expect(loads()).toBe(2);
  await expect(page.locator('#root')).not.toBeEmpty();
});
