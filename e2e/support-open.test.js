const { test, expect } = require('@playwright/test');
const { BASE, createTestUser } = require('./helpers');

// Cards #1572, #1579: the team writes first to someone who hit a bug.
const tracker = { 'X-Tracker-Token': 'test-tracker-token' };

test('support-open refuses a caller without the tracker token', async ({ request }) => {
  const res = await request.post(`${BASE}/api/support-open`, { data: { userId: '00000000-0000-0000-0000-000000000000' } });
  expect(res.status()).toBe(401);
});

test('support-open does not know a missing person or chat', async ({ request }) => {
  const post = (data) => request.post(`${BASE}/api/support-open`, { headers: tracker, data });
  expect((await post({ userId: '00000000-0000-0000-0000-000000000000' })).status()).toBe(404);
  expect((await post({ chatId: '999999999' })).status()).toBe(404);
});

test('the team can write first and the user sees it', async ({ request }) => {
  const u = await createTestUser(request);
  const post = async (path, data) => (await request.post(`${BASE}/api/${path}`, { headers: tracker, data })).json();
  const { chatId, email } = await post('support-open', { userId: u.userId });
  expect(email).toContain('@gmail.com');
  await post('support-reply-webhook', { chatId, content: 'Fixed!' });
  const state = await post('support-open', { chatId });
  expect(state).toMatchObject({ chatId, unread: 1 });
  expect(Date.parse(state.lastSeenAt)).toBeGreaterThan(0);
  // A first letter carries a working unsubscribe link; after it the app says «no letters»
  expect(state.unsubscribed).toBe(false);
  const link = new URL(state.mailHeaders['List-Unsubscribe'].slice(1, -1));
  expect((await request.post(`${BASE}${link.pathname}${link.search}`)).status()).toBe(200);
  expect((await post('support-open', { chatId })).unsubscribed).toBe(true);
  const unread = await (await request.get(`${BASE}/api/support/unread`, { headers: { Authorization: `Bearer ${u.accessToken}` } })).json();
  expect(unread.count).toBe(1);
});
