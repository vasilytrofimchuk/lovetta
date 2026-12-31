/**
 * Global audio manager — only one voice sounds at a time, and any part of the app can stop it.
 */
import { playSound } from './sound'
import { track } from './track'

let current = null;
let onStopCallback = null;

/**
 * `meta` goes to the journal with voice_played / voice_failed (source, message_id).
 * One of these is called: onEnded, onError, onStop (stopped, or another voice took over).
 */
export function playAudio(url, { onEnded, onError, onStop, meta = {} } = {}) {
  stopAudio(); // Stop anything currently playing

  const voice = { onStop };
  current = voice;
  const over = (tell) => {
    if (current === voice) current = null;
    tell?.();
    onStopCallback?.();
  };
  voice.sound = playSound(url, {
    onStart: () => track('voice_played', meta),
    onEnded: () => over(onEnded),
    onError: (reason) => {
      track('voice_failed', { ...meta, reason: reason === 'NotAllowedError' ? 'autoplay_blocked' : reason });
      over(onError);
    },
  });
  return voice;
}

export function stopAudio() {
  if (!current) return false;
  const voice = current;
  current = null;
  voice.sound.stop();
  voice.onStop?.();
  onStopCallback?.();
  return true; // was playing
}

export function isAudioPlaying() {
  return current !== null;
}

export function setOnStopCallback(cb) {
  onStopCallback = cb;
}
