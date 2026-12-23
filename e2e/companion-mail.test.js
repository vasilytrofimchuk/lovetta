const { test, expect } = require('@playwright/test');
const { isAutomatedMail } = require('../server/src/email');

test('auto-replies are not answered, a person is', () => {
  expect(isAutomatedMail({ from: 'a@b.com', subject: 'Re: hey', headers: {} })).toBe(false);
  expect(isAutomatedMail({ from: 'a@b.com', subject: 'Automatic reply: hey' })).toBe(true);
  expect(isAutomatedMail({ from: 'a@b.com', subject: 'hey', headers: { 'Auto-Submitted': 'auto-replied' } })).toBe(true);
  expect(isAutomatedMail({ from: 'No Reply <noreply@shop.com>', subject: 'hey' })).toBe(true);
});
