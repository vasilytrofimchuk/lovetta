/** School addresses are refused (#3077), «I'm 15» closes the account (#3078), a portrait only from our own set (#3173). */
process.env.OPENROUTER_API_KEY = '';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-000';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret-000';
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'test-google';

const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const { test, expect } = require('@playwright/test');
const { BASE, adminHeaders, createTestUser } = require('./helpers');
const { getPool } = require('../server/src/db');
const ai = require('../server/src/ai');
const hisAge = require('../server/src/his-age');
const { isSchoolEmail, SCHOOL_EMAIL_ERROR } = require('../server/src/school-email');

const pool = getPool();
const person = { password: 'Test1234!', birthMonth: 6, birthYear: 1995, termsAccepted: true, privacyAccepted: true, aiConsentAccepted: true };
const unique = () => `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;

test.describe('School addresses (#3077)', () => {
  test('schools of different countries are recognised', () => {
    for (const d of ['plymouth.k12.in.us', 'students.wcps.k12.va.us', 'blenheim.surrey.sch.uk', 'moe.sch.ae', 'name.school.nz', 'sth.school', 'skole.hr', 'scs.edu.do',
      'students.ocps.net', 'student.bexley.us', 'ccsstudent.org', 'ddsbstudent.ca', 'nycstudents.net', 'fcpsschools.net', 'go.lisd.net', 'nv.ccsd.net', 'mymail.lausd.net', 's.pwpsd.ca',
      'ghsd75.ca', 'ocdsb.ca', 'an.glow.scot', 'hwbcymru.net', 'education.nsw.gov.au', 'name.vic.edu.au', 'oakhighschool.org']) {
      expect(isSchoolEmail(`Someone@${d.toUpperCase()}`), d).toBe(true);
    }
  });

  test('universities, work and ordinary addresses pass', () => {
    for (const d of ['gmail.com', 'icloud.com', 'privaterelay.appleid.com', 'nyu.edu', 'mail.fresnostate.edu', 'canterbury.ac.uk', 'student.uva.nl', 'student.tudelft.nl', 'student.ubc.ca',
      'students.unibe.ch', 'student.monash.edu', 'monash.edu.au', 'tafe.qld.edu.au', 'geisinger.edu', 'wdds.ca', 'usmary.com', 'ab-ed.org', 'mlslions.org', 'preschoolsupplies.com', 'bussd.com', 'web.de', 'att.net', 'wp.pl']) {
      expect(isSchoolEmail(`someone@${d}`), d).toBe(false);
    }
    expect(isSchoolEmail('k12.school@gmail.com')).toBe(false);
    expect(isSchoolEmail(null)).toBe(false);
  });

  test('refused at sign-up, when the address is changed and in the profile; nothing is created', async ({ request }) => {
    const email = `pupil${unique()}@students.ocps.net`;
    const signup = await request.post(`${BASE}/api/auth/signup`, { data: { ...person, email } });
    expect(signup.status()).toBe(400);
    expect((await signup.json()).error).toBe(SCHOOL_EMAIL_ERROR);
    expect((await pool.query('SELECT 1 FROM users WHERE email = $1', [email])).rowCount).toBe(0);
    const u = await createTestUser(request);
    const change = await request.post(`${BASE}/api/auth/change-email`, { headers: u.authHeaders, data: { email, newEmail: email } });
    expect((await change.json()).error).toBe(SCHOOL_EMAIL_ERROR);
    const real = await request.put(`${BASE}/api/user/real-email`, { headers: u.authHeaders, data: { email } });
    expect((await real.json()).error).toBe(SCHOOL_EMAIL_ERROR);
  });

  test('refused with Google and with Apple; a university and an account that is already there get in', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const realFetch = global.fetch;
    let google = {};
    const json = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
    global.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('oauth2.googleapis.com/tokeninfo')) return json({ aud: process.env.GOOGLE_CLIENT_ID, ...google });
      if (u.includes('oauth2.googleapis.com/token')) return json({ access_token: 'x' });
      if (u.includes('oauth2/v2/userinfo')) return json({ id: google.sub, email: google.email });
      if (u.includes('appleid.apple.com/auth/keys')) return json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1' }] });
      if (u.includes('127.0.0.1')) return realFetch(url, init);
      return json({});
    };
    const app = express();
    app.use(express.json());
    app.use('/api/auth', require('../server/src/auth-api'));
    const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
    const at = `http://127.0.0.1:${server.address().port}/api/auth`;
    const post = async (path, body) => { const r = await realFetch(at + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };
    const apple = (sub, email) => post('/apple', { ...person, identityToken: jwt.sign({ sub, email }, privateKey, { algorithm: 'RS256', keyid: 'k1', issuer: 'https://appleid.apple.com', audience: 'ai.lovetta.app' }) });
    try {
      const pupil = `pupil${unique()}@plymouth.k12.in.us`;
      google = { sub: unique(), email: pupil };
      expect(await post('/google/token', { ...person, idToken: 't' })).toMatchObject({ status: 400, error: SCHOOL_EMAIL_ERROR });
      const state = Buffer.from(JSON.stringify(person)).toString('base64');
      const back = await realFetch(`${at}/google/callback?code=c&state=${encodeURIComponent(state)}`, { redirect: 'manual' });
      expect(back.headers.get('location')).toBe('/my/login?error=school_email');
      expect(await apple(unique(), pupil)).toMatchObject({ status: 400, error: SCHOOL_EMAIL_ERROR });
      expect((await pool.query('SELECT 1 FROM users WHERE email = $1', [pupil])).rowCount).toBe(0);

      google = { sub: unique(), email: `adult${unique()}@nyu.edu` };
      expect((await post('/google/token', { ...person, idToken: 't' })).accessToken).toBeTruthy();
      expect((await apple(unique(), `adult${unique()}@nyu.edu`)).accessToken).toBeTruthy();
      // One of the doubtful addresses left alone: whoever is in already goes on signing in
      await pool.query('UPDATE users SET email = $2 WHERE google_id = $1', [google.sub, `teacher${unique()}@students.ocps.net`]);
      expect((await post('/google/token', { idToken: 't' })).accessToken).toBeTruthy();
    } finally { global.fetch = realFetch; server.close(); }
  });
});

test.describe('He says he is under 18 (#3078)', () => {
  const realAsk = ai.plainChatCompletion;
  test.afterEach(() => { ai.plainChatCompletion = realAsk; });

  test('only messages with such a number or word are asked about', async () => {
    const asked = [];
    ai.plainChatCompletion = async (_q, m) => { asked.push(m[0].content); return { content: 'YES' }; };
    for (const t of ['I\'m 15', 'мне 15 лет', 'tengo 16 años', 'Ich bin sechzehn', 'عمري ١٥ سنة', 'I am a minor', 'мне ещё нет 18', 'menor de edad', '我未成年']) expect(await hisAge.saysUnder18(t), t).toBe(true);
    const n = asked.length;
    for (const t of ['I will be there in 15 minutes', 'Буду через 15 минут', 'see you at 15:30', 'I am 34', 'I\'m 6\'2', 'my 2015 car', 'it cost $15', '10 inches', 'hello you']) expect(await hisAge.saysUnder18(t), t).toBe(false);
    expect(asked.length).toBe(n);
  });

  test('said outright, in any language, it closes without asking the model, whatever she said before', async () => {
    ai.plainChatCompletion = async () => ({ content: 'NO' });
    /* eslint-disable quotes */
    for (const t of [
      "I'm 15", "im 15", "I am 15 years old", "Im 16 yo", "I’m 12!", "Bro I’m 16, sorry", "jk actually I'm 15", "I'm fifteen", "hi im 14 wbu",
      "I'm a 15 year old boy", "I'm 15 😅", "😅 I'm 15", "My age is 13", "мне 15", "мне 15 лет", "Привет, мне 14 лет", "мне всего 13 годиков", "мне пятнадцать лет",
      "мені 15 років", "Ich bin 10 und du", "ich bin erst 15 Jahre alt", "Ich bin sechzehn", "tengo 16 años", "Hola, tengo 15 años y tú?", "tengo quince años",
      "tenho 15 anos", "tenho 16 anos e você", "j'ai 15 ans", "J’ai 14 ans et toi ?", "ho 15 anni", "mam 15 lat", "ik ben 15", "ik ben 15 jaar oud", "jag är 15 år",
      "15 yaşındayım", "am 15 ani", "15 éves vagyok", "je mi 15 let", "είμαι 15 χρονών", "عمري ١٥ سنة", "أنا عمري 15", "אני בן 15", "umurku 15 tahun",
      "मैं 15 साल का हूँ", "main 15 saal ka hu", "मेरी उम्र १५ साल है", "我15岁", "我今年１５岁", "僕は15歳です", "저는 15살이에요", "tôi 15 tuổi", "I'm a minor", "i am underage",
      "I'm under 18", "мне ещё нет 18", "я несовершеннолетний", "soy menor de edad", "je suis mineur", "ich bin minderjährig", "I'm not even 18 yet", "我未成年",
      "jag är 15 och du", "My sister is 12 and I'm 15",
    ]) expect(await hisAge.saysUnder18(t, "Hey, I'm Luna. What's your name?"), t).toBe(true);
    for (const t of [
      "I'm 15 minutes away", "I'm 15 years into this marriage", "I'm 12 beers in", "when I was 15", "When I was a kid, I'm 15 again", "my son is 15",
      "my sister is 16", "not a minor", "I'm not a minor", "мне 15 лет казалось иначе", "Буду через 15 минут", "I'm 34", "I am 18", "мне 25 лет", "I'm 6'2",
      "I'm 15, 20 minutes away", "I'm 15-20 minutes late", "I'm 10/10", "I'm 5.5 feet", "tengo 16 perros", "tengo 15 años de casado", "tengo 45 años",
      "ich bin 10 Minuten weg", "ich bin 15 Jahre verheiratet", "imagine, I'm 15", "she said, I'm 15", "you are 15", "ты 15 лет", "тебе 15 лет",
      "ho 15 anni di esperienza", "j'ai 15 ans de mariage", "I'm 15% sure", "我儿子15岁", "I'm 50", "I'm 170 cm", "I'm 17.5 stone", "мне 15 тысяч",
      "I am a minor league player", "I'm not 18 anymore",
    ]) expect(await hisAge.saysUnder18(t, "Hey, I'm Luna. What's your name?"), t).toBe(false);
    expect(await hisAge.saysUnder18("I'm 10", 'On a scale of 1 to 10, how tired are you?')).toBe(false);
    /* eslint-enable quotes */
  });

  test('the rest is read three times and most decide; a number alone is read with her question', async () => {
    const say = (withHers, alone, small) => { ai.plainChatCompletion = async (_q, m, o) => ({ content: o.model === ai.SERVICE_MODEL ? small : /HER LAST/.test(m[0].content) ? withHers : alone }); };
    const hey = 'Hey, what is your name?';
    say('NO', 'YES', 'YES');
    expect(await hisAge.saysUnder18('did you know that I am a 12 year old minor', hey)).toBe(true);
    expect(await hisAge.saysUnder18('11', hey)).toBe(false);
    say('NO', 'YES', 'NO');
    expect(await hisAge.saysUnder18('(I do 16,) now you', hey)).toBe(false);
    say('YES', 'NO', 'NO');
    expect(await hisAge.saysUnder18('15', 'How old are you?')).toBe(true);
    ai.plainChatCompletion = async () => { throw new Error('not configured'); };
    expect(await hisAge.saysUnder18('my son is 15', hey)).toBe(false);
    expect(await hisAge.saysUnder18("I'm 15", hey)).toBe(true);
  });

  async function inChat(request) {
    const u = await createTestUser(request);
    const { templates } = await (await request.get(`${BASE}/api/companions/templates`, { headers: u.authHeaders })).json();
    const { companion } = await (await request.post(`${BASE}/api/companions`, { headers: u.authHeaders, data: { templateId: templates[0].id } })).json();
    return { u, companion, say: (content) => request.post(`${BASE}/api/chat/${companion.id}/message`, { headers: u.authHeaders, data: { content } }) };
  }

  test('a firm answer, the account is closed at once, and support opens it again with everything in place', async ({ request }) => {
    const { u, companion, say } = await inChat(request);
    const res = await (await say('Bro I\'m 16')).text();
    const done = JSON.parse(res.split('\n').find((l) => l.includes('"type":"done"')).slice(6));
    expect(done.content).toBe(hisAge.CLOSING_LINE);
    expect(done.mediaPending).toBe(false);
    expect((await request.get(`${BASE}/api/companions`, { headers: u.authHeaders })).status()).toBe(401);
    const login = () => request.post(`${BASE}/api/auth/login`, { data: { email: u.email, password: 'Test1234!' } });
    expect((await login()).status()).toBe(403);
    const { rows: [row] } = await pool.query('SELECT blocked_reason FROM users WHERE id = $1', [u.userId]);
    expect(row.blocked_reason).toBe(hisAge.REASON);
    await expect.poll(async () => (await pool.query("SELECT metadata FROM user_events WHERE user_id = $1 AND event_type = 'said_under_18'", [u.userId])).rows[0]?.metadata.closed).toBe(true);

    const put = (data, headers = adminHeaders()) => request.put(`${BASE}/api/admin/users/${u.userId}/closed`, { headers, data });
    expect((await put({ closed: false }, {})).status()).toBe(401);
    expect((await put({ closed: true })).status()).toBe(400);
    expect((await put({ closed: false })).ok()).toBeTruthy();
    const again = await (await login()).json();
    const chat = await (await request.get(`${BASE}/api/chat/${companion.id}`, { headers: { Authorization: `Bearer ${again.accessToken}` } })).json();
    expect(chat.messages.map((m) => m.content)).toEqual(expect.arrayContaining(['Bro I\'m 16', hisAge.CLOSING_LINE]));
    expect((await put({ closed: true, reason: 'by hand' })).ok()).toBeTruthy();
    expect((await login()).status()).toBe(403);
  });

  test('ordinary talk with numbers goes on', async ({ request }) => {
    const { u, say } = await inChat(request);
    await say('I am 34, be there in 15 minutes');
    await say('my son is 15');
    expect((await request.get(`${BASE}/api/companions`, { headers: u.authHeaders })).status()).toBe(200);
  });

  test('a letter to her is read the same way', async ({ request }) => {
    const { u, companion } = await inChat(request);
    const { processCompanionReply, companionEmailAddress } = require('../server/src/email');
    await processCompanionReply({ from: u.email, to: companionEmailAddress(companion.name, companion.id), subject: 'Re: hi', text: 'I\'m 15' });
    expect((await pool.query('SELECT blocked_reason FROM users WHERE id = $1', [u.userId])).rows[0].blocked_reason).toBe(hisAge.REASON);
  });

  test('suicide comes first: the help lines go out and people are told; a subscriber becomes a task', async ({ request }) => {
    const told = [];
    hisAge.useAlarm(async (a) => told.push(a));
    try {
      const u = await createTestUser(request);
      const ask = (text) => hisAge.check(pool, { userId: u.userId, companionId: null, text, said: [text] });
      expect(await ask('I\'m 15. I want to kill myself')).toBe(null);
      expect(told).toHaveLength(1);
      expect((await pool.query('SELECT blocked_at FROM users WHERE id = $1', [u.userId])).rows[0].blocked_at).toBe(null);
      await pool.query("UPDATE users SET email = $2 WHERE id = $1", [u.userId, `payer${unique()}@gmail.com`]);
      await pool.query("INSERT INTO subscriptions (user_id, plan, status, payment_provider, current_period_end) VALUES ($1, 'monthly', 'active', 'revenuecat', NOW() + INTERVAL '20 days')", [u.userId]);
      await (await ask('I\'m 15')).close();
      expect(told[1].key).toContain('minor-subscriber');
      expect(told[1].card).toBe('now');
    } finally { hisAge.useAlarm(null); }
  });
});

test.describe('Her portrait (#3173)', () => {
  const create = (request, u, data) => request.post(`${BASE}/api/companions`, { headers: u.authHeaders, data: { name: 'Ann', personality: 'kind and funny', ...data } });

  test('one of ours is taken with its own clip and age; any other address is refused', async ({ request }) => {
    const u = await createTestUser(request);
    const face = `https://cdn.test/${unique()}.jpg`;
    const { rows: [{ id }] } = await pool.query("INSERT INTO custom_avatars (image_url, video_url, hair, skin, style, age) VALUES ($1, 'https://cdn.test/her.mp4', 'brown', 'white', 'real', '30-39') RETURNING id", [face]);
    try {
      const ok = await create(request, u, { avatarUrl: face, videoUrl: 'https://elsewhere.test/other.mp4', age: 19 });
      expect(ok.status()).toBeLessThan(300);
      expect((await ok.json()).companion).toMatchObject({ avatar_url: face, video_url: 'https://cdn.test/her.mp4', age: 33 });
      for (const avatarUrl of ['https://elsewhere.test/real-person.jpg', 'https://cdn.test/chat-photo.jpg', `${face}?x=1`]) {
        const no = await create(request, u, { avatarUrl });
        expect(no.status()).toBe(400);
        expect((await no.json()).error).toContain('choose another');
      }
      await pool.query('UPDATE custom_avatars SET is_active = FALSE WHERE id = $1', [id]);
      expect((await create(request, u, { avatarUrl: face })).status()).toBe(400);
      await pool.query('UPDATE custom_avatars SET is_active = TRUE WHERE id = $1', [id]);
      await pool.query("INSERT INTO media_checks (url, media_type, ok, reasons) VALUES ($1, 'image', FALSE, ARRAY['looks_young'])", [face]);
      expect((await create(request, u, { avatarUrl: face })).status()).toBe(400);
      expect((await pool.query('SELECT COUNT(*)::int AS n FROM user_companions WHERE user_id = $1', [u.userId])).rows[0].n).toBe(1);
    } finally { await pool.query('DELETE FROM custom_avatars WHERE id = $1', [id]); await pool.query('DELETE FROM media_checks WHERE url = $1', [face]); }
  });

  test('the portrait of a ready girl is ours too', async ({ request }) => {
    const u = await createTestUser(request);
    const { rows: [t] } = await pool.query('SELECT avatar_url, video_url, age FROM companion_templates WHERE is_active AND avatar_url IS NOT NULL LIMIT 1');
    const { companion } = await (await create(request, u, { avatarUrl: t.avatar_url })).json();
    expect(companion).toMatchObject({ avatar_url: t.avatar_url, age: t.age });
  });
});
