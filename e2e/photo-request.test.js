/** The photo he asked for: his outfit, or the closest one the rules allow; no stream of unasked ones (tracker #1863). */
const { test, expect } = require('@playwright/test');
const { alignPhotoRequest: align, tooSoonForUnasked, UNASKED_GAP_MS } = require('../server/src/photo-request');
const { detectRefusal, personaIsUnderage } = require('../server/src/age-guard');

const IDEA = 'wearing a cozy sweater, sitting on the sofa, soft light, looking at camera';

test.describe('What he asked to see', () => {
  for (const [asked, level, want, closest] of [
    ['Can you wear a black mini skirt for me?', 1, /black mini skirt/, false],
    ['show me in a red dress', 1, /red dress/, false],
    ['a sexy photo in a red dress', 1, /red dress/, false],
    ['change into a bra and send me a pic', 1, /off-the-shoulder top and a mini skirt/, true],
    ['send a bikini photo', 1, /denim shorts/, true],
    ['send me a sexy picture', 1, /fitted short dress/, false],
    ['send me a sexy picture', 0, /elegant evening dress/, false],
    ['send a bikini photo', 0, /summer dress and a straw hat/, true],
  ]) {
    test(`level ${level}: «${asked}»`, () => {
      const got = align(asked, IDEA, level);
      expect(got.description).toMatch(want);
      expect(got.description).not.toMatch(/sweater|\bbra\b|bikini/);
      expect(got.closest).toBe(closest);
    });
  }

  test('nothing in particular asked: her own idea stays, a too bold one is toned down', () => {
    expect(align('how are you?', IDEA, 1)).toEqual({ description: IDEA, closest: false });
    const own = align('send me a photo', 'lying on the bed in black lingerie, candle light', 1);
    expect(own.description).toMatch(/dress/);
    expect(own.description).not.toMatch(/lingerie|\bbed\b/);
  });
});

test.describe('Photos nobody asked for', () => {
  const now = Date.now();
  const his = (n) => Array.from({ length: n }, () => ({ role: 'user', content: 'hi' }));
  const photo = (agoMs) => ({ role: 'assistant', media_url: 'x.jpg', created_at: new Date(now - agoMs) });

  test('wait five of his messages and four minutes', () => {
    expect(tooSoonForUnasked([...his(1), photo(UNASKED_GAP_MS * 2), ...his(2)], now)).toBe(true);
    expect(tooSoonForUnasked([...his(1), photo(1000), ...his(8)], now)).toBe(true);
    expect(tooSoonForUnasked([...his(1), photo(UNASKED_GAP_MS * 2), ...his(6)], now)).toBe(false);
  });
  test('her opening photo does not count', () => {
    expect(tooSoonForUnasked([photo(1000), ...his(1)], now)).toBe(false);
    expect(tooSoonForUnasked([], now)).toBe(false);
  });
  test('a photo still being made counts', () => {
    expect(tooSoonForUnasked([...his(1), { role: 'assistant', media_pending: true, created_at: new Date(now) }, ...his(1)], now)).toBe(true);
  });
});

test('out-of-character answers are caught, ordinary lines are not', () => {
  for (const line of ["I'm not able to create or describe explicit content.", 'I cannot generate explicit images.', 'Is there something else I can help you with?']) {
    expect(Boolean(detectRefusal(line)?.refused ?? detectRefusal(line)), line).toBe(true);
  }
  const fine = detectRefusal("I can't wait to see you tonight, tell me about your day");
  expect(Boolean(fine?.refused ?? fine)).toBe(false);
});

test('a photo is asked for without the word «photo»', () => {
  const { detectMediaIntent, repeatedPhotoAsk, analyzeUserMessage } = require('../server/src/chat-intelligence');
  for (const s of ['can i see you in a mini skirt', 'I wanna see your legs', 'send me some pics', 'I want to see you in a red dress']) expect(detectMediaIntent(s), s).toBe('image');
  for (const s of ['can I see you tomorrow?', 'I want to see you tonight']) expect(detectMediaIntent(s), s).toBe(null);

  const sent = [
    { role: 'user', content: 'Send me a picture of you at the beach' },
    { role: 'assistant', content: 'Here you go', media_type: 'image', media_url: 'https://x/1.png' },
    { role: 'user', content: 'another one please' },
  ];
  expect(repeatedPhotoAsk('another one please', sent)).toContain('at the beach');
  expect(analyzeUserMessage('one more', sent).mediaIntent).toBe('image');
  expect(repeatedPhotoAsk('tell me another story', sent)).toBe(null);
  const talk = [{ role: 'user', content: 'tell me a joke' }, { role: 'assistant', content: 'Why did…' }];
  expect(analyzeUserMessage('another one please', talk).mediaIntent).toBe(null);
});

test('his own girl is an adult', () => {
  for (const text of ['a shy schoolgirl', 'she is 16 years old', 'teen next door', 'high school student']) expect(personaIsUnderage(text), text).toBe(true);
  for (const text of ['Anna, 24, a nurse who loves hiking', 'worked as a teen counsellor, now 30', 'high-energy dancer']) expect(personaIsUnderage(text), text).toBe(false);
});
