import { useState, useEffect } from 'react';
import api from '../lib/api';
import { storeSubscriptionsUrl, storeName } from '../lib/appStore';

// Shown on «Manage Subscription» before the store's page (#1478): what stays with her and one
// optional question. Leaving stays one tap away and clearly visible. No prices or offers here.
export const CANCEL_REASONS = [
  ['price', 'Too expensive'],
  ['replies', "Her replies weren't what I wanted"],
  ['photos', 'Photos'],
  ['repetitive', 'She started repeating herself'],
  ['no_time', "I don't use it enough"],
  ['bugs', 'Something didn\'t work'],
  ['other', 'Something else'],
];

const track = (type, metadata) => api.post('/api/user/events', { type, metadata }).catch(() => {});
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export default function LeavingSheet({ subscription, onClose }) {
  const [girl, setGirl] = useState(null);
  const [reason, setReason] = useState(null);

  useEffect(() => {
    track('cancel_screen_shown', { plan: subscription?.plan });
    api.get('/api/billing/leaving-summary').then(({ data }) => setGirl(data.girl)).catch(() => {});
  }, []);

  const pick = (id) => {
    setReason(id);
    track('cancel_reason', { reason: id, plan: subscription?.plan });
  };
  const keep = () => {
    track('cancel_screen_kept', { reason });
    onClose();
  };
  const leave = async () => {
    // Give the event a moment to leave before the page does; never hold him longer than that.
    await Promise.race([track('cancel_screen_continued', { reason }), new Promise((r) => setTimeout(r, 600))]);
    window.location.href = storeSubscriptionsUrl();
    onClose();
  };

  const until = subscription?.currentPeriodEnd ? new Date(subscription.currentPeriodEnd).toLocaleDateString() : null;
  const name = girl?.name || 'her';

  return (
    <div data-testid="leaving-sheet" className="fixed inset-0 z-50 bg-brand-bg flex flex-col" role="dialog" aria-modal="true" aria-label="Before you go">
      <div className="flex-1 min-h-0 overflow-y-auto app-page-gutter" style={{ paddingTop: 'calc(env(safe-area-inset-top) + 20px)' }}>
        <div className="max-w-md mx-auto text-center pb-4">
          {girl?.avatarUrl && (
            <img src={girl.avatarUrl} alt={girl.name} className="w-24 h-24 rounded-full object-cover mx-auto mb-3 border-2 border-brand-accent" />
          )}
          <h2 className="text-xl font-bold text-brand-text mb-1">{girl ? `You and ${girl.name}` : 'Before you go'}</h2>
          {girl && (
            <p data-testid="leaving-facts" className="text-sm text-brand-text-secondary mb-3">
              {plural(girl.days, 'day')} together · {plural(girl.messages, 'message')}
              {girl.memories > 0 && <> · {plural(girl.memories, 'thing')} she remembers about you</>}
            </p>
          )}
          <div className="bg-brand-card border border-brand-border rounded-xl p-4 text-left text-sm text-brand-text-secondary space-y-2 mb-4">
            <p><span className="text-brand-text font-semibold">Stays:</span> your chat and what she remembers are saved in your account.</p>
            <p><span className="text-brand-text font-semibold">Pauses:</span> new messages, photos and voice with {name} {until ? `after ${until}` : 'when the paid period ends'}.</p>
          </div>
          <p className="text-sm text-brand-text mb-2">Thinking of leaving? What's the reason?</p>
          <div className="flex flex-wrap justify-center gap-2">
            {CANCEL_REASONS.map(([id, label]) => (
              <button key={id} type="button" aria-pressed={reason === id} onClick={() => pick(id)}
                className={`px-3 py-1.5 rounded-full border text-sm transition-colors ${reason === id
                  ? 'bg-brand-accent border-brand-accent text-white'
                  : 'border-brand-border text-brand-text-secondary'}`}>
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="app-page-gutter pt-2" style={{ paddingBottom: 'calc(env(safe-area-inset-bottom) + 16px)' }}>
        <div className="max-w-md mx-auto space-y-2">
          <button type="button" onClick={keep} className="w-full py-3 rounded-xl bg-brand-accent text-white font-semibold hover:bg-brand-accent-hover transition-colors">
            Stay with {name}
          </button>
          <button type="button" data-testid="leaving-continue" onClick={leave} className="w-full py-3 rounded-xl border border-brand-border text-brand-text text-sm">
            Continue to {storeName()} to cancel or change
          </button>
        </div>
      </div>
    </div>
  );
}
