const { test, expect } = require('@playwright/test');
const { BASE } = require('./helpers');
const { paidFeatureAccess } = require('../server/src/access-gate');
const { isDisposableEmail, DISPOSABLE_EMAIL_ERROR } = require('../server/src/disposable-email');

// Card #538: a fresh account without a subscription got AI replies and pictures through «send a photo»,
// voice and «imagine her personality»; a script made 38 mailinator accounts to probe it.
// (In NODE_ENV=test isSubscriptionActive() is always true, so the decision is checked with stubs.)

function stubs({ active, access }) {
  const logged = [];
  return {
    logged,
    deps: {
      getUserSubscription: async () => (active ? { status: 'active' } : null),
      isSubscriptionActive: (sub) => Boolean(sub),
      checkAccess: async (_id, isActive) => (isActive ? { blocked: false, reason: null, code: null } : access),
      logEvent: (...a) => logged.push(a),
    },
  };
}

test.describe('Paid AI features need the same access as a message', () => {
  test('no subscription, hard paywall — refused with the paywall code and logged', async () => {
    const { deps, logged } = stubs({ active: false, access: { blocked: true, reason: 'hard_paywall', code: 'subscription_required' } });
    const r = await paidFeatureAccess('u1', 'tts', deps);
    expect(r).toMatchObject({ blocked: true, code: 'subscription_required' });
    expect(logged[0][2]).toEqual({ source: 'tts', reason: 'hard_paywall' });
  });

  test('subscribed — allowed, nothing logged', async () => {
    const { deps, logged } = stubs({ active: true, access: { blocked: true, reason: 'hard_paywall', code: 'subscription_required' } });
    expect((await paidFeatureAccess('u1', 'stt', deps)).blocked).toBe(false);
    expect(logged).toEqual([]);
  });

  test('grandfathered free user within the caps — allowed', async () => {
    const { deps } = stubs({ active: false, access: { blocked: false, reason: null, code: null } });
    expect((await paidFeatureAccess('u1', 'imagine_personality', deps)).blocked).toBe(false);
  });
});

test.describe('Disposable email at sign-up', () => {
  test('throwaway inboxes and their subdomains are recognised; real ones are not', () => {
    for (const e of ['pt_poc_ihgoblls@mailinator.com', 'x@MAILINATOR.COM', 'a@sub.yopmail.com', 'b@guerrillamail.com']) {
      expect(isDisposableEmail(e), e).toBe(true);
    }
    for (const e of ['conativer+t@gmail.com', 'a@icloud.com', 'a@notmailinator.co', 'a@mymailinator.com', 'bad']) {
      expect(isDisposableEmail(e), e).toBe(false);
    }
  });

  test('sign-up with a mailinator address is refused with a clear message', async ({ request }) => {
    const res = await request.post(`${BASE}/api/auth/signup`, {
      data: {
        email: `probe${Date.now()}@mailinator.com`, password: 'Test1234!', birthMonth: 6, birthYear: 1995,
        termsAccepted: true, privacyAccepted: true, aiConsentAccepted: true,
      },
    });
    expect(res.status()).toBe(400);
    expect((await res.json()).error).toBe(DISPOSABLE_EMAIL_ERROR);
  });
});
