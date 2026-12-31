/**
 * Voice recordings, played through Web Audio (tracker #2860, as in negotiate #2854).
 *
 * Never <audio> here: iPhone and Android take any recording in it longer than a second for a music player and put a
 * play/stop panel with the page's address on top of the screen. For the same reason never set
 * navigator.audioSession.type = 'playback'. What we lose with <audio> is given back below:
 *  - sound with the iPhone's silent switch on: a silent file goes round while a recording plays; under 0.95 s it is
 *    too short for that panel;
 *  - an early start: the first seconds are played as soon as they are here, the rest takes over when it arrives.
 */
import { apiUrl } from './api';
import hushUrl from './hush.mp3';

/** A recording of ours through our own server: code may read it there, the storage's own address lets only <audio> in. */
export const ownVoiceUrl = (url) => String(url).replace(/^https:\/\/pub-[0-9a-f]{32}\.r2\.dev\/audio\//, apiUrl('/api/voice-file/'));

const FIRST_BYTES = 16 * 1024; // about 1.3 s of our voice-over (96 kbit/s)
const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent)
  || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

let ctx = null;
let hush = null;
const playing = new Set();

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function context() {
  if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
  return ctx;
}

function silentLoop() {
  if (!IOS) return;
  if (!hush) { hush = new Audio(hushUrl); hush.loop = true; }
  hush.play().then(() => { if (!playing.size) hush.pause(); }).catch(() => { /* a page not touched yet */ });
}

/** Nothing plays: the phone gets its sound back, for the microphone above all. */
function rest() {
  if (playing.size) return;
  hush?.pause();
  if (ctx?.state === 'running') ctx.suspend().catch(() => {});
}

/** Call inside the tap when the recording is only asked for after it: Safari lets sound start from a tap. */
export function armSound() {
  try {
    silentLoop();
    context().resume().then(rest, () => {});
  } catch { /* no sound on this device */ }
}

// The first touch of the page lets later sound (automatic voice-over) start by itself.
const TOUCHES = ['touchend', 'click', 'keydown'];
function firstTouch() {
  TOUCHES.forEach((t) => document.removeEventListener(t, firstTouch, true));
  try { context().resume().then(rest, () => {}); } catch { /* no sound on this device */ }
}
TOUCHES.forEach((t) => document.addEventListener(t, firstTouch, true));

document.addEventListener('visibilitychange', () => {
  if (!IOS || !playing.size || !ctx) return;
  if (document.hidden) { hush?.pause(); ctx.suspend().catch(() => {}); }
  else { silentLoop(); ctx.resume().catch(() => {}); }
});

/** A context whose clock really goes: after a phone call or a recording an old one may stay stuck, then a new one is made. */
async function awake(wanted) {
  for (let attempt = 0; attempt < 2 && wanted(); attempt += 1) {
    const c = context();
    await Promise.race([c.resume().catch(() => {}), wait(800)]);
    if (c.state === 'running') {
      const from = c.currentTime;
      for (let i = 0; i < 20 && c.currentTime === from; i += 1) await wait(20);
      if (c.currentTime !== from) return c;
    }
    if (wanted() && ctx === c) { ctx = null; c.close?.()?.catch?.(() => {}); }
  }
  throw Object.assign(new Error('the sound is not allowed to start'), { name: 'NotAllowedError' });
}

const decode = (c, bytes) => new Promise((resolve, reject) => {
  // decodeAudioData takes the bytes away, so it gets a copy; old Safari knows only the callbacks
  c.decodeAudioData(bytes.slice().buffer, resolve, (e) => reject(e || new Error('decode')));
});

/** Seconds of real sound: a phone may fill up what has not arrived yet with zeros. */
function heard(buffer) {
  const x = buffer.getChannelData(0);
  let k = x.length;
  while (k && x[k - 1] === 0) k -= 1;
  return k / buffer.sampleRate;
}

/**
 * Plays a recording. onStart — it is heard; then exactly one of onEnded / onError(reason) is called, and neither after stop().
 * @returns {{ stop: () => void }}
 */
export function playSound(url, { onStart, onEnded, onError } = {}) {
  const abort = typeof AbortController === 'undefined' ? null : new AbortController();
  let source = null;
  let done = false;

  const finish = (after) => {
    if (done) return;
    done = true;
    playing.delete(sound);
    abort?.abort();
    if (source) { source.onended = null; try { source.stop(); } catch { /* not started */ } source.disconnect(); }
    rest();
    after?.();
  };
  const sound = { stop: () => finish() };
  playing.add(sound);
  silentLoop();

  (async () => {
    const ready = awake(() => !done); // inside the tap, while the file is on its way
    ready.then(() => { if (done) rest(); }, () => {});
    const res = await fetch(ownVoiceUrl(url), abort ? { signal: abort.signal } : undefined);
    if (!res.ok) throw new Error('load');

    let zero = 0; // the context's time at which the recording's second 0 is
    let limit = 0; // up to which second of the recording the current piece goes
    /** The recording from its start up to here, decoded: it takes over from the shorter piece at the same moment. */
    const takeOver = (c, buffer, whole) => {
      const exact = (t) => Math.round(t * c.sampleRate) / c.sampleRate;
      const at = exact(c.currentTime + (source ? 0.03 : 0.005));
      if (!source) zero = at;
      else if (at - zero > limit) zero = exact(at - limit); // the piece ran out before the rest came
      const next = c.createBufferSource();
      next.buffer = buffer;
      next.connect(c.destination);
      const first = !source;
      if (source) { source.onended = null; source.stop(at); }
      source = next;
      limit = whole ? buffer.duration : exact(Math.max(0, heard(buffer) - 0.1)); // the last frame of a piece is cut
      next.start(at, at - zero);
      if (whole) next.onended = () => finish(onEnded);
      else next.stop(zero + limit);
      if (first) onStart?.();
    };

    const reader = res.body?.getReader?.();
    let bytes = new Uint8Array(0);
    let tried = 0;
    while (reader) {
      const { done: over, value } = await reader.read();
      if (over) break;
      const more = new Uint8Array(bytes.length + value.length);
      more.set(bytes); more.set(value, bytes.length); bytes = more;
      const total = Number(res.headers.get('content-length')) || 0;
      if (total && bytes.length >= total) continue; // all here
      const runsOut = !source || zero + limit - ctx.currentTime < 1;
      if (bytes.length - tried >= FIRST_BYTES && runsOut) {
        tried = bytes.length;
        const c = await ready;
        const piece = await decode(c, bytes).catch(() => null); // a piece that cannot be read waits for the whole
        if (done) return;
        if (piece && heard(piece) > limit + 0.5) takeOver(c, piece, false);
      }
    }
    if (!reader) bytes = new Uint8Array(await res.arrayBuffer());
    const c = await ready;
    const whole = await decode(c, bytes);
    if (!done) takeOver(c, whole, true);
  })().catch((err) => finish(() => onError?.(err?.name === 'NotAllowedError' ? err.name : 'load')));

  return sound;
}
