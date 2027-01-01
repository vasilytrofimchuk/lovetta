/** The plans open with the monthly one chosen, and the store is asked for exactly the chosen plan (tracker #1987). */
const { test, expect } = require('@playwright/test');
const { BASE, createTestUser } = require('./helpers');

test.use({ viewport: { width: 390, height: 844 } });

/** The app with a store: `offering` — it answers with packages, otherwise only with single products. */
const inApp = (page, { android, offering, tokens }) => page.addInitScript((o) => {
  if (o.android) window.androidBridge = { postMessage() {} };
  else window.webkit = { messageHandlers: { bridge: { postMessage() {} } } };
  window.__bought = [];
  const id = (plan) => (o.android ? `lovetta_${plan}:${plan}` : `lovetta_${plan}`);
  const product = (plan) => ({ identifier: id(plan), priceString: plan === 'monthly' ? '$19.99' : '$99.99', price: plan === 'monthly' ? 19.99 : 99.99, currencyCode: 'USD' });
  const pkg = (plan) => ({ identifier: plan, product: product(plan) });
  window.Capacitor = {
    PluginHeaders: [{ name: 'Purchases', methods: ['setLogLevel', 'configure', 'logIn', 'logOut', 'getOfferings', 'getProducts', 'purchasePackage', 'purchaseStoreProduct']
      .map((name) => ({ name, rtype: 'promise' })) }],
    nativePromise: async (plugin, method, args) => {
      if (method === 'getOfferings') return o.offering ? { current: { monthly: pkg('monthly'), annual: pkg('yearly'), availablePackages: [] }, all: {} } : { all: {} };
      if (method === 'getProducts') return { products: [product('yearly'), product('monthly')] };
      if (method.startsWith('purchase')) {
        window.__bought.push((args.aPackage?.product || args.product).identifier);
        throw Object.assign(new Error('Purchase was cancelled.'), { code: '1', userCancelled: true });
      }
      return {};
    },
  };
  localStorage.setItem('lovetta-token', o.tokens.accessToken);
  localStorage.setItem('lovetta-refresh-token', o.tokens.refreshToken);
}, { android, offering, tokens });

async function openPlans(page, request, store) {
  const user = await createTestUser(request);
  const events = [];
  if (store) await inApp(page, { ...store, tokens: user });
  await page.route('**/api/billing/status', (r) => r.fulfill({ json: { hasSubscription: false, freeTierAvailable: false, taste: null, pickGirl: null } }));
  await page.route('**/api/billing/ios/sync', (r) => r.fulfill({ json: { hasSubscription: false } }));
  page.on('request', (q) => { if (q.url().endsWith('/api/user/events')) { const b = q.postDataJSON(); events.push(...(b.events || [b])); } });
  await page.goto(`${BASE}/my/`);
  return events;
}

for (const [name, store] of [
  ['iPhone', { offering: true }],
  ['iPhone, the store gives no packages', { offering: false }],
  ['Android', { android: true, offering: true }],
  ['Android, the store gives no packages', { android: true, offering: false }],
]) {
  test(`${name}: monthly is chosen at once; the bought plan is the chosen one`, async ({ page, request }) => {
    const events = await openPlans(page, request, store);
    const buy = page.getByRole('button', { name: /^Subscribe ·/ });
    await expect(buy).toHaveText('Subscribe · $19.99/mo');
    await expect(page.getByText('$19.99 per month, billed today.')).toBeVisible();
    const id = (plan) => (store.android ? `lovetta_${plan}:${plan}` : `lovetta_${plan}`);
    const bought = () => page.evaluate(() => window.__bought);
    await buy.click();
    await expect.poll(bought).toEqual([id('monthly')]);
    await page.getByRole('button', { name: /Yearly/ }).click();
    await expect(buy).toHaveText('Subscribe · $99.99/yr');
    await expect(page.getByText('$99.99 per year, billed today.')).toBeVisible();
    await buy.click();
    await expect.poll(bought).toEqual([id('monthly'), id('yearly')]);
    await expect.poll(() => JSON.stringify(events), { timeout: 15000 }).toContain('"default_plan":"monthly"');
  });
}

for (const android of [true, false]) {
  test(`${android ? 'Android' : 'iPhone'} says before the payment that there are no explicit scenes or photos (#2274, #3192)`, async ({ page, request }) => {
    const events = await openPlans(page, request, { android, offering: true });
    await expect(page.getByTestId('paywall-content-note')).toHaveText(/No explicit scenes or photos/);
    await expect.poll(() => events.some((e) => JSON.stringify(e).includes('"content_note":true'))).toBe(true);
    for (const [width, height] of android ? [[360, 844], [360, 740], [360, 640]] : [[390, 844], [375, 812], [375, 667], [320, 568]]) {
      await page.setViewportSize({ width, height });
      if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/paywall-${android ? 'android' : 'iphone'}-${height}.png` });
      // the cards glide to their new size, so it is asked until they stand still
      await expect.poll(async () => { const b = await page.getByRole('button', { name: /^Subscribe/ }).boundingBox(); return b.y + b.height; }, `the button is on the screen at ${height}`).toBeLessThanOrEqual(height);
    }
  });
}

test('the site has no such line: nothing is hidden there (#3192)', async ({ page, request, context }) => {
  const user = await createTestUser(request);
  await context.addInitScript((t) => { localStorage.setItem('lovetta-token', t.accessToken); localStorage.setItem('lovetta-refresh-token', t.refreshToken); }, user);
  await page.route('**/api/billing/status', (r) => r.fulfill({ json: { hasSubscription: false, freeTierAvailable: false, taste: null, pickGirl: null } }));
  await page.goto(`${BASE}/my/`);
  await expect(page.getByText('She remembers everything you tell her').or(page.getByText('Unique personality & memory')).first()).toBeVisible();
  await expect(page.getByTestId('paywall-content-note')).toHaveCount(0);
});
