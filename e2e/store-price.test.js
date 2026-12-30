/** Prices in the store's own currency (tracker #2629): no «$» on a sum in rupiah, and a long price stays inside its card and gift button. */
const { test, expect } = require('@playwright/test');
const { BASE, createTestUser } = require('./helpers');

// monthly, yearly, the four gifts; digits — of the yearly price for a month
const CASES = [
  { currency: 'USD', monthly: [19.99, '$19.99'], yearly: [99.99, '$99.99'], tips: ['$9.99', '$19.99', '$49.99', '$99.99'], perMonth: '$8.33', columns: 4 },
  { currency: 'EUR', monthly: [19.99, '19,99 €'], yearly: [99.99, '99,99 €'], store: '8,33 €', tips: ['9,99 €', '19,99 €', '49,99 €', '99,99 €'], perMonth: '8,33 €', columns: 2 },
  { currency: 'IDR', monthly: [329000, 'Rp 329.000,00'], yearly: [1599000, 'Rp 1.599.000,00'], tips: ['Rp 169.000,00', 'Rp 329.000,00', 'Rp 799.000,00', 'Rp 1.599.000,00'], perMonth: /^IDR\s133,250$/, columns: 2 },
  { currency: 'VND', monthly: [599000, '599.000 ₫'], yearly: [2990000, '2.990.000 ₫'], tips: ['299.000 ₫', '599.000 ₫', '1.490.000 ₫', '2.990.000 ₫'], perMonth: '₫249,167', columns: 2 },
  { currency: 'TZS', monthly: [52900, 'TSh 52,900.00'], yearly: [264000, 'TSh 264,000.00'], tips: ['TSh 26,900.00', 'TSh 52,900.00', 'TSh 132,000.00', 'TSh 264,000.00'], perMonth: /^TZS\s22,000$/, columns: 2 },
  { currency: 'SAR', monthly: [79.99, '‏٧٩٫٩٩ ر.س.‏'], yearly: [399.99, '‏٣٩٩٫٩٩ ر.س.‏'], store: '‏٣٣٫٣٣ ر.س.‏', tips: ['‏٣٩٫٩٩ ر.س.‏', '‏٧٩٫٩٩ ر.س.‏', '‏١٩٩٫٩٩ ر.س.‏', '‏٣٩٩٫٩٩ ر.س.‏'], perMonth: '‏٣٣٫٣٣ ر.س.‏', columns: 2 },
  { currency: undefined, monthly: [599, 'X 599'], yearly: [2990, 'X 2990'], tips: ['X 299', 'X 599', 'X 1490', 'X 2990'], perMonth: '', columns: 4 },
];

const fits = async (box) => expect(await box.evaluate((el) => {
  const range = document.createRange(); range.selectNodeContents(el);
  const text = range.getBoundingClientRect(); const own = el.getBoundingClientRect();
  return text.left >= own.left - 0.5 && text.right <= own.right + 0.5 && text.height < 1.6 * parseFloat(getComputedStyle(el).fontSize);
}), await box.textContent()).toBe(true);

async function inApp(page, request, k) {
  const tokens = await createTestUser(request);
  await page.setViewportSize({ width: 360, height: 760 });
  await page.addInitScript(({ k, tokens }) => {
    window.androidBridge = { postMessage() {} };
    const pkg = (id, packageType, price, priceString, more) => ({ identifier: id, packageType, product: { identifier: id, price, priceString, currencyCode: k.currency, ...more } });
    const monthly = pkg('lovetta_monthly:monthly', 'MONTHLY', ...k.monthly);
    const annual = pkg('lovetta_yearly:yearly', 'ANNUAL', ...k.yearly, { pricePerMonthString: k.store });
    const tips = { availablePackages: k.tips.map((s, i) => pkg(`lovetta_tip_${['999', '1999', '4999', '9999'][i]}`, 'CUSTOM', i + 1, s)) };
    window.Capacitor = {
      PluginHeaders: [{ name: 'Purchases', methods: ['setLogLevel', 'configure', 'logIn', 'logOut', 'getOfferings', 'getProducts'].map((name) => ({ name, rtype: 'promise' })) }],
      nativeCallback: () => 'cb',
      nativePromise: async (plugin, method) => (method === 'getOfferings' ? { current: { monthly, annual, availablePackages: [monthly, annual] }, all: { tips } } : {}),
    };
    localStorage.setItem('lovetta-token', tokens.accessToken);
    localStorage.setItem('lovetta-refresh-token', tokens.refreshToken);
  }, { k, tokens });
  return tokens;
}

const shot = (page, name) => (process.env.SHOT_DIR ? page.screenshot({ path: `${process.env.SHOT_DIR}/${name}.png` }) : null);

for (const k of CASES) {
  const name = k.currency || 'a currency the store did not name';
  test(`the plans in ${name}`, async ({ page, request }) => {
    await inApp(page, request, k);
    await page.route('**/api/billing/status', (r) => r.fulfill({ json: { hasSubscription: false, freeTierAvailable: false, taste: null, pickGirl: null } }));
    await page.route('**/api/billing/ios/sync', (r) => r.fulfill({ json: { hasSubscription: false } }));
    await page.goto(`${BASE}/my/`);
    for (const [, price] of [k.monthly, k.yearly]) await fits(page.getByText(price, { exact: true }));
    const line = (await page.getByText(/save \d+%$/).textContent());
    if (k.perMonth) expect(line.split('/mo — ')[0]).toMatch(k.perMonth instanceof RegExp ? k.perMonth : new RegExp(`^${k.perMonth.replace(/[$.]/g, '\\$&')}$`));
    else expect(line).toMatch(/^save \d+%$/);
    await shot(page, `plans-${k.currency}`);
  });

  test(`the gifts in ${name}`, async ({ page, request }) => {
    const { authHeaders: headers } = await inApp(page, request, k);
    const { templates } = await (await request.get(`${BASE}/api/companions/templates`, { headers })).json();
    const { companion } = await (await request.post(`${BASE}/api/companions`, { headers, data: { templateId: templates[0].id } })).json();
    await page.route('**/api/billing/status', (r) => r.fulfill({ json: { hasSubscription: true, freeTierAvailable: true } }));
    await page.route('**/api/user/ai-consent', (r) => r.fulfill({ json: { granted: true } }));
    await page.route(`**/api/chat/${companion.id}/message`, (r) => r.fulfill({ status: 200, contentType: 'text/event-stream',
      body: `data: {"type":"chunk","text":"hey"}\n\ndata: ${JSON.stringify({ type: 'done', messageId: 'n1', content: 'hey', mediaUrl: null, mediaPending: false, shouldRequestTip: true })}\n\n` }));
    await page.goto(`${BASE}/my/chat/${companion.id}`);
    const gifts = async (where) => {
      const rows = new Set();
      for (const price of k.tips) {
        const box = page.getByRole('button', { name: price, exact: true }).locator('span');
        await box.scrollIntoViewIfNeeded();
        await fits(box);
        rows.add(Math.round((await box.boundingBox()).y));
      }
      expect(4 / rows.size).toBe(k.columns);
      await shot(page, `gifts-${where}-${k.currency}`);
    };
    await page.locator('textarea').fill('hello');
    await page.keyboard.press('Enter');
    await gifts('chat');
    await page.reload();
    await page.locator('header, div').getByText(companion.name, { exact: true }).first().click();
    await gifts('card');
  });
}
