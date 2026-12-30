import SupportBanner from './SupportBanner'
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../lib/api';

// Apple 5.1.1(i)/5.1.2(i): who gets what and why, said before anything is sent, with «Not now» (#1482).
export function AiConsentText() {
  return (
    <div className="space-y-2 text-sm text-brand-text-secondary text-left">
      <p>Your girlfriend is an AI. To answer you, Lovetta sends data to these AI companies:</p>
      <ul className="list-disc pl-5 space-y-1">
        <li><b className="text-brand-text">OpenRouter</b> and the companies that run the AI model for it (Alibaba Cloud, DeepInfra, Parasail): your messages and recent chat, what she remembers about you, to write her replies.</li>
        <li><b className="text-brand-text">fal.ai</b>: descriptions of the photos and videos you ask for and the text she says aloud (voiced by ElevenLabs), to make her pictures and voice.</li>
        <li><b className="text-brand-text">OpenAI</b>: your voice messages, to turn them into text, and chat text for safety checks.</li>
        <li><b className="text-brand-text">Anthropic</b> (Claude): what you write to support, to help us answer, and some conversations and pictures, to find and fix problems.</li>
      </ul>
      <p>Your email and account details are not sent for replies, pictures or voice. You can turn this off any time in Profile. <a href="/privacy.html" target="_blank" rel="noreferrer" className="text-brand-accent underline">Privacy Policy</a></p>
    </div>
  );
}

/** Wraps the screens that talk to the AI. «Not now» leaves billing, profile and support open. */
export default function AiConsentGate({ children }) {
  const navigate = useNavigate();
  const [granted, setGranted] = useState(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    // Fail open on a network error: the server refuses AI calls without consent anyway.
    api.get('/api/user/ai-consent').then(({ data }) => setGranted(data.granted)).catch(() => setGranted(true));
  }, []);

  const answer = async (yes) => {
    setSaving(true);
    try {
      await api.put('/api/user/ai-consent', { granted: yes });
      if (yes) setGranted(true);
      else navigate('/profile');
    } catch {
      setSaving(false);
    }
  };

  if (granted === null) return null;
  if (granted) return children;
  return (
    <div data-testid="ai-consent" className="fixed inset-0 z-50 bg-brand-bg flex flex-col">
      <div className="flex-1 min-h-0 overflow-y-auto app-page-gutter" style={{ paddingTop: 'calc(env(safe-area-inset-top) + 32px)' }}>
        <div className="max-w-md mx-auto pb-4">
          <h2 className="text-xl font-bold text-brand-text text-center mb-4">Before you chat: AI data sharing</h2>
          <AiConsentText />
          <SupportBanner className="mt-4" />
        </div>
      </div>
      <div className="app-page-gutter pt-2" style={{ paddingBottom: 'calc(env(safe-area-inset-bottom) + 16px)' }}>
        <div className="max-w-md mx-auto space-y-2">
          <button type="button" disabled={saving} onClick={() => answer(true)} className="w-full py-3 rounded-xl bg-brand-accent text-white font-semibold disabled:opacity-50">I agree</button>
          <button type="button" disabled={saving} onClick={() => answer(false)} className="w-full py-3 rounded-xl border border-brand-border text-brand-text text-sm">Not now</button>
        </div>
      </div>
    </div>
  );
}
