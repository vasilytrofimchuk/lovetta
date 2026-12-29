const { test, expect } = require('@playwright/test');
const { BASE } = require('./helpers');

test.describe('Visitor tracking', () => {
  test('POST /api/track-visitor accepts valid data', async ({ request }) => {
    const res = await request.post(`${BASE}/api/track-visitor`, {
      data: {
        sessionId: 'sess_test_' + Date.now() + '_abcdef123',
        page: '/',
        deviceType: 'Desktop',
        screenResolution: '1920x1080',
        language: 'en-US',
        timezone: 'America/New_York',
        referrer: null,
        utmSource: null,
        utmMedium: null,
        utmCampaign: null,
        gclid: null,
      },
    });
    expect(res.ok()).toBeTruthy();
    const data = await res.json();
    expect(data.ok).toBe(true);
  });

  test('ignores short session IDs', async ({ request }) => {
    const res = await request.post(`${BASE}/api/track-visitor`, {
      data: { sessionId: 'short' },
    });
    expect(res.ok()).toBeTruthy();
    const data = await res.json();
    expect(data.ok).toBe(true);
  });

  test('updates last_activity on repeat visit', async ({ request }) => {
    const sid = 'sess_repeat_' + Date.now() + '_xyz123456';

    // First visit
    await request.post(`${BASE}/api/track-visitor`, {
      data: { sessionId: sid, page: '/', deviceType: 'Desktop' },
    });

    // Repeat visit
    const res = await request.post(`${BASE}/api/track-visitor`, {
      data: { sessionId: sid, page: '/about' },
    });
    expect(res.ok()).toBeTruthy();
    const data = await res.json();
    expect(data.ok).toBe(true);
  });
});

test('the phones are told that chat links belong to the apps (#1577)', async ({ request }) => {
  const apple = await request.get(`${BASE}/.well-known/apple-app-site-association`);
  expect(apple.headers()['content-type']).toContain('application/json');
  expect((await apple.json()).applinks.details[0].appIDs).toEqual(['PM5QM5PWN4.ai.lovetta.app']);
  const android = await request.get(`${BASE}/.well-known/assetlinks.json`);
  expect((await android.json())[0].target.package_name).toBe('ai.lovetta.app');
});

test('every letter but the two browser pages links to a path the apps catch (#1577)', async () => {
  const fs = require('fs');
  const { chatPathFromLink } = await import('../web/src/lib/app-links.js');
  const at = (p) => chatPathFromLink(`https://lovetta.ai/my/chat/${p}?utm_source=email`);
  expect([at('open'), at('plans'), at('account'), at('nowhere')]).toEqual(['/', '/pricing', '/profile', null]);
  expect(at('060f1853-2e7d-4e5d-acec-9831dc8de14c')).toBe('/chat/060f1853-2e7d-4e5d-acec-9831dc8de14c');
  for (const file of ['email', 'apology-mail', 'holiday-mail']) {
    const links = fs.readFileSync(`${__dirname}/../server/src/${file}.js`, 'utf8').match(/\}\/my\/[a-z-]*/g) || [];
    expect(links.filter((l) => !/\/my\/(chat|verify-email|reset-password)$/.test(l))).toEqual([]);
  }
});
