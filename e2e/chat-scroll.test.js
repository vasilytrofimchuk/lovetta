// A chat with photos opens on its last message and stays there while they load (tracker #1491).
const { test, expect, devices } = require('@playwright/test');
const { BASE, createTestUser } = require('./helpers');

const { viewport, userAgent, hasTouch, isMobile } = devices['iPhone 13'];
test.use({ viewport, userAgent, hasTouch, isMobile, serviceWorkers: 'block' });

const PHOTO = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600"><rect width="400" height="600" fill="#d6336c"/></svg>';
const msg = (id, extra = {}) => ({ id, role: 'assistant', content: `message ${id}`, ...extra });
const gap = (page) => page.getByTestId('chat-scroll').evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);

async function openChat(page, request) {
  const user = await createTestUser(request);
  await page.addInitScript(({ a, r }) => {
    localStorage.setItem('lovetta-token', a);
    localStorage.setItem('lovetta-refresh-token', r);
  }, { a: user.accessToken, r: user.refreshToken });

  const latest = Array.from({ length: 50 }, (_, i) => msg(1000 + i, i > 40 ? { media_type: 'image', media_url: `/__photo/${i}.svg` } : {}));
  const older = Array.from({ length: 20 }, (_, i) => msg(900 + i));
  let historyCalls = 0;
  await page.route('**/__photo/**', async (route) => {
    await new Promise((done) => setTimeout(done, 700 + Number(route.request().url().match(/(\d+)\.svg/)[1]) % 5 * 200));
    await route.fulfill({ contentType: 'image/svg+xml', body: PHOTO });
  });
  await page.route(/\/api\/chat\/1(\?.*)?$/, (route) => route.fulfill({ json: { companion: { id: 1, name: 'Luna' }, conversation: { id: 1 }, messages: latest } }));
  await page.route(/\/api\/chat\/1\/today/, (route) => route.fulfill({ json: {} }));
  await page.route(/\/api\/chat\/1\/history/, (route) => { historyCalls += 1; return route.fulfill({ json: { messages: older, hasMore: false } }); });
  await page.goto(`${BASE}/my/chat/1`);
  await expect(page.getByText('message 1049')).toBeVisible();
  return { history: () => historyCalls };
}

test('opens at the end and stays there after photos load', async ({ page, request }) => {
  const chat = await openChat(page, request);
  await page.waitForTimeout(3000);
  expect(await gap(page)).toBeLessThan(2);
  await expect(page.getByText('message 1049')).toBeInViewport();
  expect(chat.history()).toBe(0);
});

test('leaves the reader alone once he scrolls up, and keeps his place when history arrives', async ({ page, request }) => {
  const chat = await openChat(page, request);
  const scroll = page.getByTestId('chat-scroll');
  await scroll.evaluate((el) => { el.scrollTop -= 600; });
  await page.waitForTimeout(2500);
  expect(await gap(page)).toBeGreaterThan(400);

  await scroll.evaluate((el) => { el.scrollTop = 0; });
  await expect(page.getByText('message 900', { exact: true })).toBeAttached();
  await expect(page.getByText('message 1000', { exact: true })).toBeInViewport();
  expect(chat.history()).toBe(1);
});
