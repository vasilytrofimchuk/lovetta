// An answer lost to a deploy or a broken connection (tracker #2134): the app asks again by itself, his line is stored
// once, answered once, and a free message is not spent twice.
process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';
const { test, expect } = require('@playwright/test');
const { getPool } = require('../server/src/db');
const { claimAnswer } = require('../server/src/resend');
const tasteTest = require('../server/src/taste');
const { BASE, createTestUser } = require('./helpers');
const { insideTheApp } = require('./native-app');

const pool = getPool();
let at = 0;

async function openTalk(request) {
  const user = await createTestUser(request);
  const headers = user.authHeaders;
  const { templates } = await (await request.get(`${BASE}/api/companions/templates`, { headers })).json();
  const { companion } = await (await request.post(`${BASE}/api/companions`, { headers, data: { templateId: templates[0].id } })).json();
  const { conversation } = await (await request.get(`${BASE}/api/chat/${companion.id}`, { headers })).json();
  await pool.query('DELETE FROM messages WHERE conversation_id = $1', [conversation.id]);
  const say = async (role, content) => (await pool.query(
    'INSERT INTO messages (conversation_id, role, content, created_at) VALUES ($1, $2, $3, NOW() + make_interval(secs => $4)) RETURNING id',
    [conversation.id, role, content, ++at])).rows[0].id;
  const roles = async () => (await pool.query('SELECT role FROM messages WHERE conversation_id = $1 ORDER BY created_at', [conversation.id])).rows.map((r) => r.role);
  return { user, girl: companion.id, id: conversation.id, say, roles };
}

async function openChat(page, t) {
  await insideTheApp(page, { 'lovetta-token': t.user.accessToken, 'lovetta-refresh-token': t.user.refreshToken });
  await page.route('**/api/billing/status', (r) => r.fulfill({ json: { hasSubscription: true, freeTierAvailable: false, taste: null } }));
  await page.route('**/api/user/ai-consent', (r) => r.fulfill({ json: { granted: true } }));
  await page.route('**/api/billing/ios/sync', (r) => r.fulfill({ json: { hasSubscription: true } }));
  await page.goto(`${BASE}/my/chat/${t.girl}`);
}
async function write(page, text) {
  await expect(page.locator('textarea')).toBeEnabled();
  await page.locator('textarea').fill(text);
  await page.keyboard.press('Enter');
}
const sse = (...events) => ({ status: 200, contentType: 'text/event-stream', body: events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') });

test('a line sent again is stored once and never answered twice', async ({ request }) => {
  const t = await openTalk(request);
  const claim = async (after) => {
    const r = await claimAnswer(pool, { table: 'messages', where: 'conversation_id = $1', params: [t.id] }, 'miss me?', after);
    r.release();
    return { stored: r.stored, answered: r.answered };
  };
  const first = await t.say('assistant', 'Hi you.');
  expect(await claim(first)).toEqual({ stored: false, answered: false }); // never reached the server
  await t.say('user', 'miss me?');
  expect(await claim(first)).toEqual({ stored: true, answered: false }); // stored, the answer was not written
  expect(await claim(undefined)).toEqual({ stored: false, answered: false }); // an app that does not ask again
  const second = await t.say('assistant', 'Every hour.');
  expect(await claim(first)).toEqual({ stored: true, answered: true });
  expect(await claim(second)).toEqual({ stored: false, answered: false }); // the same words as a new line
});

test('the message of a lost answer keeps its number and is not taken again', async ({ request }) => {
  const t = await openTalk(request);
  await pool.query(`INSERT INTO taste_test (user_id, companion_id, variant, used) VALUES ($1, $2, 'taste', 2)
    ON CONFLICT (user_id) DO UPDATE SET companion_id = $2, variant = 'taste', used = 2`, [t.user.userId, t.girl]);
  const { rows: [was] } = await pool.query('SELECT used FROM taste_test WHERE user_id = $1', [t.user.userId]);
  const n = await tasteTest.sameMessage(pool, t.user.userId, t.girl);
  expect([null, 2]).toContain(n); // null: the taste is switched off
  const { rows: [now] } = await pool.query('SELECT used FROM taste_test WHERE user_id = $1', [t.user.userId]);
  expect(now.used).toBe(was.used);
});

test('the app asks again by itself and shows one line and one answer', async ({ page, request }) => {
  test.setTimeout(120000);
  const t = await openTalk(request);
  const last = await t.say('assistant', 'Hi you.');
  const bodies = [];
  await page.route(`**/api/chat/${t.girl}/message`, (r) => {
    bodies.push(r.request().postDataJSON());
    if (bodies.length === 1) return r.fulfill(sse({ type: 'chunk', text: 'Eve' })); // cut off in the middle
    if (bodies.length === 2) return r.fulfill({ status: 502, body: '' }); // the server is being replaced
    return r.fulfill(sse({ type: 'chunk', text: 'Every hour.' }, { type: 'done', messageId: 990001, content: 'Every hour.' }));
  });
  await openChat(page, t);
  await write(page, 'miss me?');
  await expect(page.getByText('Trying again')).toBeVisible();
  await expect(page.getByText('Every hour.')).toHaveCount(1, { timeout: 20000 });
  await expect(page.getByText('miss me?')).toHaveCount(1);
  await expect(page.getByText('Trying again')).toHaveCount(0);
  expect(bodies.map((b) => (b.resendAfter === undefined ? 'first' : String(b.resendAfter)))).toEqual(['first', String(last), String(last)]);
  await expect(page.locator('textarea')).toBeEnabled();
});

test('an answer written while the connection was down is taken from the conversation', async ({ page, request }) => {
  const t = await openTalk(request);
  await request.post(`${BASE}/api/user/ai-consent`, { headers: t.user.authHeaders, data: { granted: true } });
  await t.say('assistant', 'Hi you.');
  let tries = 0;
  await page.route(`**/api/chat/${t.girl}/message`, async (r) => {
    if (++tries > 1) return r.continue(); // the real server: it is answered already
    await t.say('user', 'miss me?');
    await t.say('assistant', 'Every hour.');
    return r.abort('connectionreset');
  });
  await openChat(page, t);
  await write(page, 'miss me?');
  await expect(page.getByText('Every hour.')).toHaveCount(1, { timeout: 15000 });
  await expect(page.getByText('miss me?')).toHaveCount(1);
  await expect(page.getByText('Trying again')).toHaveCount(0);
  expect(await t.roles()).toEqual(['assistant', 'user', 'assistant']);
});
