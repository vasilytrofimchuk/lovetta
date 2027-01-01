import { useEffect, useState, useCallback, useRef } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import useChat from '../hooks/useChat';
import ChatHeader from '../components/chat/ChatHeader';
import MessageList from '../components/chat/MessageList';
import ChatInput from '../components/chat/ChatInput';
import CompanionSheet from '../components/chat/CompanionSheet';
import ReportModal from '../components/chat/ReportModal';
import { isAudioLoading } from '../lib/tts';
import TodayBar from '../components/chat/TodayBar';
import { askForPush } from '../lib/pushState';
import PlanModal from '../components/PlanModal';
import FreeLimitPopup from '../components/FreeLimitPopup';
import { isCapacitor } from '../lib/platform';
import { isPaywallError } from '../lib/paywall';
import { getAppPageHeight } from '../lib/layout';
import api from '../lib/api';
import { playAudio as globalPlayAudio, stopAudio as globalStopAudio, isAudioPlaying, setOnStopCallback } from '../lib/audioManager';
import { waitForMessageAudio } from '../lib/tts';
import { track } from '../lib/track';

export default function ChatPage() {
  const { companionId } = useParams();
  const navigate = useNavigate();
  const nativePlatform = isCapacitor();
  const pageHeight = getAppPageHeight(nativePlatform);
  const [searchParams, setSearchParams] = useSearchParams();
  const {
    messages, companion, setCompanion, loading, streaming, streamingText,
    hasMore, error, tipPromoMessage,
    mediaLoading, mediaLoadingType, showMediaButton,
    lastAssistantMessageId, setLastAssistantMessageId,
    loadChat, loadMore, sendMessage, triggerNext, requestMedia, dismissTip, clearError, takeDailyPhoto, tasteLeft, closed,
  } = useChat(companionId);
  const [showSheet, setShowSheet] = useState(false);
  const [today, setToday] = useState(null);
  const [takingPhoto, setTakingPhoto] = useState(false);
  const [showReport, setShowReport] = useState(false);
  const [showPlanFromLimit, setShowPlanFromLimit] = useState(false);
  const [scrollTrigger, setScrollTrigger] = useState(0);
  const [planSurface, setPlanSurface] = useState('chat_limit');
  const inTaste = tasteLeft !== null; // three messages with her before the paywall; auto-play, dictation and «next» belong to the subscription (#1772)
  const [tipSent, setTipSent] = useState(null); // { amount }

  // Welcome flow B: when ?firstSession=1, the user landed here directly from signup.
  const isFirstSession = searchParams.get('firstSession') === '1';
  const [showFirstSessionChip, setShowFirstSessionChip] = useState(isFirstSession);

  // Auto-audio: state + ref
  const [autoAudio, setAutoAudio] = useState(false);
  const [audioPlaying, setAudioPlaying] = useState(false);
  const autoAudioRef = useRef(false);
  const playedAutoIdsRef = useRef(new Set());
  useEffect(() => {
    api.get('/api/user/preferences').then(({ data }) => {
      const val = !!data.auto_audio;
      autoAudioRef.current = val;
      setAutoAudio(val);
    }).catch(() => {});
  }, []);

  // Track audio playing state via global manager
  useEffect(() => {
    setOnStopCallback(() => setAudioPlaying(false));
    return () => setOnStopCallback(null);
  }, []);

  const toggleAutoAudio = useCallback(() => {
    setAutoAudio(prev => {
      const newVal = !prev;
      autoAudioRef.current = newVal;
      if (!newVal) globalStopAudio();
      api.put('/api/user/preferences', { auto_audio: newVal }).catch(() => {
        autoAudioRef.current = prev;
        setAutoAudio(prev);
      });
      return newVal;
    });
  }, []);

  // Stop all audio when leaving chat or switching companions
  useEffect(() => {
    return () => globalStopAudio();
  }, [companionId]);

  useEffect(() => {
    playedAutoIdsRef.current.clear();
  }, [companionId]);

  useEffect(() => {
    if (!autoAudioRef.current || !lastAssistantMessageId || inTaste) return;
    if (playedAutoIdsRef.current.has(lastAssistantMessageId)) return;

    let cancelled = false;
    playedAutoIdsRef.current.add(lastAssistantMessageId);

    const playNext = () => {
      // Find next assistant message after current that hasn't been played
      const currentIdx = messages.findIndex(m => m.id === lastAssistantMessageId);
      for (let i = currentIdx + 1; i < messages.length; i++) {
        if (messages[i].role === 'assistant' && !playedAutoIdsRef.current.has(messages[i].id)) {
          setLastAssistantMessageId(messages[i].id);
          return;
        }
      }
      setAudioPlaying(false);
    };

    (async () => {
      try {
        const data = await waitForMessageAudio(lastAssistantMessageId, {
          timeoutMs: 20000,
          source: 'auto',
        });
        const audioUrl = data?.audioUrl;

        if (!audioUrl || cancelled || !autoAudioRef.current) {
          playedAutoIdsRef.current.delete(lastAssistantMessageId);
          return;
        }

        globalPlayAudio(audioUrl, {
          meta: { source: 'auto', message_id: lastAssistantMessageId },
          onEnded: () => { if (!cancelled) playNext(); },
          onError: () => setAudioPlaying(false),
        });
        setAudioPlaying(true); // after it: a voice it cut off says «stopped»
      } catch (err) {
        track('voice_failed', {
          source: 'auto', message_id: lastAssistantMessageId,
          reason: err.response?.data?.code === 'media_blocked' ? 'resting' : 'not_ready',
        });
        playedAutoIdsRef.current.delete(lastAssistantMessageId);
        if (!cancelled) setAudioPlaying(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [messages, lastAssistantMessageId]);

  // Stop on visibility change (app backgrounded)
  useEffect(() => {
    const handleVisibility = () => { if (document.hidden) globalStopAudio(); };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      globalStopAudio();
    };
  }, []);

  const scrollToBottom = useCallback(() => {
    setScrollTrigger(n => n + 1);
  }, []);

  const handleTipSuccess = useCallback((result) => {
    if (result?.amount) setTipSent({ amount: result.amount });
    loadChat();
    setTimeout(scrollToBottom, 100);
  }, [loadChat, scrollToBottom]);

  // Handle tip=success/cancel query param — reload chat to show server-inserted thank-you message
  useEffect(() => {
    const tip = searchParams.get('tip');
    if (tip) {
      const tipAmount = parseFloat(searchParams.get('tip_amount'));
      searchParams.delete('tip');
      searchParams.delete('tip_amount');
      setSearchParams(searchParams, { replace: true });
      if (tip === 'success') {
        if (tipAmount > 0) setTipSent({ amount: tipAmount });
        loadChat();
      }
    }
  }, [searchParams, setSearchParams, loadChat]);

  const handleSend = useCallback((content) => {
    if (tasteLeft === 0) { // nothing left before the paywall: the plans at once, his words stay in the field (#2236)
      setPlanSurface('taste_end');
      setShowPlanFromLimit(true);
      return false;
    }
    sendMessage(content);
    setTimeout(scrollToBottom, 50);
    return true;
  }, [sendMessage, scrollToBottom, tasteLeft]);

  const handleTriggerNext = useCallback(() => {
    triggerNext();
    setTimeout(scrollToBottom, 50);
  }, [triggerNext, scrollToBottom]);

  const handleRequestMedia = useCallback(() => {
    requestMedia();
    setTimeout(scrollToBottom, 50);
  }, [requestMedia, scrollToBottom]);

  // Relationship, photo of the day and surprise countdown; refreshed as the talk goes on.
  const userMessageCount = messages.filter(m => m.role === 'user').length;
  const refreshToday = useCallback(() => {
    api.get(`/api/chat/${companionId}/today`).then(({ data }) => setToday(data)).catch(() => {});
  }, [companionId]);
  useEffect(() => { setToday(null); }, [companionId]);
  useEffect(() => { refreshToday(); }, [refreshToday, userMessageCount]);

  // After her third reply she asks whether she may text him first.
  const last = messages[messages.length - 1];
  useEffect(() => {
    if (loading || streaming || userMessageCount < 3 || inTaste || last?.role !== 'assistant' || !companion) return;
    const timer = setTimeout(() => askForPush({ name: companion.name, avatarUrl: companion.avatar_url, reason: 'chat' }), 2500);
    return () => clearTimeout(timer);
  }, [loading, streaming, userMessageCount, inTaste, last?.role, companion?.id]);

  // Her last free reply is on the screen: time to read it and look at the selfie, then the plans.
  const tasteOver = tasteLeft === 0 && !loading && !streaming;
  useEffect(() => {
    if (!tasteOver) return;
    let timer = setTimeout(function open() {
      // He is listening to her: the plans wait until she has finished.
      if (isAudioPlaying() || isAudioLoading()) { timer = setTimeout(open, 1500); return; }
      setPlanSurface('taste_end');
      setShowPlanFromLimit(true);
    }, 8000);
    return () => clearTimeout(timer);
  }, [tasteOver]);

  const handleDailyPhoto = useCallback(async () => {
    setTakingPhoto(true);
    await takeDailyPhoto();
    setTakingPhoto(false);
    refreshToday();
    setTimeout(scrollToBottom, 50);
  }, [takeDailyPhoto, refreshToday, scrollToBottom]);

  useEffect(() => {
    loadChat();
  }, [loadChat]);

  // Auto-play intro message on first visit when auto_audio is on
  useEffect(() => {
    if (loading || !messages.length || !autoAudioRef.current) return;
    // Find the first assistant message (intro) and trigger auto-play
    const firstAssistant = messages.find(m => m.role === 'assistant');
    if (firstAssistant && !playedAutoIdsRef.current.has(firstAssistant.id)) {
      setLastAssistantMessageId(firstAssistant.id);
    }
  }, [loading, messages.length]);

  if (loading) {
    return (
      <div className="bg-brand-bg flex items-center justify-center" style={{ height: pageHeight }}>
        <div className="text-brand-muted">Loading chat...</div>
      </div>
    );
  }


  return (
    <div
      data-testid="chat-page"
      className="bg-brand-bg flex flex-col w-full overflow-hidden"
      style={{ height: pageHeight }}
    >
      <ChatHeader companion={companion} onCompanionTap={() => setShowSheet(true)} autoAudio={autoAudio} onToggleAutoAudio={inTaste ? null : toggleAutoAudio} relationship={today?.relationship} />
      <TodayBar today={today} taking={takingPhoto} onTakePhoto={handleDailyPhoto} onOpenGift={() => setShowSheet(true)} />

      {/* Welcome flow B first-session chip — dismissible hint after auto-provisioning. */}
      {showFirstSessionChip && !inTaste && (
        <div className="app-page-gutter pt-2">
          <div className="bg-brand-surface border border-brand-border rounded-lg px-3 py-2 flex items-center justify-between gap-3">
            <p className="text-xs text-brand-text-secondary">Tap her avatar to explore other girlfriends.</p>
            <button
              onClick={() => {
                setShowFirstSessionChip(false);
                // Strip the firstSession flag so a reload doesn't re-show the chip.
                const next = new URLSearchParams(searchParams);
                next.delete('firstSession');
                setSearchParams(next, { replace: true });
              }}
              className="text-brand-muted text-xs px-2 py-1 hover:text-brand-text-secondary"
              aria-label="Dismiss"
            >Dismiss</button>
          </div>
        </div>
      )}

      <MessageList
        messages={messages}
        streaming={streaming}
        streamingText={streamingText}
        hasMore={hasMore}
        onLoadMore={loadMore}
        onTriggerNext={handleTriggerNext}
        showNextButton={!streaming && !inTaste}
        scrollTrigger={scrollTrigger}
        tipPromoMessage={tipPromoMessage}
        onDismissTip={dismissTip}
        onTipSuccess={handleTipSuccess}
        onUpgrade={() => setShowPlanFromLimit(true)}
        companionId={companionId}
        tipSent={tipSent}
        companionName={companion?.name}
        mediaLoading={mediaLoading}
        mediaLoadingType={mediaLoadingType}
        showMediaButton={showMediaButton && !inTaste}
        onRequestMedia={handleRequestMedia}
        companionAvatarUrl={companion?.avatar_url}
      />

      {/* Error banner */}
      {error && !isPaywallError(error) && (
        <div className="app-page-gutter py-2 bg-brand-error/10 border-t border-brand-error/20 text-center">
          <span className="text-sm text-brand-error">{error}</span>
        </div>
      )}

      <ChatInput
        onSend={handleSend}
        disabled={streaming || closed}
        voice={!inTaste}
        audioPlaying={audioPlaying}
        onStopAudio={globalStopAudio}
      />

      {showSheet && (
        <CompanionSheet
          today={today}
          companion={companion}
          onClose={() => setShowSheet(false)}
          onReport={() => { setShowSheet(false); setShowReport(true); }}
          onUpdate={(updated) => setCompanion(updated)}
          onDelete={() => navigate('/')}
          onTipSuccess={handleTipSuccess}
        />
      )}

      {showReport && (
        <ReportModal
          companionId={companionId}
          onClose={() => setShowReport(false)}
        />
      )}

      <FreeLimitPopup
        isOpen={isPaywallError(error) && !showPlanFromLimit}
        reason={error}
        onUpgrade={() => setShowPlanFromLimit(true)}
        onClose={() => { setShowPlanFromLimit(false); clearError(); }}
      />

      <PlanModal
        isOpen={showPlanFromLimit}
        onClose={() => { setShowPlanFromLimit(false); clearError(); }}
        onSuccess={() => { setShowPlanFromLimit(false); clearError(); loadChat(); }}
        surface={planSurface}
        companionId={companionId}
      />
    </div>
  );
}
