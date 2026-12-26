// #1802: «Mature content» is on until he turns it off himself; saving anything else must not touch it.
const { test, expect } = require('@playwright/test');
const { Pool } = require('pg');
const { BASE, createTestUser } = require('./helpers');

test('the level falls only when he lowers it himself', async ({ request }) => {
  process.env.NODE_ENV = 'test';
  const { getUserExplicitPref } = require('../server/src/content-levels');
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test' });
  const user = await createTestUser(request);
  const headers = { Authorization: `Bearer ${user.accessToken || user.token}` };
  const url = `${BASE}/api/user/preferences`;
  const shown = async (extra = {}) => (await request.get(url, { headers: { ...headers, ...extra } })).json();
  const put = async (data) => expect((await request.put(url, { headers, data })).ok()).toBeTruthy();

  expect((await shown()).explicit_content).toBe(true);
  // A saved setting and a sent letter both create the row.
  await put({ notify_new_messages: false });
  await pool.query(
    `INSERT INTO user_preferences (user_id, notify_new_messages, last_notification_at) VALUES ($1, true, NOW())
     ON CONFLICT (user_id) DO UPDATE SET last_notification_at = NOW()`, [user.userId]);
  expect((await shown()).explicit_content).toBe(true);
  expect(await getUserExplicitPref(user.userId)).toBeNull();

  await put({ explicit_content: false });
  await put({ notify_new_messages: true });
  expect((await shown()).explicit_content).toBe(false);
  expect(await getUserExplicitPref(user.userId)).toBe(false);

  // Google Play allows only the mildest level: no switch there.
  expect((await shown({ 'X-Lovetta-Platform': 'android-native' })).mature_available).toBe(false);
  await pool.end();
});
