process.env.NODE_ENV = 'test';

const { test, expect } = require('@playwright/test');
const crypto = require('crypto');
const { Pool } = require('pg');
const { BASE } = require('./helpers');

const TEST_DB_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';
const tokenFor = (id) => crypto.createHmac('sha256', process.env.UNSUBSCRIBE_SECRET || 'test-admin-token')
  .update(String(id)).digest('hex').slice(0, 24);

test.describe('Unsubscribe (card #926)', () => {
  let pool;
  const ids = [];

  async function newUser() {
    const email = `conativer+unsub${Date.now()}${Math.random().toString(36).slice(2, 8)}@gmail.com`;
    const { rows: [u] } = await pool.query(
      `INSERT INTO users (email, password_hash, birth_month, birth_year, terms_accepted, privacy_accepted)
       VALUES ($1, 'hash', 1, 1995, true, true) RETURNING id`, [email]);
    ids.push(u.id);
    return u.id;
  }
  const unsubscribed = async (id) =>
    (await pool.query('SELECT marketing_unsubscribed FROM users WHERE id = $1', [id])).rows[0].marketing_unsubscribed;

  test.beforeAll(() => { pool = new Pool({ connectionString: TEST_DB_URL }); });
  test.afterAll(async () => {
    for (const id of ids) await pool.query('DELETE FROM users WHERE id = $1', [id]);
    await pool.end();
  });

  test('the link and the one-click POST both unsubscribe', async ({ request }) => {
    for (const method of ['get', 'post']) {
      const id = await newUser();
      const url = `${BASE}/api/unsubscribe?uid=${id}&token=${tokenFor(id)}`;
      const res = await request[method](url, method === 'post' ? { form: { 'List-Unsubscribe': 'One-Click' } } : {});
      expect(res.status()).toBe(200);
      expect(await unsubscribed(id)).toBe(true);
    }
  });

  test('a wrong signature changes nothing', async ({ request }) => {
    const id = await newUser();
    const res = await request.post(`${BASE}/api/unsubscribe?uid=${id}&token=wrong`);
    expect(res.status()).toBe(400);
    expect(await unsubscribed(id)).toBeFalsy();
  });

  test('marketing letters carry the one-click headers only when switched on, account letters do not', async () => {
    const modulePath = require.resolve('../server/src/email');
    const saved = { fetch: global.fetch, key: process.env.RESEND_API_KEY, db: process.env.DATABASE_URL, flag: process.env.LIST_UNSUBSCRIBE_HEADER };
    const sent = [];
    process.env.RESEND_API_KEY = 'test-key';
    delete process.env.DATABASE_URL;
    delete process.env.LIST_UNSUBSCRIBE_HEADER;
    delete require.cache[modulePath];
    global.fetch = async (_url, opts) => { sent.push(JSON.parse(opts.body)); return { ok: true, json: async () => ({ id: 'x' }) }; };
    try {
      const email = require(modulePath);
      const to = 'someone@gmail.com';
      const id = '00000000-0000-0000-0000-000000000926';
      // Off by default: the relay would refuse the whole letter.
      await email.sendWelcomeDay0(to, 'A', id);
      expect(sent.pop().headers?.['List-Unsubscribe']).toBeUndefined();
      process.env.LIST_UNSUBSCRIBE_HEADER = '1';
      await email.sendAbandonedPaymentReminder(to, 'A', id);
      await email.sendWelcomeDay0(to, 'A', id);
      await email.sendWelcomeDay1(to, 'A', id);
      await email.sendWelcomeDay3(to, 'A', id);
      await email.sendCompanionEmail({ companionName: 'Lily', companionId: id, toEmail: to, messageContent: 'hi', conversationId: 1, userId: id, isReply: true });
      await email.sendVerificationEmail(to, 'tok');
      expect(sent).toHaveLength(6);
      for (const mail of sent.slice(0, 5)) {
        expect(mail.headers['List-Unsubscribe']).toBe(`<${email.unsubscribeLink(id)}>`);
        expect(mail.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
      }
      expect(sent[4].headers['Message-ID']).toBeTruthy();
      expect(sent[5].headers?.['List-Unsubscribe']).toBeUndefined();
    } finally {
      global.fetch = saved.fetch;
      for (const [name, value] of [['RESEND_API_KEY', saved.key], ['DATABASE_URL', saved.db], ['LIST_UNSUBSCRIBE_HEADER', saved.flag]]) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
      delete require.cache[modulePath];
    }
  });
});
