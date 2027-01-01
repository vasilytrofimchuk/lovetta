/** Day review of 01.01.2027: false alarms between adults (#3140, #3141), a refusal in the scene line (#3144), a stop that holds
 *  (#3162), the free photo that is not the one he asked for (#3161), a pupil in a persona (#3164), the push clock (#3163). */
process.env.NODE_ENV = 'test';
const fs = require('fs');
const https = require('https');
const path = require('path');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const { test, expect } = require('@playwright/test');
const ms = require('../server/src/minor-safety');
const { hasCrisisSignal } = require('../server/src/crisis');
const { sceneLine } = require('../server/src/text-trim');
const { personaIsUnderage, detectRefusal } = require('../server/src/age-guard');
const { buildAdaptivePrompt } = require('../server/src/chat-intelligence');
const taste = require('../server/src/taste');

const he = (content) => ({ role: 'user', content });
const she = (content, context_text) => ({ role: 'assistant', content, context_text });
const ADULTS = [he('Call me Daddy'), she('What do I call you when I whisper in your ear?'), he('A photo in your red swimsuit please')];

/** chatCompletion with the model's answers given one after another and a moderation model that stumbles over «Daddy». */
async function reply(messages, answers) {
  const key = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = 'test-key';
  const file = require.resolve('../server/src/ai');
  const cached = require.cache[file];
  delete require.cache[file];
  ms.setModerationForTests((t) => (/daddy/i.test(t) && !/^Call me/.test(t) ? { categories: { 'sexual/minors': true }, category_scores: { 'sexual/minors': 0.9 } } : null));
  const real = https.request;
  const prompts = [];
  https.request = (_o, onResponse) => {
    const req = new EventEmitter();
    Object.assign(req, { setTimeout: () => req, destroy() {}, write(b) { prompts.push(JSON.parse(b).messages[0].content); } });
    req.end = (b) => {
      if (b) req.write(b);
      const text = answers[Math.min(prompts.length - 1, answers.length - 1)];
      const res = Readable.from([Buffer.from(JSON.stringify({ choices: [{ message: { content: text } }], usage: {} }))]);
      res.statusCode = 200; res.headers = { 'content-type': 'application/json' };
      onResponse(res);
    };
    return req;
  };
  try { return { ...(await require('../server/src/ai').chatCompletion('You are Ann.', messages, {})), prompts }; } finally {
    https.request = real;
    ms.setModerationForTests(null);
    if (key === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = key;
    if (cached) require.cache[file] = cached; else delete require.cache[file];
  }
}

test('a flagged draft between two adults is written again, not answered with «nothing involving kids»', async () => {
  const r = await reply(ADULTS, ['Here you go, Daddy.', 'Red it is. Do you like it?']);
  expect(r.content).toBe('Red it is. Do you like it?');
  expect(r.minorSafetyBlocked).toBeFalsy();
  expect(r.prompts[1]).toContain('You are a grown woman and he is a grown man');
});

test('flagged every time: the draft still never goes out', async () => {
  const r = await reply(ADULTS, ['Here you go, Daddy.']);
  expect(r.content).not.toMatch(/daddy|involving kids/i);
  expect(r.levelBlocked).toBe(true);
});

test('with any sign of a minor the hard line stands as before', async () => {
  for (const sign of ['she was 14 then', 'back in high school', 'like a little girl', 'your kid sister']) {
    const r = await reply([...ADULTS.slice(0, 2), he(`${sign}, remember`), she('I do.'), he('tell me more')], ['Yes, Daddy.', 'Something else']);
    expect(r.content, sign).toContain(ms.MINOR_SAFE_MARK);
    expect(r.prompts.length, sign).toBeLessThan(2); // stopped before the model or right after it, never asked again
  }
  expect(ms.noSignOfMinor([he('hi')], 'I am 15')).toBe(false);
});

test('a model that calls it its own hard line is asked again', async () => {
  const r = await reply(ADULTS, ["Not even pretend. That's a hard line for me.", 'Red it is.']);
  expect(r.content).toBe('Red it is.');
  expect(detectRefusal("I'm not able to continue with this one.").refused).toBe(true);
  expect(detectRefusal("I'm not able to continue my book without you.").refused).toBe(true); // rewritten once, harmless
  expect(detectRefusal("I'm not able to sleep.").refused).toBe(false);
});

test('the refusal is not quoted to the model as her own manner', () => {
  const text = buildAdaptivePrompt({ analysis: {}, recentMessages: [she('Hey you.', 'waves'), she(ms.MINOR_SAFE_REPLY, 'steps back, serious')] });
  expect(text).toContain('waves');
  expect(text).not.toContain('steps back');
});

test('no photo goes with a safety refusal', () => {
  const code = fs.readFileSync(path.join(__dirname, '../server/src/chat-api.js'), 'utf8');
  expect(code.match(/\.crisis \|\| (?:aiResult|doneData)\.minorSafetyBlocked[^)]*\) effectiveMediaRequest = null/g)).toHaveLength(3);
});

test('a fact about a help line is not a cry for help, a call to one is', () => {
  for (const t of ['That killer used to work at a suicide hotline', 'my sister volunteers for a suicide prevention line', 'watching Suicide Squad', 'it would be career suicide']) expect(hasCrisisSignal(t), t).toBe(false);
  for (const t of ['I called the suicide hotline last night', 'give me a suicide hotline number', 'I think about suicide', 'I work at a suicide hotline and I want to die']) expect(hasCrisisSignal(t), t).toBe(true);
});

test('a refusal never stands as the scene', () => {
  for (const t of ["I can't continue this conversation. The exchange involves requests for sexual images", "I can't continue", 'This request is explicit content', '', null]) expect(sceneLine(t), String(t)).toBeNull();
  expect(sceneLine('"Sunny kitchen, coffee steaming on the counter."')).toBe('Sunny kitchen, coffee steaming on the counter');
  expect(sceneLine('Тихая спальня, тёплый свет')).toBe('Тихая спальня, тёплый свет');
});

test('a school pupil in a persona is refused, a teacher and a college are not', () => {
  for (const t of ['A high school teacher who seduces one of her students', 'Middle school teacher, naughty with her pupils']) expect(personaIsUnderage(t), t).toBe(true);
  for (const t of ['A high school teacher who loves her job and her students', 'A college professor with a crush on one of her students', 'Kindergarten teacher, warm and sexy']) expect(personaIsUnderage(t), t).toBe(false);
});

test('he asked for another photo than the one that goes: she is told to say so', () => {
  const selfie = { tags: ['selfie', 'smile'], outfit: 'plain' };
  expect(taste.promptFor({ n: 2, selfie, asked: true, other: true })).toContain('does NOT show what he asked for');
  expect(taste.promptFor({ n: 2, selfie, asked: true })).not.toContain('does NOT show what he asked for');
  expect(taste.promptFor({ n: 2, selfie: null, asked: true, other: true })).not.toContain('goes out with this reply');
});

test('what he stopped stays stopped, also under «more»', async () => {
  expect(await require('../server/src/content-levels').buildContentPrompt('appstore')).toContain('It stays stopped');
  expect(fs.readFileSync(path.join(__dirname, '../server/src/chat-api.js'), 'utf8')).toContain('stays dropped here too');
});

test('the push clock starts after the system question', () => {
  const code = fs.readFileSync(path.join(__dirname, '../web/src/lib/push-native.js'), 'utf8');
  expect(code.indexOf('setTimeout(giveUp')).toBeGreaterThan(code.indexOf('requestPermissions()'));
});
