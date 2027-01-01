/** Her voice goes through Web Audio, never <audio>: that one puts the system's player on the phone's screen (tracker #2860). */
const http = require('http');
const { execFileSync } = require('child_process');
const { test, expect } = require('@playwright/test');
const { BASE, createTestUser } = require('./helpers');
const { insideTheApp } = require('./native-app');

const STORAGE = 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/audio';
// 6 s, encoded like her voice
const mp3 = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=6', '-ar', '44100', '-ac', '1', '-b:a', '128k', '-f', 'mp3', 'pipe:1']);
const PHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Capacitor lovetta-ios';
test.use({ viewport: { width: 390, height: 844 }, userAgent: PHONE });
test.setTimeout(120000);

/** Gives `first` bytes at once and the rest after `ms`. */
async function slowServer({ first, ms }) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': mp3.length, 'Access-Control-Allow-Origin': '*' });
    res.write(mp3.subarray(0, first));
    setTimeout(() => res.end(mp3.subarray(first)), ms);
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return { url: `http://127.0.0.1:${server.address().port}/line.mp3`, close: () => server.close() };
}

/** The app with a girl who has said two lines; `billing` decides which screen it opens. What sounds is written down. */
async function openApp(page, request, billing = {}) {
  await page.addInitScript(() => {
    window.__pieces = []; window.__elements = new Set();
    const { start, stop } = AudioBufferSourceNode.prototype;
    AudioBufferSourceNode.prototype.start = function s(at, from) { this.piece = { at, from, long: this.buffer.duration }; window.__pieces.push(this.piece); this.addEventListener('ended', () => { this.piece.ended = this.context.currentTime; }); return start.call(this, at, from); };
    AudioBufferSourceNode.prototype.stop = function s(at) { if (this.piece) (this.piece.till ||= []).push(at ?? 'now'); return stop.call(this, at); };
    const { play } = HTMLMediaElement.prototype;
    HTMLMediaElement.prototype.play = function p() { if (this.tagName === 'AUDIO') window.__elements.add(this); return play.call(this); };
  });
  const user = await createTestUser(request);
  await insideTheApp(page, { 'lovetta-token': user.accessToken, 'lovetta-refresh-token': user.refreshToken });
  const headers = user.authHeaders;
  const { templates } = await (await request.get(`${BASE}/api/companions/templates`, { headers })).json();
  const { companion } = await (await request.post(`${BASE}/api/companions`, { headers, data: { templateId: templates[0].id } })).json();
  const at = new Date().toISOString();
  const messages = [{ id: 'a0', role: 'assistant', content: 'Hi, I was waiting for you', created_at: at }, { id: 'a1', role: 'assistant', content: 'Tell me about your day', created_at: at }];
  await page.route('**/api/billing/status', (r) => r.fulfill({ json: { hasSubscription: true, ...billing } }));
  await page.route('**/api/billing/ios/sync', (r) => r.fulfill({ json: { hasSubscription: !!(billing.hasSubscription ?? true) } }));
  await page.route('**/api/user/ai-consent', (r) => r.fulfill({ json: { granted: true } }));
  await page.route(`**/api/chat/${companion.id}`, (r) => r.fulfill({ json: { companion, conversation: { id: 'c' }, messages } }));
  await page.goto(`${BASE}/my/${billing.hasSubscription === false ? '' : `chat/${companion.id}`}`);
  return {
    plays: page.getByTitle('Play audio'),
    playing: page.getByTitle('Pause'),
    pieces: () => page.evaluate(() => window.__pieces),
    silent: () => page.evaluate(() => [...window.__elements].map((e) => ({ short: e.duration < 0.95, loop: e.loop, paused: e.paused }))),
  };
}
const voiceIs = (page, url) => page.route('**/api/chat/tts', (r) => r.fulfill({ json: { audioUrl: url } }));
/** Our server's recordings; the storage itself must not be asked by the page. */
async function ownRecordings(page) {
  const asked = [];
  await page.route('**/api/voice-file/**', (r) => { asked.push(new URL(r.request().url()).pathname); return r.fulfill({ contentType: 'audio/mpeg', body: mp3 }); });
  page.on('request', (q) => { if (q.url().startsWith(STORAGE)) asked.push(q.url()); });
  return asked;
}

test('a slow recording starts from its first seconds and goes on without a seam to its end', async ({ page, request }) => {
  const s = await slowServer({ first: 40000, ms: 1500 });
  await voiceIs(page, s.url);
  const her = await openApp(page, request);
  await her.plays.first().click();
  await expect.poll(async () => (await her.pieces()).length, { timeout: 1400 }).toBe(1);
  await expect.poll(async () => (await her.pieces()).length).toBe(2);
  const [a, b] = await her.pieces();
  expect(b.at - b.from, 'both pieces keep the same time').toBeCloseTo(a.at, 3);
  expect(a.till[1]).toBeCloseTo(b.at, 6);
  await expect(her.playing).toHaveCount(0, { timeout: 8000 });
  expect((await her.pieces())[1].ended - a.at, 'played to its end').toBeGreaterThan(5.9);
  s.close();
});

test('on the iPhone only the silent file goes round, too short for the player, and only while she talks', async ({ page, request }) => {
  await voiceIs(page, `${STORAGE}/0a.mp3`);
  const asked = await ownRecordings(page);
  const her = await openApp(page, request);
  await her.plays.first().click();
  await expect.poll(async () => (await her.pieces()).length).toBe(1);
  expect(asked, 'through our own server').toEqual(['/api/voice-file/0a.mp3']);
  expect(await her.silent()).toEqual([{ short: true, loop: true, paused: false }]);
  await her.playing.click();
  await expect(her.playing).toHaveCount(0);
  expect((await her.pieces())[0].till, 'cut off').toEqual(['now']);
  await expect.poll(her.silent).toEqual([{ short: true, loop: true, paused: true }]);
});

test('another line takes over: only that one says «Pause»', async ({ page, request }) => {
  await voiceIs(page, `${STORAGE}/0a.mp3`);
  await ownRecordings(page);
  const her = await openApp(page, request);
  await her.plays.first().click();
  await expect.poll(async () => (await her.pieces()).length).toBe(1);
  await her.plays.click();
  await expect.poll(async () => (await her.pieces()).length).toBe(2);
  await expect(her.playing).toHaveCount(1);
  await expect(her.plays).toHaveCount(1);
  expect((await her.pieces())[0].till).toEqual(['now']);
});

test('the plans: her voice plays, stops by the button, plays again', async ({ page, request }) => {
  await page.route('**/api/billing/paywall-preview*', (r) => r.fulfill({ json: { girl: { name: 'Luna', avatarUrl: '/assets/brand/icon-512.png', voiceUrl: `${STORAGE}/demo/demo-luna-v2.mp3`, isOwn: false } } }));
  const asked = await ownRecordings(page);
  const her = await openApp(page, request, { hasSubscription: false, freeTierAvailable: false });
  const hear = page.getByRole('button', { name: "Hear Luna's voice" });
  await hear.click();
  await expect.poll(async () => (await her.pieces()).length).toBe(1);
  await page.getByRole('button', { name: "Stop Luna's voice" }).click();
  expect((await her.pieces())[0].till).toEqual(['now']);
  await hear.click();
  await expect.poll(async () => (await her.pieces()).length).toBe(2);
  expect(new Set(asked)).toEqual(new Set(['/api/voice-file/demo/demo-luna-v2.mp3']));
  expect(await her.silent()).toEqual([{ short: true, loop: true, paused: false }]);
});

test('choosing a girl: her greeting, then the samples of voices', async ({ page, request }) => {
  const asked = await ownRecordings(page);
  await page.route('**/api/companions/templates', async (r) => {
    const res = await r.fetch(); const body = await res.json();
    body.templates.forEach((t) => { t.demo_audio_url = `${STORAGE}/demo/demo-x-v2.mp3`; });
    await r.fulfill({ response: res, json: body });
  });
  const her = await openApp(page, request, { hasSubscription: false, freeTierAvailable: false, taste: null, pickGirl: 'first' });
  await page.getByTestId('girl-card').first().click();
  await expect.poll(async () => (await her.pieces()).length).toBe(1);
  await page.getByRole('button', { name: /Aurora/ }).click();
  await expect.poll(async () => (await her.pieces()).length).toBe(2);
  expect((await her.pieces())[0].till, 'the greeting is cut off').toEqual(['now']);
  expect(asked).toEqual(['/api/voice-file/demo/demo-x-v2.mp3', '/api/voice-file/voice-preview-933563129e564b19a115bedd57b7406a.mp3']);
  expect((await her.silent()).length).toBe(1);
});

test('the server gives out recordings of the storage and nothing else', async () => {
  const seen = [];
  const storage = http.createServer((req, res) => {
    seen.push(req.url);
    if (!req.url.startsWith('/audio/0a')) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': mp3.length }); return res.end(mp3);
  });
  await new Promise((r) => { storage.listen(0, '127.0.0.1', r); });
  process.env.R2_PUBLIC_URL = `http://127.0.0.1:${storage.address().port}`;
  const app = require('express')();
  app.get(/^\/api\/voice-file\/(.+)$/, require('../server/src/stored-file').voiceFile);
  const ours = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const get = (p) => fetch(`http://127.0.0.1:${ours.address().port}/api/voice-file/${p}`);
  const good = await get('0a.mp3?v=2');
  expect(good.status).toBe(200);
  expect(good.headers.get('content-length')).toBe(String(mp3.length));
  expect(Buffer.from(await good.arrayBuffer()).equals(mp3)).toBe(true);
  expect((await get('none.mp3')).status).toBe(404);
  for (const p of ['..%2Fimages%2Fx.jpg', 'x.jpg', 'a/b/c.mp3', '%2e%2e/x.mp3']) expect((await get(p)).status, p).toBe(404);
  expect(seen).toEqual(['/audio/0a.mp3', '/audio/none.mp3']);
  ours.close(); storage.close();
});
