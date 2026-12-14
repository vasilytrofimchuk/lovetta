const { test, expect } = require('@playwright/test');
const { BASE } = require('./helpers');
const { checkEmailShape, allowVerificationMail } = require('../server/src/email-check');

const BODY = { password: 'TestPassword123!', birthMonth: 6, birthYear: 1995, termsAccepted: true, privacyAccepted: true, aiConsentAccepted: true };

test.describe('Email shape check (tracker #972)', () => {
  test('typo domain gets a suggestion', () => {
    const r = checkEmailShape('anna.smith@gmial.com');
    expect(r.ok).toBe(false);
    expect(r.suggestion).toBe('anna.smith@gmail.com');
  });
  test('gmail names that cannot exist are refused', () => {
    for (const e of ['nani@gmail.com', 'ayaz@gmail.com', 'a..bcdef@gmail.com', 'bad_name1@gmail.com']) expect(checkEmailShape(e).ok).toBe(false);
    for (const e of ['annasmith@gmail.com', 'anna.smith+x@gmail.com', 'ab@icloud.com']) expect(checkEmailShape(e).ok).toBe(true);
  });
  test('verification mail is capped per address', () => {
    const e = `cap_${Date.now()}@x.org`;
    expect([1, 2, 3, 4].map(() => allowVerificationMail(e))).toEqual([true, true, true, false]);
  });
  test('signup with a typo domain is refused with a hint and creates no account', async ({ request }) => {
    const email = `invented${Date.now()}@gmial.com`;
    const res = await request.post(`${BASE}/api/auth/signup`, { data: { email, ...BODY } });
    expect(res.status()).toBe(400);
    const j = await res.json();
    expect(j.suggestion).toBe(email.replace('gmial', 'gmail'));
    const login = await request.post(`${BASE}/api/auth/login`, { data: { email, password: BODY.password } });
    expect(login.status()).toBe(401);
  });
  test('signup with an impossible gmail name is refused', async ({ request }) => {
    const res = await request.post(`${BASE}/api/auth/signup`, { data: { email: 'nani@gmail.com', ...BODY } });
    expect(res.status()).toBe(400);
  });
  test('change-email fixes the address of a logged-in user', async ({ request }) => {
    const ts = Date.now();
    const email = `conativer+chg_${ts}@gmail.com`;
    const s = await request.post(`${BASE}/api/auth/signup`, { data: { email, ...BODY } });
    expect(s.status()).toBe(201);
    const { accessToken } = await s.json();
    const h = { Authorization: `Bearer ${accessToken}` };
    const bad = await request.post(`${BASE}/api/auth/change-email`, { headers: h, data: { email: 'zzzzzzz@gmial.com' } });
    expect(bad.status()).toBe(400);
    expect((await bad.json()).suggestion).toBe('zzzzzzz@gmail.com');
    const ok = await request.post(`${BASE}/api/auth/change-email`, { headers: h, data: { email: `conativer+chg2_${ts}@gmail.com` } });
    expect(ok.status()).toBe(200);
    const me = await (await request.get(`${BASE}/api/auth/me`, { headers: h })).json();
    expect(me.user.email).toBe(`conativer+chg2_${ts}@gmail.com`);
    expect(me.user.email_undeliverable).toBe(false);
  });
});
