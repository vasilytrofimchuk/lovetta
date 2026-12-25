// Every picture and video passes one check before anybody sees it (#1639).
const { test, expect } = require('@playwright/test');
const { Pool } = require('pg');
const { BASE, createTestUser } = require('./helpers');
const { blankFrame, parseAnswer, reasons } = require('../server/src/media-check');

const DB_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';

test.describe.serial('Media check', () => {
  let pool, user, girl, gate;
  const stamp = Date.now();
  const url = (name) => `https://cdn.test/check/${stamp}-${name}.jpg`;
  const good = { ok: true, reasons: [], level: 1, box: null };
  const man = { ok: false, reasons: ['other_people'], level: 0, box: null };
  const level = async (u) => (await pool.query('SELECT content_level FROM companion_media WHERE media_url = $1', [u])).rows[0]?.content_level;
  const file = (u, contentLevel = 0) => require('../server/src/library').addToLibrary(pool, { companionId: girl, url: u, type: 'image', prompt: 'at home', tags: [], level: contentLevel });

  test.beforeAll(async ({ request }) => {
    pool = new Pool({ connectionString: DB_URL });
    process.env.DATABASE_URL = DB_URL;
    gate = require('../server/src/media-gate');
    user = await createTestUser(request);
    ({ rows: [{ id: girl }] } = await pool.query(
      `INSERT INTO user_companions (user_id, name, personality, avatar_url) VALUES ($1, 'Nora', 'warm', $2) RETURNING id`, [user.userId, url('face')]));
  });
  test.afterAll(async () => { gate.useChecker(null); await pool.end(); });

  test('black, white and flat frames are refused; a normal one is not', () => {
    expect(blankFrame(Buffer.alloc(1024, 0))).toBe(true);
    expect(blankFrame(Buffer.alloc(1024, 255))).toBe(true);
    expect(blankFrame(Buffer.alloc(1024, 128))).toBe(true);
    expect(blankFrame(Buffer.from(Array.from({ length: 1024 }, (_, i) => (i * 37) % 256)))).toBe(false);
  });

  test('the model answer is read, and every kind of defect is named', () => {
    const seen = parseAnswer('{"others":1,"others_where":"behind","face":"cut","face_box":[300,100,700,400],"broken":true,"age":17,"level":2}');
    expect(seen.box).toEqual([0.3, 0.1, 0.7, 0.4]);
    expect(reasons(seen)).toEqual(['other_people', 'face_cut', 'broken', 'looks_young']);
    expect(reasons(parseAnswer('{"others":0,"face":"full","broken":false,"age":26,"level":0}'))).toEqual([]);
    expect(() => parseAnswer('I cannot help with that')).toThrow();
  });

  test('a failed file goes to level 9 and the next one is picked', async () => {
    let asked = 0;
    gate.useChecker(async (u) => { asked++; return u.includes('man') ? man : good; });
    await file(url('man'));
    await file(url('fine'));
    const row = await gate.firstPassed(pool, [{ media_url: url('man') }, { media_url: url('fine') }]);
    expect(row.media_url).toBe(url('fine'));
    expect(await level(url('man'))).toBe(9);
    expect(await level(url('fine'))).toBe(1);
    expect(await gate.passed(url('man'), 'image', pool)).toBe(false);
    expect(asked).toBe(2); // one verdict per file
    await file(url('man'), 0);
    expect(await level(url('man'))).toBe(9);
  });

  test('what could not be checked is not shown; a missing file is remembered as failed', async () => {
    gate.useChecker(async () => { throw new Error('check 502'); });
    expect(await gate.passed(url('down'), 'image', pool)).toBe(false);
    expect((await pool.query('SELECT 1 FROM media_checks WHERE url = $1', [url('down')])).rowCount).toBe(0);
    gate.useChecker(async () => { throw new Error('download 404'); });
    expect((await gate.verdict(url('gone'), 'image', pool)).reasons).toEqual(['missing']);
  });

  test('the sweep checks what was filed and nobody picked', async () => {
    gate.useChecker(async () => good);
    await file(url('swept'));
    await gate.sweepChecks(pool, { limit: 5000 });
    expect((await pool.query('SELECT ok FROM media_checks WHERE url = $1', [url('swept')])).rows).toEqual([{ ok: true }]);
  });

  test('a picture with somebody else in it is gone from the chat history', async ({ request }) => {
    const { rows: [{ id: conv }] } = await pool.query('INSERT INTO conversations (user_id, companion_id) VALUES ($1, $2) RETURNING id', [user.userId, girl]);
    await pool.query(
      `INSERT INTO messages (conversation_id, role, content, media_url, media_type) VALUES ($1, 'assistant', 'look', $2, 'image'), ($1, 'assistant', 'and', $3, 'image')`,
      [conv, url('man'), url('fine')]);
    for (const path of [`${girl}/history`, String(girl)]) {
      const res = await request.get(`${BASE}/api/chat/${path}`, { headers: user.authHeaders });
      const shown = (await res.json()).messages.map((m) => m.media_url);
      expect(shown).toContain(url('fine'));
      expect(shown).not.toContain(url('man'));
    }
  });
});
