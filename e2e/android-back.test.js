/** Android's own «back» (tracker #2198) and a purchase the device does not allow (#2200). */
const { test, expect } = require('@playwright/test');
const { BASE, createTestUser } = require('./helpers');

test.use({ viewport: { width: 412, height: 915 } });
const plans = (page) => page.getByTestId('restore-purchases');
const back = (page) => page.evaluate(() => window.__back({ canGoBack: window.history.length > 1 }));
const minimized = (page) => page.evaluate(() => window.__minimized);

async function open(page, request, platform = 'android') {
  const user = await createTestUser(request);
  await page.addInitScript(({ platform, tokens }) => {
    window.__minimized = 0;
    window.androidBridge = platform === 'android' ? { postMessage() {} } : undefined;
    if (platform === 'ios') window.webkit = { messageHandlers: { bridge: { postMessage() {} } } };
    const m = (name, rtype = 'promise') => ({ name, rtype });
    window.Capacitor = {
      PluginHeaders: [
        { name: 'App', methods: [m('addListener', 'callback'), m('removeListener', 'callback'), m('minimizeApp'), m('getLaunchUrl')] },
        { name: 'Purchases', methods: ['setLogLevel', 'configure', 'logIn', 'getOfferings', 'getProducts', 'purchasePackage', 'purchaseStoreProduct'].map((n) => m(n)) },
      ],
      nativeCallback: (plugin, method, options, callback) => {
        if (plugin === 'App' && options?.eventName === 'backButton') window.__back = callback;
        return 'cb';
      },
      nativePromise: async (plugin, method) => {
        if (method === 'minimizeApp') window.__minimized += 1;
        if (method === 'getProducts') return { products: [{ identifier: 'lovetta_monthly', price: 19.99, priceString: '$19.99' }, { identifier: 'lovetta_yearly', price: 99.99, priceString: '$99.99' }] };
        if (/^purchase/.test(method)) throw Object.assign(new Error('The device or user is not allowed to make the purchase.'), { code: '3' });
        return {};
      },
    };
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    for (const [k, v] of Object.entries(tokens)) localStorage.setItem(k, v);
  }, { platform, tokens: { 'lovetta-token': user.accessToken, 'lovetta-refresh-token': user.refreshToken } });
  const his = { pick: 'first' };
  await page.route('**/api/billing/status', (r) => r.fulfill({ json: { hasSubscription: false, freeTierAvailable: false, taste: null, pickGirl: his.pick } }));
  await page.route('**/api/billing/ios/sync', (r) => r.fulfill({ json: { hasSubscription: false } }));
  await page.route('**/api/user/ai-consent', (r) => r.fulfill({ json: { granted: true } }));
  page.on('request', (q) => { if (q.url().endsWith('/api/companions') && q.method() === 'POST') his.pick = 'again'; });
  await page.goto(`${BASE}/my/welcome`); // the sign-up screens stay in the history, as after a real sign-up
  await expect(page.getByTestId('companion-create-page')).toBeVisible();
}

test('back walks the picker step by step, returns from the plans to the girls, and leaves the app from home', async ({ page, request }) => {
  test.setTimeout(120000);
  await open(page, request);
  await expect.poll(() => page.evaluate(() => typeof window.__back)).toBe('function');
  const cards = page.getByTestId('girl-card');
  await cards.first().click();
  await expect(page.getByText('Ready to Awaken')).toBeVisible();
  await back(page);
  await expect(page.getByText('Choose your girlfriend')).toBeVisible();
  await page.getByText('Be the Creator').click();
  await expect(page.locator('textarea')).toBeVisible();
  await back(page);
  await expect(cards.first()).toBeVisible();

  await cards.first().click();
  await page.getByTestId('companion-create-page').locator('button.w-full.bg-brand-accent').last().click();
  await expect(plans(page)).toBeVisible();
  await back(page);
  await expect(page.getByTestId('companion-create-page')).toBeVisible();
  await back(page);
  await expect(plans(page)).toBeVisible();
  expect(await minimized(page)).toBe(0);
  await back(page);
  await expect.poll(() => minimized(page)).toBe(1);
  await expect(plans(page)).toBeVisible();
  expect(page.url()).not.toMatch(/signup|welcome/);
});

for (const [platform, words] of [['android', /can't take payments on this device/], ['ios', /Screen Time/]]) {
  test(`${platform}: purchases switched off on the device are explained`, async ({ page, request }) => {
    await open(page, request, platform);
    await page.getByTestId('girl-pick-skip').click();
    await expect(plans(page)).toBeVisible();
    await page.getByRole('button', { name: /^(Subscribe|Continue|Start|Unlock|Keep|Talk|Meet|Get)/ }).first().click();
    await expect(page.getByText(words)).toBeVisible();
  });
}
