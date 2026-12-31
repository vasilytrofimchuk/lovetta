import { useRef, useState, useCallback, useEffect } from 'react';
import { voicePreviewUrl } from '../lib/voices';
import { playAudio, stopAudio } from '../lib/audioManager';

export default function useVoicePreview() {
  const mineRef = useRef(null); // the sample that sounds now, if it is ours
  const [playingId, setPlayingId] = useState(null);

  useEffect(() => () => { if (mineRef.current) stopAudio(); }, []);

  const play = useCallback((voiceId) => {
    // Toggle off if same voice clicked while playing
    if (mineRef.current === voiceId) { stopAudio(); return; }

    const over = () => { mineRef.current = null; setPlayingId(null); };
    playAudio(voicePreviewUrl(voiceId), { meta: { source: 'preview', voice_id: voiceId }, onEnded: over, onError: over, onStop: over });
    mineRef.current = voiceId;
    setPlayingId(voiceId);
  }, []);

  return { playingId, play };
}
