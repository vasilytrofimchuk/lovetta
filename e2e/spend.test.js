// Money for generation has limits that see every paid call, shown or not (#1731).
const { test, expect } = require('@playwright/test');
const { Pool } = require('pg');
const { createTestUser } = require('./helpers');

const DB_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';

test.describe.serial('Generation spending', () => {
  let pool, user, girl, ai, gate, calls;
  const realFetch = global.fetch;
  const key = process.env.FAL_KEY;
  const url = (n) => `https://cdn.test/spend/${Date.now()}-${n}.jpg`;
  const bad = { ok: false, reasons: ['other_face'], level: 0, box: null };
  const good = { ok: true, reasons: [], level: 0, box: null };
  const outcomes = async () => (await pool.query('SELECT outcome, COUNT(*)::int AS n FROM generation_spend GROUP BY 1 ORDER BY 1')).rows.map((r) => `${r.outcome}:${r.n}`).join(' ');
  const draw = (opts = {}) => ai.generateCharacterImage('https://cdn.test/face.jpg', 'at the beach', { companionId: girl, ...opts });

  test.beforeAll(async ({ request }) => {
    pool = new Pool({ connectionString: DB_URL });
    process.env.DATABASE_URL = DB_URL;
    process.env.FAL_KEY = 'test-fal';
    delete require.cache[require.resolve('../server/src/ai')];
    ai = require('../server/src/ai');
    gate = require('../server/src/media-gate');
    user = await createTestUser(request);
    ({ rows: [{ id: girl }] } = await pool.query(
      `INSERT INTO user_companions (user_id, name, personality, avatar_url) VALUES ($1, 'Spendy', 'warm', 'https://cdn.test/face.jpg') RETURNING id`, [user.userId]));
  });
  test.beforeEach(async () => {
    calls = [];
    await pool.query('DELETE FROM generation_spend');
    global.fetch = async (u, init) => {
      if (!String(u).startsWith('https://fal.run/')) return new Response('', { status: init?.method === 'HEAD' ? 200 : 404, headers: { 'content-length': '500000' } });
      calls.push(String(u));
      return new Response(JSON.stringify({ images: [{ url: url(calls.length) }] }));
    };
  });
  test.afterAll(async () => {
    global.fetch = realFetch;
    process.env.FAL_KEY = key || '';
    gate.useChecker(null);
    delete require.cache[require.resolve('../server/src/ai')];
    await pool.query('DELETE FROM generation_spend');
    await pool.end();
  });

  test('refused pictures are written down, and a girl who only gets refusals is stopped', async () => {
    gate.useChecker(async () => bad);
    for (let i = 0; i < 40; i++) await draw().catch(() => {});
    expect(await outcomes()).toBe(`rejected:${calls.length}`);
    expect(calls.length).toBeGreaterThanOrEqual(9);
    expect(calls.length).toBeLessThanOrEqual(12);
    await expect(draw()).rejects.toThrow(/^spend_limit/);
  });

  test('refusals among good pictures stop nobody', async () => {
    await pool.query(`INSERT INTO generation_spend (companion_id, model, kind, cost_usd, outcome)
      SELECT $1, 'm', 'image', 0.035, CASE WHEN g <= 9 THEN 'rejected' ELSE 'made' END FROM generate_series(1, 15) g`, [girl]);
    gate.useChecker(async () => good);
    expect((await draw()).url).toBeTruthy();
  });

  test('the day has a limit, and the scheduler a smaller one', async () => {
    gate.useChecker(async () => good);
    await pool.query(`INSERT INTO generation_spend (model, kind, cost_usd, background) VALUES ('m', 'image', 3.1, TRUE)`);
    await expect(draw({ background: true })).rejects.toThrow(/background limit/);
    expect((await draw()).url).toBeTruthy(); // he asked for it himself: still made
    await pool.query(`INSERT INTO generation_spend (model, kind, cost_usd) VALUES ('m', 'video', 12)`);
    calls.length = 0;
    await expect(draw()).rejects.toThrow(/daily limit/);
    await expect(ai.generateVideo(url('v'), 'smiles', { companionId: girl })).rejects.toThrow(/daily limit/);
    await expect(ai.generateSpeech('hello there', 'b089032e45db460fb1934ece75a8c51d')).rejects.toThrow(/daily limit/);
    expect(calls).toHaveLength(0);
  });

  test('each alarm goes down only when its own condition is gone', async () => {
    const { clearAlarms } = require('../server/src/spend');
    const cleared = async () => { const keys = []; await clearAlarms(pool, async (a) => { expect(a.level).toBe('ok'); keys.push(a.key); }); return keys.filter((k) => k !== 'video-limit'); };
    const all = ['generation-waste', 'generation-limit', 'generation-background', 'generation-refused'];
    expect(await cleared()).toEqual(all);
    await pool.query(`INSERT INTO generation_spend (companion_id, model, kind, cost_usd, outcome) SELECT $1, 'm', 'image', 0.2, 'rejected' FROM generate_series(1, 9)`, [girl]);
    expect(await cleared()).toEqual(['generation-limit', 'generation-background']);
    await pool.query(`INSERT INTO generation_spend (model, kind, cost_usd, background) VALUES ('m', 'video', 20, TRUE)`);
    expect(await cleared()).toEqual([]);
    await pool.query(`UPDATE generation_spend SET created_at = NOW() - INTERVAL '25 hours'`);
    expect(await cleared()).toEqual(all);
  });

  test('while the check is down the holiday run pays for one picture, not for every face', async () => {
    gate.useChecker(async () => { throw new Error('check 502'); });
    const { HOLIDAYS, prepareFace } = require('../server/src/holidays');
    const face = `https://cdn.test/face-${Date.now()}.jpg`;
    const run = () => prepareFace(pool, HOLIDAYS[0], { avatarUrl: face, companionId: girl }, ai.generateCharacterImage).catch((e) => e.message);
    expect(await run()).toMatch(/check_unavailable/);
    expect(await run()).toMatch(/spend_limit: the media check is down/);
    expect(calls).toHaveLength(1);
    expect(await outcomes()).toBe('unchecked:1');
  });

  test('a clip that never arrived is cancelled and counts as today’s video', async () => {
    let cancelled = 0;
    global.fetch = async (u, init) => {
      if (init?.method === 'PUT') { cancelled++; return new Response('{}'); }
      if (init?.method === 'POST') return new Response(JSON.stringify({ request_id: 'r1', status_url: 'https://queue.fal.run/s', response_url: 'https://queue.fal.run/r', cancel_url: 'https://queue.fal.run/c' }));
      return new Response(JSON.stringify({ status: 'IN_PROGRESS' }));
    };
    await expect(ai.generateVideo(url('v'), 'smiles', { companionId: girl, maxWaitMs: 100 })).rejects.toThrow(/timeout/);
    expect(cancelled).toBe(1);
    expect(await outcomes()).toBe('lost:1');
  });
});
