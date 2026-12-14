import { useState } from 'react';
import { useAuth } from '../contexts/AuthContext';
import api from '../lib/api';

// Shown when mail to the account address bounced: lets the user fix a mistyped address.
export default function EmailProblemBanner() {
  const { user, refreshUser } = useAuth();
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [suggestion, setSuggestion] = useState('');
  const [done, setDone] = useState(false);

  if (!user || !user.email_undeliverable || user.auth_provider !== 'email') return null;

  async function save(value) {
    setBusy(true); setError(''); setSuggestion('');
    try {
      await api.post('/api/auth/change-email', { email: value });
      setDone(true);
      await refreshUser();
    } catch (err) {
      setError(err?.response?.data?.error || 'Could not save the address');
      setSuggestion(err?.response?.data?.suggestion || '');
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return <div className="bg-brand-card border border-brand-accent/30 rounded-xl p-4 mb-4 text-sm text-brand-text">Saved. We sent a confirmation link to your new address.</div>;
  }

  return (
    <div className="bg-brand-card border border-brand-accent/30 rounded-xl p-4 mb-4" data-testid="email-problem-banner">
      <p className="text-sm font-medium text-brand-text mb-1">Your email didn't receive our message</p>
      <p className="text-sm text-brand-text-secondary mb-3">
        We couldn't deliver mail to {user.email}. Check the address for a typo and enter the correct one.
      </p>
      <div className="flex items-end gap-2">
        <input
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="your@email.com"
          className="flex-1 min-w-0 px-3 py-2.5 bg-brand-surface border border-brand-border rounded-xl text-brand-text text-[16px]"
        />
        <button
          type="button"
          disabled={busy || !email.trim()}
          onClick={() => save(email.trim())}
          className="px-4 py-2.5 bg-brand-accent text-white text-sm font-medium rounded-xl hover:bg-brand-accent-hover flex-shrink-0 disabled:opacity-50"
        >
          Save
        </button>
      </div>
      {error && <p className="text-sm text-red-400 mt-2">{error}</p>}
      {suggestion && (
        <button type="button" className="text-sm text-brand-accent mt-1 underline" onClick={() => save(suggestion)}>
          Use {suggestion}
        </button>
      )}
    </div>
  );
}
