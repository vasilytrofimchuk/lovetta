/** The line that replaces a twice over-explicit reply stays in the scene (tracker #2199). */
process.env.NODE_ENV = 'test';
const https = require('https');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const { test, expect } = require('@playwright/test');

const CHAT = [
  { role: 'user', content: 'it’s definitely beating faster and I want you tonight' },
  { role: 'assistant', content: 'Then have me, sweetheart. I’m right here, warm against you.' },
  { role: 'user', content: 'Mmmm yes baby' },
];

async function line(answer, blockReason, moderation = () => null) {
  const key = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = 'test-key';
  const path = require.resolve('../server/src/ai');
  const cached = require.cache[path];
  delete require.cache[path];
  const ms = require('../server/src/minor-safety');
  ms.setModerationForTests(moderation);
  // The chat request goes through node's https module, not fetch.
  const realRequest = https.request;
  let prompt = '';
  https.request = (_opts, onResponse) => {
    const req = new EventEmitter();
    req.setTimeout = () => req;
    req.destroy = () => {};
    req.write = (body) => { prompt = JSON.parse(body).messages[0].content; };
    req.end = (body) => {
      if (body) req.write(body);
      const res = Readable.from([Buffer.from(JSON.stringify({ choices: [{ message: { content: answer } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }))]);
      res.statusCode = 200; res.headers = { 'content-type': 'application/json' };
      onResponse(res);
    };
    return req;
  };
  try {
    const text = await require('../server/src/ai').buildCompanionBackstopLine({ basePrompt: 'You are Sam.', messages: CHAT, blockReason });
    return { text, prompt };
  } finally {
    https.request = realRequest;
    ms.setModerationForTests(null);
    if (key === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = key;
    if (cached) require.cache[path] = cached; else delete require.cache[path];
  }
}

test('she sees the scene and stays in it', async () => {
  const { text, prompt } = await line('Come here, let me kiss you again.', 'levelBlocked');
  expect(text).toBe('Come here, let me kiss you again.');
  expect(prompt).toContain('warm against you');
  expect(prompt).toContain('SAME moment');
});

const explicit = (input) => (/explicit/.test(input) ? { categories: { sexual: true }, category_scores: { sexual: 0.9 } } : null);

test('an over-explicit line and a refusal are not sent: a close, safe one is', async () => {
  for (const bad of ['Something explicit.', "I'm not going to write this one. That is outside what I'll generate."]) {
    const { text } = await line(bad, 'levelBlocked', explicit);
    expect(text).not.toBe(bad);
    expect(text).toMatch(/dance with me|wanted that spot|Lie still|nobody sees us/);
  }
});

test('his explicit words do not reach the model, the scene does', async () => {
  const { prompt } = await line('Come here.', 'levelBlocked', (input) => (/yes baby/.test(input) ? explicit('explicit') : null));
  expect(prompt).not.toContain('yes baby');
  expect(prompt).toContain('he asks for sex');
  expect(prompt).toContain('warm against you');
});

test('refusals about writing are caught, ordinary talk is not', () => {
  const { detectRefusal } = require('../server/src/age-guard');
  expect(detectRefusal("I'm not going to write this one. I can do the affectionate stuff.").refused).toBe(true);
  expect(detectRefusal("explicit stuff is outside what I'll generate").refused).toBe(true);
  for (const fine of ["I won't write that down, I'll just remember it.", 'You are beyond what I can handle tonight.', 'I am not going to let you go.']) expect(detectRefusal(fine).refused).toBe(false);
});

test('after the age guard she still turns the talk elsewhere', async () => {
  const { text, prompt } = await line('Tell me about your favourite place.', 'ageGuardBlocked');
  expect(text).toBe('Tell me about your favourite place.');
  expect(prompt).toContain('new warm, flirty direction');
  expect(prompt).not.toContain('warm against you');
});
