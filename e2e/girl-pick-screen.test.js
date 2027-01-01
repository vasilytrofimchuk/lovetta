/** The girl picker before the plans (tracker #1863): choose, filter, change your mind, skip. */
const { test, expect } = require('@playwright/test');
const { BASE, createTestUser } = require('./helpers');
const { insideTheApp } = require('./native-app');

test.use({ viewport: { width: 390, height: 844 } });
const plans = (page) => page.getByTestId('restore-purchases');

async function open(page, request, { onEvents = () => {} } = {}) {
  const user = await createTestUser(request);
  await insideTheApp(page, { 'lovetta-token': user.accessToken, 'lovetta-refresh-token': user.refreshToken });
  const his = { pick: 'first' };
  await page.route('**/api/billing/status', (r) => r.fulfill({ json: { hasSubscription: false, freeTierAvailable: false, taste: null, pickGirl: his.pick } }));
  await page.route('**/api/billing/ios/sync', (r) => r.fulfill({ json: { hasSubscription: false } }));
  await page.route('**/api/user/ai-consent', (r) => r.fulfill({ json: { granted: true } }));
  page.on('request', (q) => {
    if (q.url().endsWith('/api/companions') && q.method() === 'POST') his.pick = 'again';
    if (q.url().endsWith('/api/user/events')) onEvents(q.postDataJSON());
  });
  await page.goto(`${BASE}/my/`);
  await expect(page.getByTestId('companion-create-page')).toBeVisible();
  return his;
}

test('«Skip» leads to the plans, and the choice is one tap away', async ({ page, request }) => {
  await open(page, request);
  await page.getByTestId('girl-pick-skip').click();
  await expect(plans(page)).toBeVisible();
  await page.reload();
  await expect(plans(page)).toBeVisible();
  await page.getByTestId('choose-another-girl').click();
  await expect(page.getByTestId('companion-create-page')).toBeVisible();
});

test('the first screen is the girls: photos, clips only on the visible cards, the other ways below', async ({ page, request }) => {
  await open(page, request);
  const cards = page.getByTestId('girl-card');
  await expect(cards.first()).toBeVisible();
  const total = await cards.count();
  expect(total).toBeGreaterThan(8);
  await expect(cards.first().locator('img')).toBeVisible();
  await expect(cards.nth(1).locator('video')).toHaveCount(1);
  expect(await page.locator('[data-testid=girl-card] video').count()).toBeLessThan(total);
  await cards.last().scrollIntoViewIfNeeded();
  await expect(cards.first().locator('video')).toHaveCount(0);
  for (const name of ['Surprise Me', 'Be the Creator', 'Skip']) await expect(page.getByRole('button', { name })).toBeInViewport();
  await cards.last().click();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(cards.first()).toBeAttached();
});

test('the plans address opened first still starts with choosing a girl', async ({ page, request }) => {
  await open(page, request);
  await page.goto(`${BASE}/my/pricing?onboarding=1`);
  await expect(page.getByTestId('companion-create-page')).toBeVisible();
});

test('a girl of his own: the look filters work, then the plans; every step is sent', async ({ page, request }) => {
  test.setTimeout(120000);
  const steps = [];
  await open(page, request, { onEvents: (b) => steps.push(...(b.events || [b])) });
  await page.getByText('Be the Creator').click();
  const looks = page.locator('.aspect-square.rounded-full.border-2');
  await expect(looks.first()).toBeVisible();
  for (const row of ['Skin', 'Age']) await expect(page.getByText(row, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Dark', exact: true }).click();
  await page.getByRole('button', { name: '40-50', exact: true }).click();
  await page.getByRole('button', { name: 'Red', exact: true }).click();
  await page.getByRole('button', { name: 'Anime', exact: true }).click();
  await expect(page.getByTestId('looks-empty')).toBeVisible();
  await page.getByRole('button', { name: 'Show everyone' }).click();
  await looks.nth(1).click();
  await page.mouse.click(5, 5); // her moving portrait closes on a tap beside it
  await page.getByPlaceholder('Give her a name...').fill('Marta');
  await page.locator('textarea').fill('A witty barista, 27, who loves late-night talks about films.');
  await page.getByTestId('companion-create-page').locator('button.w-full.bg-brand-accent').last().click();
  await page.getByTestId('companion-create-page').locator('button.w-full.bg-brand-accent').last().click();
  await expect(plans(page)).toBeVisible();
  await expect(page.getByText('Marta').first()).toBeVisible();
  const types = () => new Set(steps.map((s) => s.type));
  await expect.poll(() => ['girl_picker_step', 'girl_filter', 'girl_look_picked', 'girl_picked'].filter((t) => !types().has(t)), { timeout: 15000 }).toEqual([]);
});
