// Every picture and video passes one check before anybody sees it (#1639).
const { test, expect } = require('@playwright/test');
const { Pool } = require('pg');
const { BASE, createTestUser } = require('./helpers');
const { blankFrame, parseAnswer, reasons, hairDiffers } = require('../server/src/media-check');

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

  test('dyed hair lost in a photo is a defect; brown against blonde is only light', () => {
    expect(hairDiffers('pink', 'blonde')).toBe(true);
    expect(hairDiffers('brown', 'purple')).toBe(true);
    expect(hairDiffers('pink', 'purple')).toBe(false);
    expect(hairDiffers('brown', 'blonde')).toBe(false);
    expect(hairDiffers(undefined, 'pink')).toBe(false);
    expect(parseAnswer('{"others":0,"face":"full","broken":false,"age":26,"level":0,"hair":"Pink"}').hair).toBe('pink');
  });

  test('a portrait is described once, and a failed description costs nobody a photo', async () => {
    let asked = 0;
    const describe = async () => { asked++; return { hair: 'pink', hairText: 'long pink hair', glasses: true }; };
    for (let i = 0; i < 2; i++) {
      expect(await gate.portraitLook(url('look'), pool, { describe })).toMatchObject({ hair: 'pink', hairText: 'long pink hair', glasses: true });
    }
    expect(asked).toBe(1);
    expect(await gate.portraitLook(url('look-down'), pool, { describe: async () => { throw new Error('check 502'); } })).toBe(null);
  });

  test('lingerie waits in the library, a swimsuit goes out where it is allowed (#2397)', async () => {
    const { limitFrom } = require('../server/src/wardrobe');
    expect(parseAnswer('{"others":0,"face":"full","broken":false,"age":26,"level":1,"outfit":"lingerie"}')).toMatchObject({ outfit: 'lingerie', level: 2 });
    expect(parseAnswer('{"others":0,"face":"full","broken":false,"age":26,"level":1,"outfit":"hat"}').outfit).toBeNull();
    gate.useChecker(async (u) => ({ ...good, outfit: u.includes('swim') ? 'swim' : u.includes('slip') ? 'lingerie' : 'plain', level: u.includes('plain') ? 0 : 1 }));
    const names = ['slip', 'swim', 'plain'];
    for (const n of names) await file(url(n));
    const rows = names.map((n) => ({ media_url: url(n) }));
    expect((await gate.firstPassed(pool, rows, limitFrom({ short: true, swim: true }))).media_url).toBe(url('swim'));
    expect((await gate.firstPassed(pool, rows, limitFrom())).media_url).toBe(url('plain'));
    const { rows: [kept] } = await pool.query('SELECT outfit FROM companion_media WHERE media_url = $1', [url('slip')]);
    expect(kept.outfit).toBe('lingerie');
    expect(parseAnswer('{"others":0,"face":"full","broken":false,"age":26,"level":2,"outfit":"swim"}').level).toBe(1);
    // The check calls shorts «plain»: the words the photo was made with correct it.
    await gate.record(pool, url('shorts'), 'image', { ...good, level: 0, outfit: 'plain' });
    await require('../server/src/library').addToLibrary(pool, { companionId: girl, url: url('shorts'), type: 'image', prompt: 'in denim shorts at home', level: 0 });
    const { rows: [shorts] } = await pool.query('SELECT outfit FROM companion_media WHERE media_url = $1', [url('shorts')]);
    expect(shorts.outfit).toBe('short');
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

  test('a file the first look rates above the store limit is not shown there', async () => {
    gate.useChecker(async (u) => ({ ...good, level: u.includes('bolder') ? 1 : 0 }));
    await file(url('bolder'));
    await file(url('modest'));
    const rows = [{ media_url: url('bolder') }, { media_url: url('modest') }];
    expect((await gate.firstPassed(pool, rows, 0)).media_url).toBe(url('modest'));
    expect(await level(url('bolder'))).toBe(1);
    expect((await gate.firstPassed(pool, rows, 1)).media_url).toBe(url('bolder'));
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

  test('a new photo that fails is retried with a softer scene; a check that is down stops the spending', async () => {
    const realFetch = global.fetch;
    const aiPath = require.resolve('../server/src/ai');
    const keep = { FAL_KEY: process.env.FAL_KEY };
    process.env.FAL_KEY = 'test-fal';
    delete require.cache[aiPath];
    const ai = require(aiPath);
    let made = 0;
    global.fetch = async (u, init) => (String(u).startsWith('https://fal.run/')
      ? new Response(JSON.stringify({ images: [{ url: url(`new-${++made}`) }] }))
      : new Response('', { headers: { 'content-length': '500000' }, status: init?.method === 'HEAD' ? 200 : 404 }));
    try {
      gate.useChecker(async (u) => (u.endsWith('new-1.jpg') ? man : good));
      const photo = await ai.generateCharacterImage(url('face'), 'at the beach', { companionId: girl });
      expect(photo.url).toBe(url('new-2'));
      expect(await level(url('new-1'))).toBe(9);
      expect(await level(url('new-2'))).toBeLessThan(9);

      made = 10;
      gate.useChecker(async () => { throw new Error('check 502'); });
      await expect(ai.generateCharacterImage(url('face'), 'at the beach', { companionId: girl })).rejects.toThrow(/check_unavailable/);
      expect(made).toBe(11); // one paid attempt, not the whole ladder
      expect(await level(url('new-11'))).not.toBe(9);
    } finally {
      global.fetch = realFetch;
      process.env.FAL_KEY = keep.FAL_KEY || '';
      delete require.cache[aiPath];
    }
  });

  test('a drawn girl is generated by the model that keeps the art (#1668)', async () => {
    const realFetch = global.fetch;
    const aiPath = require.resolve('../server/src/ai');
    const keep = process.env.FAL_KEY;
    process.env.FAL_KEY = 'test-fal';
    delete require.cache[aiPath];
    const ai = require(aiPath);
    const called = [];
    global.fetch = async (u) => {
      if (!String(u).startsWith('https://fal.run/')) return new Response('', { headers: { 'content-length': '500000' } });
      called.push(String(u).replace('https://fal.run/', ''));
      return new Response(JSON.stringify({ images: [{ url: url('drawn') }] }));
    };
    try {
      await pool.query(`UPDATE user_companions SET style = 'anime' WHERE id = $1`, [girl]);
      gate.useChecker(async () => good);
      await ai.generateCharacterImage(url('face'), 'at the beach', { companionId: girl });
      expect(called).toEqual(['fal-ai/flux-pro/kontext']);
      // The wizard filed some drawn portraits as «realistic»: the portrait decides (#2397).
      await pool.query(`UPDATE user_companions SET style = 'realistic', avatar_url = $2 WHERE id = $1`, [girl, 'https://cdn.test/avatars/anime/a.jpg']);
      await ai.generateCharacterImage('https://cdn.test/avatars/anime/a.jpg', 'at the beach', { companionId: girl });
      expect(called).toEqual(['fal-ai/flux-pro/kontext', 'fal-ai/flux-pro/kontext']);
    } finally {
      await pool.query(`UPDATE user_companions SET style = 'realistic', avatar_url = $2 WHERE id = $1`, [girl, url('face')]);
      global.fetch = realFetch;
      process.env.FAL_KEY = keep || '';
      delete require.cache[aiPath];
    }
  });

  test('a clip that failed is not played on the girl or in the picker', async () => {
    const clip = url('clip').replace('.jpg', '.mp4');
    await pool.query('UPDATE user_companions SET video_url = $2 WHERE id = $1', [girl, clip]);
    gate.useChecker(async () => man);
    expect(await gate.passed(clip, 'video', pool)).toBe(false);
    expect((await pool.query('SELECT video_url FROM user_companions WHERE id = $1', [girl])).rows[0].video_url).toBeNull();
    expect(await gate.withoutFailedVideos(pool, [{ video_url: clip }, { video_url: url('other') }])).toEqual([{ video_url: null }, { video_url: url('other') }]);
  });

  test('nothing is generated from a face that reads as a child', async () => {
    gate.useChecker(async () => ({ ok: false, reasons: ['looks_young'], level: 0, box: null }));
    await gate.verdict(url('young'), 'image', pool);
    await expect(gate.assertAdultFace(url('young'), pool)).rejects.toThrow(/content_policy/);
    await gate.assertAdultFace(url('other-face'), pool);
  });

  test('somebody else\'s face or body is a defect, and her portrait goes to the check', async () => {
    expect(reasons(parseAnswer('{"others":0,"face":"full","broken":false,"age":26,"level":0,"same_face":false,"same_figure":false}'))).toEqual(['other_face', 'other_figure']);
    let got;
    gate.useChecker(async (u, type, opts) => { got = opts.reference; return good; });
    await file(url('hers'));
    await gate.verdict(url('hers'), 'image', pool);
    expect(got).toBe(url('face'));
    await gate.verdict(url('new-hers'), 'image', pool, { companionId: girl });
    expect(got).toBe(url('face'));
  });
});
