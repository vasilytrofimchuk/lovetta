/** People learn that the app is paid before they create an account (tracker #1767). */
const { test, expect } = require('@playwright/test');
const { BASE } = require('./helpers');

test.use({ viewport: { width: 390, height: 844 } });
const config = (page, subscriptionRequired) => page.route('**/api/app-config', (r) => r.fulfill({ json: { subscriptionRequired, mediaEnabled: true } }));

/** The iPhone app with a store that answers in its own currency (or not at all). */
const inApp = (page, prices) => page.addInitScript((p) => {
  window.webkit = { messageHandlers: { bridge: { postMessage() {} } } };
  window.Capacitor = {
    PluginHeaders: [{ name: 'Purchases', methods: ['setLogLevel', 'configure', 'getOfferings', 'logOut'].map((name) => ({ name, rtype: 'promise' })) }],
    nativePromise: async (plugin, method) => {
      if (method !== 'getOfferings') return {};
      const pkg = (id, priceString) => ({ identifier: id, product: { identifier: id, priceString, price: 1 } });
      return p ? { current: { monthly: pkg('lovetta_monthly', p[0]), annual: pkg('lovetta_yearly', p[1]), availablePackages: [] }, all: {} } : { all: {} };
    },
  };
}, prices);

test('the site says it on welcome and on both sign-up steps', async ({ page }) => {
  await config(page, true);
  const notice = page.getByTestId('subscription-notice');
  await page.goto(`${BASE}/my/welcome`);
  await expect(notice).toHaveText('Subscription required$19.99/month or $99.99/year');
  await page.goto(`${BASE}/my/signup`);
  await expect(notice).toBeVisible();
  await page.locator('button:has-text("Month")').click();
  await page.locator('button:has-text("June")').click();
  await page.locator('button:has-text("Year")').click();
  await page.locator('button:has-text("1995")').click();
  for (const box of await page.locator('input[type="checkbox"]').all()) await box.check();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Create account' })).toBeVisible();
  await expect(notice).toBeVisible();
});

test('the app shows the prices of its store', async ({ page }) => {
  await config(page, true);
  await inApp(page, ['19,99 €', '99,99 €']);
  await page.goto(`${BASE}/my/welcome`);
  await expect(page.getByTestId('subscription-notice')).toHaveText('Subscription required19,99 €/month or 99,99 €/year');
});

test('no store prices — no dollars; no paywall — no notice', async ({ page }) => {
  await config(page, true);
  await inApp(page, null);
  await page.goto(`${BASE}/my/welcome`);
  await expect(page.getByTestId('subscription-notice')).toHaveText('Subscription required');
  await page.unroute('**/api/app-config');
  await config(page, false);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Continue' })).toBeVisible();
  await expect(page.getByTestId('subscription-notice')).toHaveCount(0);
});
