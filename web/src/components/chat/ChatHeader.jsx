import { useNavigate } from 'react-router-dom';

const GRADIENT_COLORS = [
  ['#ec4899', '#8040e0'], ['#f06060', '#ec4899'], ['#6060f0', '#40a0e0'],
  ['#40c080', '#40a0e0'], ['#f0a040', '#f06060'], ['#a040e0', '#6060f0'],
];

function getGradient(name) {
  let hash = 0;
  for (let i = 0; i < (name || '').length; i++) hash = name.charCodeAt(i) + ((hash << 5) - hash);
  return GRADIENT_COLORS[Math.abs(hash) % GRADIENT_COLORS.length];
}

export default function ChatHeader({ companion, onCompanionTap, autoAudio, onToggleAutoAudio, relationship }) {
  const navigate = useNavigate();
  const [from, to] = getGradient(companion?.name || '');

  return (
    <div className="sticky top-0 z-10 bg-brand-bg/95 backdrop-blur-sm border-b border-brand-border app-page-gutter py-3">
      <div className="w-full flex items-center gap-3">
        <button onClick={() => navigate('/')}
          aria-label="Back to companions"
          title="Back to companions"
          className="text-brand-muted hover:text-brand-text transition-colors flex-shrink-0">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M19 12H5M12 19l-7-7 7-7" />
          </svg>
        </button>
        <button
          onClick={onCompanionTap}
          aria-label={`${companion?.name || 'Companion'} header`}
          className="flex items-center gap-3 min-w-0"
        >
          {companion?.avatar_url ? (
            <img src={companion.avatar_url} alt="" className="w-10 h-10 rounded-full object-cover flex-shrink-0" />
          ) : (
            <div className="w-10 h-10 rounded-full flex items-center justify-center text-white font-bold flex-shrink-0"
              style={{ background: `linear-gradient(135deg, ${from}, ${to})` }}>
              {(companion?.name || '?')[0]}
            </div>
          )}
          <div className="min-w-0 text-left">
            <div className="font-semibold text-brand-text truncate">{companion?.name || 'Loading...'}</div>
            <div className="text-xs text-brand-success truncate">
              online{relationship?.days > 0 && <span className="text-brand-muted"> · Day {relationship.days} · {relationship.name}</span>}
            </div>
          </div>
        </button>
        {onToggleAutoAudio && <button
          onClick={onToggleAutoAudio}
          aria-label={autoAudio ? 'Disable auto-play audio' : 'Enable auto-play audio'}
          title={autoAudio ? 'Auto-play on' : 'Auto-play off'}
          className={`ml-auto flex-shrink-0 p-2 rounded-full transition-colors ${
            autoAudio ? 'text-brand-accent' : 'text-brand-muted'
          }`}
        >
          {autoAudio ? (
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
              <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
              <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
            </svg>
          ) : (
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
              <line x1="23" y1="9" x2="17" y2="15" />
              <line x1="17" y1="9" x2="23" y2="15" />
            </svg>
          )}
        </button>}
      </div>
    </div>
  );
}
