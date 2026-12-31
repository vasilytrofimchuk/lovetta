import { useState, useRef, useCallback, useEffect } from 'react';
import { playAudio, stopAudio } from '../lib/audioManager';
import { armSound } from '../lib/sound';
import { waitForMessageAudio } from '../lib/tts';
import { track } from '../lib/track';

/**
 * Hook for TTS playback on a message.
 * Returns { state, toggle } where state is 'idle' | 'loading' | 'playing' | 'paused' | 'resting'.
 */
export default function useTTS(messageId, initialAudioUrl = null) {
  const [state, setState] = useState('idle');
  const urlRef = useRef(initialAudioUrl);
  const activeRef = useRef(null); // tracks if THIS hook's audio is the current one

  useEffect(() => {
    if (initialAudioUrl) urlRef.current = initialAudioUrl;
  }, [initialAudioUrl]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (activeRef.current) {
        stopAudio();
        activeRef.current = null;
      }
    };
  }, []);

  const toggle = useCallback(async () => {
    if (!messageId) return;

    // Playing → stop
    if (state === 'playing') {
      stopAudio();
      activeRef.current = null;
      setState('idle');
      return;
    }

    // Idle → fetch and play
    track('voice_tapped', { message_id: messageId });
    setState('loading');
    armSound(); // the file may come only after the tap is over

    try {
      let url = urlRef.current;
      if (!url) {
        const data = await waitForMessageAudio(messageId, { timeoutMs: 20000, source: 'manual' });
        url = data.audioUrl;
        if (!url) throw new Error(data.error || 'Audio not ready');
        urlRef.current = url;
      }

      activeRef.current = playAudio(url, {
        meta: { source: 'message', message_id: messageId },
        onEnded: () => { activeRef.current = null; setState('idle'); },
        onStop: () => { activeRef.current = null; setState('idle'); },
        // The next tap asks for the file again instead of repeating the one that would not play (#1863).
        onError: () => { urlRef.current = null; activeRef.current = null; setState('idle'); },
      });
      setState('playing');
    } catch (err) {
      console.error('[tts]', err);
      // Over the monthly cost limit the server speaks nothing new: say so instead of a dead button.
      const resting = err.response?.data?.code === 'media_blocked';
      track('voice_failed', { source: 'message', message_id: messageId, reason: resting ? 'resting' : 'not_ready' });
      setState(resting ? 'resting' : 'idle');
    }
  }, [messageId, state]);

  return { state, toggle };
}
