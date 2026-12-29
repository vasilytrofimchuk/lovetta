/** Good news is green, a failure is red: "Email saved" used to show on red (tracker card #1832). */
const { test, expect } = require('@playwright/test');
const { BASE, createTestUser } = require('./helpers');

test('the saved email is confirmed in green, a refusal is red', async ({ page, request }) => {
  const user = await createTestUser(request);
  await page.addInitScript(([a, r]) => {
    localStorage.setItem('lovetta-token', a);
    localStorage.setItem('lovetta-refresh-token', r);
    localStorage.setItem('lovetta-plan-skipped', '1');
  }, [user.accessToken, user.refreshToken]);
  await page.goto(`${BASE}/my/add-email`);
  await page.getByPlaceholder('your@email.com').fill(`conativer+real_${Date.now()}@gmail.com`);
  await page.locator('form button[type=submit]').click();
  await expect(page.getByText('Email saved')).toHaveClass(/bg-emerald-/);

  await page.goto(`${BASE}/my/profile`);
  await page.route('**/api/auth/account', (r) => r.fulfill({ status: 500, json: { error: 'x' } }));
  await page.getByRole('button', { name: /delete account/i }).first().click();
  await page.getByRole('button', { name: /^Delete( permanently)?$/ }).last().click();
  await expect(page.getByText(/Failed to delete account/)).toHaveClass(/bg-red-/);
});
