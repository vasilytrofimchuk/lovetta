import { useRef, useState, useCallback, useEffect } from 'react';
import { voicePreviewUrl } from '../lib/voices';
import { track } from '../lib/track';

export default function useVoicePreview() {
  const audioRef = useRef(null);
  const [playingId, setPlayingId] = useState(null);

  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current = null;
      }
    };
  }, []);

  const play = useCallback((voiceId) => {
    // Toggle off if same voice clicked while playing
    if (playingId === voiceId && audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
      setPlayingId(null);
      return;
    }

    // Stop previous
    if (audioRef.current) {
      audioRef.current.pause();
    }

    const audio = new Audio(voicePreviewUrl(voiceId));
    audio.addEventListener('ended', () => setPlayingId(null));
    let failed = false;
    const fail = () => {
      if (audioRef.current !== audio || failed) return; // stopped by the person
      failed = true;
      setPlayingId(null);
      track('voice_failed', { source: 'preview', voice_id: voiceId });
    };
    audioRef.current = audio;
    audio.addEventListener('error', fail);
    audio.play().then(() => track('voice_played', { source: 'preview', voice_id: voiceId })).catch(fail);
    setPlayingId(voiceId);
  }, [playingId]);

  return { playingId, play };
}
