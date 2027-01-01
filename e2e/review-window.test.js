/** The store's rating window appears only for someone who is writing and has just had an answer (#1761). */
const { test, expect } = require('@playwright/test');
const { BASE, createTestUser } = require('./helpers');
const { insideTheApp, asked, PAUSE } = require('./native-app');

const PHOTO = '/assets/brand/logo.png';

async function openChat(page, request, { history = 8, reply = () => ({}) } = {}) {
  const user = await createTestUser(request);
  await insideTheApp(page, { 'lovetta-token': user.accessToken, 'lovetta-refresh-token': user.refreshToken });
  const headers = user.authHeaders;
  const { templates } = await (await request.get(`${BASE}/api/companions/templates`, { headers })).json();
  const { companion } = await (await request.post(`${BASE}/api/companions`, { headers, data: { templateId: templates[0].id } })).json();
  const at = new Date().toISOString();
  const messages = [];
  for (let i = 0; i < history; i++) {
    messages.push({ id: `u${i}`, role: 'user', content: `old ${i}`, created_at: at });
    messages.push({ id: `a${i}`, role: 'assistant', content: 'mm', media_url: PHOTO, media_type: 'image', created_at: at });
  }
  await page.route('**/api/billing/status', (r) => r.fulfill({ json: { hasSubscription: true, freeTierAvailable: true } }));
  await page.route('**/api/user/ai-consent', (r) => r.fulfill({ json: { granted: true } }));
  await page.route(`**/api/chat/${companion.id}`, (r) => r.fulfill({ json: { companion, conversation: { id: 'c' }, messages } }));
  let n = 0;
  await page.route(`**/api/chat/${companion.id}/message`, (r) => {
    n += 1;
    const done = { type: 'done', messageId: `new${n}`, content: 'hey', mediaUrl: null, mediaPending: false, ...reply(n) };
    r.fulfill({ status: 200, contentType: 'text/event-stream', body: `data: {"type":"chunk","text":"hey"}\n\ndata: ${JSON.stringify(done)}\n\n` });
  });
  await page.goto(`${BASE}/my/chat/${companion.id}`);
  await expect(page.locator('textarea')).toBeVisible({ timeout: 15000 });
}

async function write(page, times) {
  for (let i = 0; i < times; i++) {
    await expect(page.locator('textarea')).toBeEnabled();
    await page.locator('textarea').fill(`message ${i}`);
    await page.keyboard.press('Enter');
    await expect(page.locator('textarea')).toHaveValue('');
    await page.waitForTimeout(1900);
  }
}

test('opening a chat with a long history and a photo does not call the window', async ({ page, request }) => {
  await openChat(page, request, { history: 20 });
  await page.waitForTimeout(PAUSE);
  expect(await asked(page)).toBe(0);
});

test('he writes five messages and gets a photo: the window is called once', async ({ page, request }) => {
  test.setTimeout(120000);
  await openChat(page, request, { reply: (n) => (n >= 4 ? { mediaUrl: PHOTO, mediaType: 'image' } : {}) });
  await write(page, 4);
  await page.waitForTimeout(PAUSE);
  expect(await asked(page), 'four messages are not enough').toBe(0);
  await write(page, 1);
  await page.waitForTimeout(PAUSE);
  expect(await asked(page)).toBe(1);
  await write(page, 1);
  await page.waitForTimeout(PAUSE);
  expect(await asked(page), 'not again for three months').toBe(1);
});

test('a gift request or a hard moment keeps the window away', async ({ page, request }) => {
  test.setTimeout(120000);
  await openChat(page, request, { reply: (n) => ({ mediaUrl: PHOTO, mediaType: 'image', shouldRequestTip: n === 5, crisis: n === 6 }) });
  await write(page, 6);
  await page.waitForTimeout(PAUSE);
  expect(await asked(page)).toBe(0);
});
