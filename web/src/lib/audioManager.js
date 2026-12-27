/**
 * Global audio manager — ensures only one audio plays at a time.
 * Tracks the current playing Audio object so any part of the app can stop it.
 */
import { track } from './track'

let currentAudio = null;
let onStopCallback = null;

/** `meta` goes to the journal with voice_played / voice_failed (source, message_id). */
export function playAudio(url, { onEnded, onError, meta = {} } = {}) {
  stopAudio(); // Stop anything currently playing

  const audio = new Audio(url);
  currentAudio = audio;
  let failed = false;

  // Both the 'error' event and the rejected play() arrive for one broken file. When the
  // person stopped it (or another voice took over) currentAudio is someone else: no failure.
  const fail = (reason) => {
    if (failed) return;
    failed = true;
    if (currentAudio === audio) {
      currentAudio = null;
      track('voice_failed', { ...meta, reason });
    }
    onError?.();
    onStopCallback?.();
  };

  audio.addEventListener('ended', () => {
    if (currentAudio === audio) currentAudio = null;
    onEnded?.();
    onStopCallback?.();
  });
  audio.addEventListener('error', () => fail(`media_${audio.error?.code || 0}`));

  audio.play()
    .then(() => track('voice_played', meta))
    .catch((err) => fail(err?.name === 'NotAllowedError' ? 'autoplay_blocked' : (err?.name || 'play')));

  return audio;
}

export function stopAudio() {
  if (currentAudio) {
    const audio = currentAudio;
    currentAudio = null;
    audio.pause();
    audio.src = '';
    onStopCallback?.();
    return true; // was playing
  }
  return false;
}

export function isAudioPlaying() {
  return currentAudio !== null;
}

export function setOnStopCallback(cb) {
  onStopCallback = cb;
}
