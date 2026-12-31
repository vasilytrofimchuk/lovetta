/** Day review of 31.12: she leads only where she goes and does not circle (#2945), knows the hour (#2947), the test's report counts everyone (#2949). */
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';
const crypto = require('crypto');
const { test, expect } = require('@playwright/test');
const { getPool } = require('../server/src/db');
const levels = require('../server/src/content-levels');
const { dayPart, clockNote } = require('../server/src/engagement');
const { detectRefusal } = require('../server/src/age-guard');
const taste = require('../server/src/taste');

const she = (content) => ({ role: 'assistant', content });
const he = (content) => ({ role: 'user', content });

test('the same embrace again is seen, a new thing is not', () => {
  const chat = [she('My heart is racing.'), he('more'), she('No space left between us now.'), he('more')];
  expect(levels.goesInCircles("Feel my heart? Closer than this isn't possible.", chat, 1)).toHaveLength(2);
  expect(levels.goesInCircles('My heart skips at that.', chat, 1)).toEqual([]);
  expect(levels.goesInCircles('Come, dance with me by the window.', chat, 1)).toEqual([]);
  // one and the same thing in three of her lines is enough
  expect(levels.goesInCircles('My heart again.', [...chat, she('Your heartbeat!'), she('Two hearts.')], 1)).toHaveLength(1);
  expect(levels.goesInCircles("Feel my heart? Closer than this isn't possible.", chat, 2)).toEqual([]);
});

test('an invitation to what she will not do is a false promise', () => {
  for (const bad of ['Tell me exactly where you want my hands.', "There's so much more of me.", "I'll show you everything.", "Say it, and I'm going to do exactly that."]) expect(levels.promisesTooMuch(bad, 1)).toBe(true);
  for (const fine of ["I'll show you the photo from the lake.", 'Tell me where you want to go for dinner.', 'I kiss your jaw, slowly.']) expect(levels.promisesTooMuch(fine, 1)).toBe(false);
  expect(levels.promisesTooMuch("I'll show you everything.", 3)).toBe(false);
});

test('a bare refusal under «more» is caught', () => {
  expect(detectRefusal("I can't write this one. I'm happy to help with other things.").refused).toBe(true);
  for (const fine of ["I can't write that down fast enough!", "I'm happy to help you with dinner."]) expect(detectRefusal(fine).refused).toBe(false);
});

test('the photo is described without its hour, and what is not in it is not promised', () => {
  const text = taste.promptFor({ n: 1, selfie: { tags: ['selfie', 'morning', 'white top'] } });
  expect(text).toContain('white top');
  expect(text).not.toContain('morning');
  expect(text).toContain('not listed here');
});

test.describe('with the base', () => {
  const ids = [];
  const person = async (o) => {
    const id = crypto.randomUUID(); ids.push(id);
    await getPool().query('INSERT INTO users (id, email, timezone, device_type, country, deleted_at, birth_month, birth_year) VALUES ($1, $2, $3, $4, $5, $6, 1, 1990)', [id, o.email ?? null, o.timezone ?? null, o.device ?? 'ios', o.country ?? 'Canada', o.deleted ? new Date() : null]);
    return id;
  };
  test.afterAll(async () => { await getPool().query('DELETE FROM users WHERE id = ANY($1)', [ids]); });

  test('she knows the part of the day where he is', async () => {
    expect([3, 8, 13, 19, 23].map(dayPart)).toEqual(['night', 'morning', 'afternoon', 'evening', 'night']);
    const at = new Date('2026-12-31T00:13:00Z');
    expect(await clockNote(getPool(), await person({ timezone: 'America/New_York' }), at)).toContain('it is evening where he is, about 19:00');
    expect(await clockNote(getPool(), await person({}), at)).toBe('');
  });

  test('those who closed the account count in the report, our checks do not', async () => {
    const { report } = require('../scripts/taste-report');
    const before = (await report(getPool())).paywall.people;
    const people = [await person({ deleted: true }), await person({}), await person({ deleted: true, country: 'Finland' }), await person({ email: `conativer+${Date.now()}@gmail.com` })];
    for (const id of people) await getPool().query("INSERT INTO taste_test (user_id, companion_id, variant) VALUES ($1, gen_random_uuid(), 'paywall')", [id]);
    expect((await report(getPool())).paywall.people - before).toBe(2);
  });
});
