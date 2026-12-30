/** A photo asked for in his own words (tracker #2612) and one the server's restart cut short (#2615). Stubbed models. */
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-000';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret-000';

const { test, expect } = require('@playwright/test');
// Another file in the same worker may have reloaded ai.js: then the chat holds one copy and the stubs below go to another.
for (const path of Object.keys(require.cache)) if (path.includes('/server/src/')) delete require.cache[path];
const { createTestUser } = require('./helpers');
const { getPool } = require('../server/src/db');
const ai = require('../server/src/ai');
const { asksForPhoto } = require('../server/src/taste');
const { resumePendingMedia } = require('../server/src/chat-api');

test.describe.configure({ mode: 'serial' });

test.describe('He asks to see her', () => {
  const real = { plain: ai.plainChatCompletion, image: ai.generateCharacterImage };
  test.afterAll(() => { ai.plainChatCompletion = real.plain; ai.generateCharacterImage = real.image; });

  test('one kind of three; a scene is never asked about, a silent model is asked twice', async () => {
    let answers = [], calls = [];
    ai.plainChatCompletion = async (q, m) => { calls.push(m[0].content); const a = answers.shift(); if (a instanceof Error) throw a; return { content: a }; };
    answers = ['PHOTO']; expect(await asksForPhoto('whole figure, red skirt', { content: 'Which one?', media_url: 'x' })).toBe(true);
    expect(calls[0]).toContain('(sent with a photo): Which one?');
    answers = ['STORY']; expect(await asksForPhoto('I kiss your neck')).toBe(false);
    answers = ['TALK.']; expect(await asksForPhoto('nice')).toBe(false);
    answers = [new Error('slow'), ' photo']; expect(await asksForPhoto('can I see?')).toBe(true);
    answers = [new Error('slow'), new Error('slow')]; expect(await asksForPhoto('can I see?')).toBe(false);
    calls = [];
    for (const text of ['*looks at you*', '😊', '']) expect(await asksForPhoto(text)).toBe(false);
    expect(calls).toHaveLength(0);
  });

  test('photos cut short by a restart are taken again, twice at most, and the caption comes once a day', async ({ request }) => {
    const pool = getPool();
    const { userId } = await createTestUser(request);
    const { rows: [girl] } = await pool.query(
      "INSERT INTO user_companions (user_id, name, personality, avatar_url, age) VALUES ($1, 'Luna', 'warm', 'https://x.test/a.jpg', 24) RETURNING id", [userId]);
    const { rows: [conv] } = await pool.query('INSERT INTO conversations (user_id, companion_id) VALUES ($1, $2) RETURNING id', [userId, girl.id]);
    ai.generateCharacterImage = async () => ({ url: `https://cdn.test/${Date.now()}.jpg`, cost: 0, shouldRequestTip: false });
    const add = async ({ tries = 1, ago = '1 minute' } = {}) => (await pool.query(
      `INSERT INTO messages (conversation_id, role, content, media_type, media_pending, media_request, created_at)
       VALUES ($1, 'assistant', 'One moment', 'image', TRUE, $2, NOW() - $3::interval) RETURNING id`,
      [conv.id, JSON.stringify({ request: { type: 'image', description: 'in a red coat on a bridge', closest: true }, opts: { userId, platform: 'web' }, tries }), ago])).rows[0].id;
    const read = async (id) => (await pool.query('SELECT content, media_url, media_error, media_pending, media_request FROM messages WHERE id = $1', [id])).rows[0];
    const [cut, old, worn] = [await add(), await add({ ago: '30 minutes' }), await add({ tries: 3 })];
    await resumePendingMedia(pool);
    await expect.poll(async () => (await read(cut)).media_pending, { timeout: 15000 }).toBe(false);
    expect(await read(cut)).toMatchObject({ media_url: expect.stringMatching(/^https:/), media_request: null, media_error: 'photo_closest' });
    expect((await read(cut)).content).not.toBe('One moment');
    for (const id of [old, worn]) expect((await read(id)).media_pending).toBe(true);

    const second = await add();
    await resumePendingMedia(pool);
    await expect.poll(async () => (await read(second)).media_pending, { timeout: 15000 }).toBe(false);
    expect((await read(second)).content, 'the line under the photo is not repeated').toBe('One moment');
    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
  });
});
