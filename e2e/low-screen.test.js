// A screen lower than its content (iPad window, small iPhone, open keyboard) scrolls from the very top (tracker #2174).
const { test, expect } = require('@playwright/test');
const { BASE } = require('./helpers');

const PATHS = ['/welcome', '/login', '/signup', '/forgot-password', '/reset-password', '/reset-password?token=x', '/verify-email?token=x'];

test('nothing of the sign-in screens is cut off above the scroll on a low screen', async ({ page }) => {
  test.setTimeout(120000);
  const cut = [];
  for (const path of PATHS) {
    await page.setViewportSize({ width: 375, height: 260 });
    await page.goto(`${BASE}/my${path}`);
    const box = page.locator('.app-scroll-region').first();
    await expect(box).toBeVisible();
    const low = await box.evaluate((el) => { el.scrollTop = 0; return Math.round(el.firstElementChild.getBoundingClientRect().top - el.getBoundingClientRect().top); });
    if (low < 0) cut.push(`${path}: ${low}`);
  }
  expect(cut).toEqual([]);

  // A short page on a tall screen still stands in the middle.
  await page.setViewportSize({ width: 375, height: 900 });
  await page.goto(`${BASE}/my/forgot-password`);
  const gap = await page.locator('.app-scroll-region').first().evaluate((el) => {
    const a = el.getBoundingClientRect(), b = el.firstElementChild.getBoundingClientRect();
    return Math.abs((b.top - a.top) - (a.bottom - b.bottom));
  });
  expect(gap).toBeLessThan(40);
});
