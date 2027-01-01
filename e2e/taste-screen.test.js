/** The «taste» half on the phone: her chat first, selfies in it, then the plans (tracker #1772). Stubbed answers. */
const { test, expect } = require('@playwright/test');
const { BASE, createTestUser } = require('./helpers');
const { insideTheApp } = require('./native-app');

test.use({ viewport: { width: 390, height: 844 } });
const PHOTO = '/assets/brand/icon-512.png';
const plans = (page) => page.getByRole('button', { name: 'Restore Purchases' });

async function openApp(page, request, { taste, left = 3, pickGirl = null }) {
  const user = await createTestUser(request);
  await insideTheApp(page, { 'lovetta-token': user.accessToken, 'lovetta-refresh-token': user.refreshToken });
  const headers = user.authHeaders;
  const { templates } = await (await request.get(`${BASE}/api/companions/templates`, { headers })).json();
  const { companion } = await (await request.post(`${BASE}/api/companions`, { headers, data: { templateId: templates[0].id } })).json();
  const his = { left };
  const state = () => (taste ? { companionId: companion.id, left: his.left } : null);
  const opener = { id: 'a0', role: 'assistant', content: 'Hi, I was waiting for you', created_at: new Date().toISOString() };
  await page.route('**/api/billing/status', (r) => r.fulfill({ json: { hasSubscription: false, freeTierAvailable: false, taste: state(), pickGirl } }));
  await page.route('**/api/user/ai-consent', (r) => r.fulfill({ json: { granted: true } }));
  await page.route('**/api/billing/ios/sync', (r) => r.fulfill({ json: { hasSubscription: false } }));
  await page.route(`**/api/chat/${companion.id}`, (r) => r.fulfill({ json: { companion, conversation: { id: 'c' }, messages: [opener], taste: state() } }));
  await page.route(`**/api/chat/${companion.id}/message`, (r) => {
    const event = his.left ? { type: 'done', messageId: `m${his.left}`, content: `reply ${his.left}`, mediaUrl: his.left === 2 ? null : PHOTO, mediaType: his.left === 2 ? null : 'image', tasteLeft: --his.left }
      : { type: 'error', code: 'subscription_required', reason: 'hard_paywall' };
    r.fulfill({ status: 200, contentType: 'text/event-stream', body: `data: ${JSON.stringify({ type: 'chunk', text: event.content || '' })}\n\ndata: ${JSON.stringify(event)}\n\n` });
  });
  his.paid = [];
  page.on('request', (q) => { if (/request-media|\/next|\/tts|\/stt|daily-photo/.test(q.url())) his.paid.push(q.url()); });
  await page.goto(`${BASE}/my/`);
  return { girl: companion.id, paid: his.paid };
}
async function write(page, text) {
  await expect(page.locator('textarea')).toBeEnabled();
  await page.locator('textarea').fill(text);
  await page.keyboard.press('Enter');
}

test('her chat opens first; after the third reply the plans open and stay', async ({ page, request }) => {
  test.setTimeout(120000);
  let spoken;
  const talking = new Promise((r) => { spoken = r; });
  await page.route('**/api/chat/tts', async (r) => { await talking; await r.fulfill({ status: 403, json: { code: 'tts_failed' } }); });
  const { girl, paid } = await openApp(page, request, { taste: true });
  await expect(page).toHaveURL(new RegExp(`/my/chat/${girl}`));
  await page.waitForTimeout(2000);
  for (const n of [3, 2, 1]) {
    await write(page, `message ${n}`);
    await expect(page.getByText(`reply ${n}`)).toBeVisible();
  }
  for (const name of ['Voice input', 'Enable auto-play audio']) await expect(page.getByRole('button', { name })).toHaveCount(0);
  await expect(page.locator(`img[src*="icon-512.png"]`)).toHaveCount(2);
  await expect(plans(page), 'time to look at the selfie').toBeHidden();
  await page.getByRole('button', { name: 'Play audio' }).last().click();
  await page.waitForTimeout(9500);
  await expect(plans(page), 'she is still talking').toBeHidden();
  spoken();
  await expect(plans(page)).toBeVisible({ timeout: 12000 });
  expect(paid, 'only the voice he tapped').toEqual([expect.stringContaining('/tts')]);
  await page.reload();
  await expect(plans(page)).toBeVisible();
  await expect(page.locator('textarea')).toHaveCount(0);
});

test('«back» from her chat shows the plans with the account links', async ({ page, request }) => {
  await openApp(page, request, { taste: true });
  await expect(page.locator('textarea')).toBeVisible();
  await page.locator('header button, button[aria-label*="ack"]').first().click();
  await expect(plans(page)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
});

test('writing after the last free reply opens the plans at once and keeps his words (#2236)', async ({ page, request }) => {
  await openApp(page, request, { taste: true, left: 1 });
  await write(page, 'last one');
  await expect(page.getByText('reply 1')).toBeVisible();
  await write(page, 'and one more');
  await expect(plans(page)).toBeVisible({ timeout: 2000 });
  await expect(page.locator('textarea')).toHaveValue('and one more');
});

test('«Skip» on the choice of a girl leads to the chat, not to the plans (#2236)', async ({ page, request }) => {
  const { girl } = await openApp(page, request, { taste: true, pickGirl: 'first' });
  await expect(page).toHaveURL(/\/create/);
  await page.getByTestId('girl-pick-skip').click();
  await expect(page).toHaveURL(new RegExp(`/my/chat/${girl}`));
  await expect(page.locator('textarea')).toBeVisible();
  await expect(plans(page)).toBeHidden();
});

test('«back» after «Skip» returns to the girls, not to the plans; once he has written the plans can be closed (#2613)', async ({ page, request }) => {
  const { girl } = await openApp(page, request, { taste: true, pickGirl: 'first' });
  const back = () => page.locator('header button, button[aria-label*="ack"]').first().click();
  const chat = new RegExp(`/my/chat/${girl}`);
  await page.getByTestId('girl-pick-skip').click();
  await expect(page).toHaveURL(chat);
  await expect(page.locator('textarea')).toBeVisible();
  await back();
  await expect(page.getByTestId('companion-create-page')).toBeVisible();
  await expect(plans(page)).toBeHidden();
  await page.getByTestId('girl-pick-skip').click();
  await expect(page).toHaveURL(chat);
  await expect(page.locator('textarea')).toBeVisible();
});

test('the plans he opened with messages left close back into her chat (#2613)', async ({ page, request }) => {
  const { girl } = await openApp(page, request, { taste: true });
  await write(page, 'hello');
  await expect(page.getByText('reply 3')).toBeVisible();
  await page.locator('header button, button[aria-label*="ack"]').first().click();
  await expect(plans(page)).toBeVisible();
  await page.getByText('Skip for now').click();
  await expect(page).toHaveURL(new RegExp(`/my/chat/${girl}`));
  await expect(page.locator('textarea')).toBeVisible();
});

test('a screen opened while the server restarts waits for it (#2615)', async ({ page, request }) => {
  let down = 2;
  await page.route('**/api/companions', (r) => (r.request().method() === 'GET' && down-- > 0 ? r.fulfill({ status: 502, body: '' }) : r.fallback()));
  await page.route(/\/api\/chat\/[0-9a-f-]{36}$/, (r) => (down-- > 0 ? r.fulfill({ status: 502, body: '' }) : r.fallback()));
  await openApp(page, request, { taste: true });
  await expect(page.getByText('Hi, I was waiting for you')).toBeVisible({ timeout: 15000 });
});

test('a message sent while the server restarts goes through by itself (#2238)', async ({ page, request }) => {
  const { girl } = await openApp(page, request, { taste: true });
  await expect(page.locator('textarea')).toBeEnabled();
  let down = 2;
  await page.route(`**/api/chat/${girl}/message`, (r) => (down-- > 0 ? r.fulfill({ status: 502, body: '' }) : r.fallback()));
  await write(page, 'are you there');
  await expect(page.getByText('reply 3')).toBeVisible({ timeout: 15000 });
  await expect(page.getByText('are you there')).toHaveCount(1);
});

test('the other half meets the plans at once', async ({ page, request }) => {
  await openApp(page, request, { taste: false });
  await expect(plans(page)).toBeVisible();
  await expect(page.locator('textarea')).toHaveCount(0);
});

test('a voice file that would not play is asked for again on the next tap (#1863)', async ({ page, request }) => {
  let asked = 0;
  await page.route('**/api/chat/tts', (r) => { asked += 1; return r.fulfill({ json: { audioUrl: `/audio/none-${asked}.mp3` } }); });
  await openApp(page, request, { taste: true });
  const play = page.getByRole('button', { name: 'Play audio' }).last();
  await play.click();
  await expect.poll(() => asked).toBe(1);
  await expect(play).toBeEnabled();
  await page.waitForTimeout(500);
  await play.click();
  await expect.poll(() => asked).toBe(2);
});

test('his account is closed: her words stay to be read, then the sign-in page says why (#3078)', async ({ page, request }) => {
  test.setTimeout(120000);
  const { girl } = await openApp(page, request, { taste: true });
  await expect(page).toHaveURL(new RegExp(`/my/chat/${girl}`));
  const line = 'Lovetta is only for adults, so our chat ends here.';
  // From the first word on every other request of his is refused, as the real server does.
  await page.route(`**/api/chat/${girl}/message`, async (r) => {
    for (const path of [`**/api/chat/${girl}/today`, '**/api/user/events', '**/api/auth/refresh']) await page.route(path, (x) => x.fulfill({ status: 401, json: { error: 'Account not found' } }));
    await r.fulfill({ status: 200, contentType: 'text/event-stream', body: [{ type: 'chunk', text: line, accountClosed: true }, { type: 'done', messageId: 'z', content: line, accountClosed: true }].map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') });
  });
  await write(page, "I'm 15");
  await expect(page.getByText(line)).toBeVisible();
  await expect(page.locator('textarea')).toBeDisabled();
  await page.evaluate(() => fetch('/api/user/events', { method: 'POST' }));
  await page.waitForTimeout(8000);
  await expect(page.getByText(line), 'still on the screen after the refused requests').toBeVisible();
  await expect(page).toHaveURL(/login\?error=account_closed/, { timeout: 30000 });
  await expect(page.getByText('This account is closed.')).toBeVisible();
});
