/** A network that closes the storage's address: every picture and video comes through our own server (tracker #2946). */
const { test, expect } = require('@playwright/test');
const { BASE, createTestUser } = require('./helpers');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const HOST = 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev';

async function chatWith(page, request, own) {
  const user = await createTestUser(request);
  await page.addInitScript(([a, b]) => { localStorage.setItem('lovetta-token', a); localStorage.setItem('lovetta-refresh-token', b); }, [user.accessToken, user.refreshToken]);
  const headers = user.authHeaders;
  const { templates } = await (await request.get(`${BASE}/api/companions/templates`, { headers })).json();
  const { companion } = await (await request.post(`${BASE}/api/companions`, { headers, data: { templateId: templates[0].id } })).json();
  const asked = [];
  await page.route(/r2\.dev/, (r) => r.abort('connectionreset'));
  await page.route('**/api/media-file/**', (r) => { asked.push(new URL(r.request().url()).pathname); return own(r); });
  await page.route('**/api/billing/status', (r) => r.fulfill({ json: { hasSubscription: true } }));
  await page.route('**/api/user/ai-consent', (r) => r.fulfill({ json: { granted: true } }));
  await page.route(`**/api/chat/${companion.id}`, (r) => r.fulfill({ json: { companion, conversation: { id: 'c' },
    messages: [{ id: 'a0', role: 'assistant', content: 'Look', media_url: `${HOST}/images/one/two.png`, media_type: 'image', created_at: new Date().toISOString() }] } }));
  await page.goto(`${BASE}/my/chat/${companion.id}`);
  return asked;
}

test('a photo the network did not let through comes from our server', async ({ page, request }) => {
  const asked = await chatWith(page, request, (r) => r.fulfill({ contentType: 'image/png', body: PNG }));
  await expect.poll(() => page.evaluate(() => [...document.images].some((i) => i.src.endsWith('/api/media-file/images/one/two.png') && i.naturalWidth > 0))).toBe(true);
  expect(asked).toContain('/api/media-file/images/one/two.png');
});

test('our server did not help either: it is asked once, not in a loop', async ({ page, request }) => {
  const asked = await chatWith(page, request, (r) => r.fulfill({ status: 502 }));
  await expect.poll(() => asked.filter((u) => u.endsWith('/one/two.png')).length).toBeGreaterThan(0);
  await page.waitForTimeout(1500);
  expect(asked.filter((u) => u.endsWith('/one/two.png')).length).toBeLessThanOrEqual(2);
});

test('only pictures, portraits and videos are given out', async ({ request }) => {
  for (const key of ['audio/a.mp3', 'secret/a.png', 'images/a.svg', 'images/..%2Fa.png']) expect((await request.get(`${BASE}/api/media-file/${key}`)).status()).toBe(404);
});
