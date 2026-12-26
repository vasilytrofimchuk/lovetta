import { useEffect, useLayoutEffect, useRef } from 'react';
import MessageBubble from './MessageBubble';
import StreamingMessage from './StreamingMessage';
import TipPromoMessage from './TipPromoMessage';
import TipSentCard from './TipSentCard';

export default function MessageList({ messages, streaming, streamingText, hasMore, onLoadMore, onTriggerNext, showNextButton, scrollTrigger, tipPromoMessage, onDismissTip, onTipSuccess, onUpgrade, companionId, mediaLoading, mediaLoadingType, showMediaButton, onRequestMedia, companionAvatarUrl, tipSent, companionName, voice = true }) {
  const containerRef = useRef(null);
  const contentRef = useRef(null);
  const sentinelRef = useRef(null);
  // The chat stays on its last message until the person scrolls up themselves.
  const pinnedRef = useRef(true);
  const lastTopRef = useRef(0);
  const fromBottomRef = useRef(0); // reading position, kept when older messages are prepended
  const edgeRef = useRef({ first: null, last: null });

  const settle = () => {
    const el = containerRef.current;
    if (!el) return;
    if (pinnedRef.current) el.scrollTop = el.scrollHeight;
    lastTopRef.current = el.scrollTop;
    fromBottomRef.current = el.scrollHeight - el.scrollTop;
  };

  // Before paint: open at the end, follow new messages, hold the place when history arrives.
  useLayoutEffect(() => {
    const el = containerRef.current;
    const first = messages[0]?.id ?? null;
    const last = messages[messages.length - 1];
    const prev = edgeRef.current;
    edgeRef.current = { first, last: last?.id ?? null };
    // His own message always brings him back to the end.
    if (last && last.id !== prev.last && last.role === 'user') pinnedRef.current = true;
    if (el && !pinnedRef.current && prev.first !== null && first !== prev.first) {
      el.scrollTop = el.scrollHeight - fromBottomRef.current;
    }
    settle();
  }, [messages, streaming, streamingText, tipPromoMessage]);

  // Something he did (send, ask for a photo) — back to the end.
  useLayoutEffect(() => {
    if (!scrollTrigger) return;
    pinnedRef.current = true;
    settle();
  }, [scrollTrigger]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const handleScroll = () => {
      const { scrollTop, scrollHeight, clientHeight } = container;
      if (scrollHeight - scrollTop - clientHeight < 100) pinnedRef.current = true;
      // Only a person moves the chat upwards; our own jumps only go down.
      else if (scrollTop < lastTopRef.current) pinnedRef.current = false;
      lastTopRef.current = scrollTop;
      fromBottomRef.current = scrollHeight - scrollTop;
    };
    container.addEventListener('scroll', handleScroll, { passive: true });
    // Photos and videos get their height after they load; the screen itself also changes size.
    const observer = new ResizeObserver(settle);
    observer.observe(container);
    observer.observe(contentRef.current);
    return () => {
      container.removeEventListener('scroll', handleScroll);
      observer.disconnect();
    };
  }, []);

  // Infinite scroll up — load more when sentinel is visible
  useEffect(() => {
    if (!hasMore || !sentinelRef.current) return;
    const observer = new IntersectionObserver(
      ([entry]) => { if (entry.isIntersecting) onLoadMore?.(); },
      { root: containerRef.current, threshold: 0.1 }
    );
    observer.observe(sentinelRef.current);
    return () => observer.disconnect();
  }, [hasMore, onLoadMore]);

  return (
    <div className="flex-1 min-h-0 overflow-hidden relative">
      <div ref={containerRef} data-testid="chat-scroll" className="app-scroll-region h-full overflow-y-auto app-page-gutter py-4">
        <div ref={contentRef}>
        {/* Load more sentinel */}
        {hasMore && <div ref={sentinelRef} className="text-center text-brand-muted text-xs py-2">Loading earlier messages...</div>}

        {messages.map((msg, i) => {
          // Show tip card right before the last assistant message (the thank-you)
          const isLastMsg = i === messages.length - 1;
          const showTipCard = tipSent && isLastMsg && msg.role === 'assistant';
          return (
            <div key={msg.id}>
              {showTipCard && <TipSentCard amount={tipSent.amount} companionName={companionName} />}
              <MessageBubble message={msg} voice={voice} />
            </div>
          );
        })}

        {/* Tip promo message */}
        {tipPromoMessage && (
          <TipPromoMessage message={tipPromoMessage} companionId={companionId} onDismiss={onDismissTip} onTipSuccess={onTipSuccess} onUpgrade={onUpgrade} />
        )}

        {/* Streaming indicator */}
        {streaming && <StreamingMessage text={streamingText} mediaLoading={mediaLoading} mediaLoadingType={mediaLoadingType} avatarUrl={companionAvatarUrl} />}
        </div>
      </div>

      {/* Floating "ask for photo" button — above the bolt button */}
      {showMediaButton && !streaming && (
        <button
          onClick={onRequestMedia}
          className="absolute bottom-16 right-4 p-2.5 rounded-full bg-brand-surface border border-brand-border text-brand-muted hover:text-brand-accent hover:border-brand-accent shadow-lg transition-colors z-10"
          title="Ask for a photo"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
            <circle cx="8.5" cy="8.5" r="1.5" />
            <polyline points="21 15 16 10 5 21" />
          </svg>
        </button>
      )}

      {/* Floating "let her message" button — sticky over scroll area */}
      {showNextButton && !streaming && (
        <button
          onClick={onTriggerNext}
          className="absolute bottom-4 right-4 p-2.5 rounded-full bg-brand-surface border border-brand-border text-brand-muted hover:text-brand-accent hover:border-brand-accent shadow-lg transition-colors z-10"
          title="Let her message you"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
          </svg>
        </button>
      )}
    </div>
  );
}
