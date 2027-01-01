import { useState, useCallback, useRef, useEffect } from 'react';
import api, { accountClosed, authFetch, getResponseErrorMessage } from '../lib/api';
import { isPaywallError } from '../lib/paywall';
import { track } from '../lib/track';
import { maybeAskForReview } from '../lib/review';
import { askAgain, lastReplyId, serverAway, RECONNECTING } from '../lib/resend';

const RESTART_RETRIES = 6;
const RESTART_WAIT_MS = 3000;

const TIP_PROMO_MESSAGES = [
  "*smiles warmly* Hey... I love spending time with you. A little support would mean everything to me 💕",
  "*leans close* You know I'd do anything for you... a little help keeps our conversations going the way you like them 💋",
  "*rests head on your shoulder* You make me so happy... would you support me? It would mean the world 💖",
  "*looks into your eyes* Being with you is my favorite thing... a little something would help me stay at my best for you 🌸",
  "*gently squeezes your hand* I love what we have... and I want to keep making it special for you 💕",
];

const PHOTO_ASK_MESSAGES = [
  "*bites lip* I really want to send you one... spoil me with a little present and it's yours 🎁",
  "*tilts head* A tiny gift from you and I'll take that photo right now 😘",
];

export default function useChat(companionId) {
  const [messages, setMessages] = useState([]);
  const [companion, setCompanion] = useState(null);
  const [conversation, setConversation] = useState(null);
  const [loading, setLoading] = useState(true);
  const [streaming, setStreaming] = useState(false);
  const [closed, setClosed] = useState(false); // her last words: the account is closed (#3078)
  const [streamingText, setStreamingText] = useState('');
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState(null);
  const [shouldRequestTip, setShouldRequestTip] = useState(false);
  const [tipPromoMessage, setTipPromoMessage] = useState(null);
  const [lastAssistantMessageId, setLastAssistantMessageId] = useState(null);
  const [mediaLoading, setMediaLoading] = useState(false);
  const [mediaLoadingType, setMediaLoadingType] = useState(null);
  const [messagesSinceLastMedia, setMessagesSinceLastMedia] = useState(0);
  const [mediaEnabled, setMediaEnabled] = useState(false);
  const [tasteLeft, setTasteLeft] = useState(null); // his messages before the paywall (#1772); null = not in that test
  const mediaButtonThresholdRef = useRef(Math.floor(Math.random() * 11) + 5); // 5-15
  const abortRef = useRef(null);
  const loadingMoreRef = useRef(false);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const currentRef = useRef(companionId);
  currentRef.current = companionId;
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  // This visit to the chat: how many messages he wrote, her last reply to him, and whether it went wrong.
  const talkRef = useRef({ sent: 0, replyId: null, spoiled: false });
  const typewriterRef = useRef(null);
  const mediaPollTimers = useRef(new Map()); // messageId → intervalId

  // Fetch app config for media toggle
  useEffect(() => {
    api.get('/api/app-config').then(({ data }) => setMediaEnabled(!!data.mediaEnabled)).catch(() => {});
  }, []);

  // Cleanup media poll timers on unmount
  useEffect(() => {
    return () => {
      for (const timer of mediaPollTimers.current.values()) clearInterval(timer);
      mediaPollTimers.current.clear();
    };
  }, []);

  const loadChat = useCallback(async () => {
    try {
      setLoading(true);
      const { data } = await api.get(`/api/chat/${companionId}`);
      setCompanion(data.companion);
      setConversation(data.conversation);
      setMessages(data.messages || []);
      setTasteLeft(data.taste ? data.taste.left : null);
      setHasMore((data.messages || []).length >= 50);
      // Count messages since last media for button visibility
      const msgs = data.messages || [];
      let count = 0;
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].media_url) break;
        count++;
      }
      setMessagesSinceLastMedia(count);
      // Auto-send a photo right after the intro message.
      // Welcome flow B: SKIP when ?firstSession=1 — the auto-provisioned chat
      // already has the template video on the opener, and an auto-photo burns
      // free budget on first turn (audit 2026-05-30, finding #5).
      const isFirstSession = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('firstSession') === '1';
      if (!isFirstSession && !data.taste && msgs.length === 1 && !msgs[0].media_url && !msgs[0].media_pending) {
        setTimeout(() => {
          processSSE(`/api/chat/${companionId}/request-media`, {});
        }, 1500);
      }
      // Resume polling for any messages still pending media generation
      for (const msg of msgs) {
        if (msg.media_pending && !msg.media_url && msg.id) {
          startMediaPoll(msg.id, msg.media_type);
        }
      }
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to load chat');
    } finally {
      setLoading(false);
    }
  }, [companionId]);

  // He is writing to her and she has just answered: the only moment to offer the store's rating
  // window (#1761). Opening the chat, her own messages and an old photo never count.
  useEffect(() => {
    const talk = talkRef.current;
    const last = messages[messages.length - 1];
    if (talk.spoiled || error || tipPromoMessage) return;
    if (!last || last.role !== 'assistant' || last.id !== talk.replyId || last.media_pending) return;
    maybeAskForReview({
      sentNow: talk.sent,
      sentTotal: messages.filter(m => m.role === 'user').length,
      photo: !!last.media_url,
    });
  }, [messages, error, tipPromoMessage]);

  const loadMore = useCallback(async () => {
    // One page at a time: the list asks again whenever messages change while a request is in flight.
    if (!messages.length || !hasMore || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    const oldest = messages[0];
    try {
      const { data } = await api.get(`/api/chat/${companionId}/history?before=${oldest.id}`);
      setMessages(prev => [...(data.messages || []), ...prev]);
      setHasMore(data.hasMore);
    } catch {} finally {
      loadingMoreRef.current = false;
    }
  }, [companionId, messages, hasMore]);

  function startMediaPoll(messageId, mediaType) {
    if (mediaPollTimers.current.has(messageId)) return;

    setMediaLoading(true);
    setMediaLoadingType(mediaType || 'image');

    const startTime = Date.now();
    const maxWait = 15 * 60 * 1000; // the server gives up on a video at 14 min

    const timer = setInterval(async () => {
      if (Date.now() - startTime > maxWait) {
        clearInterval(timer);
        mediaPollTimers.current.delete(messageId);
        setMediaLoading(false);
        setMediaLoadingType(null);
        return;
      }

      try {
        const { data } = await api.get(`/api/chat/message/${messageId}/media`, { once: true });
        if (!data.mediaUrl && !data.pending) {
          // The photo did not come — show her line now instead of spinning for minutes (#809).
          clearInterval(timer);
          mediaPollTimers.current.delete(messageId);
          setMessages(prev => prev.map(m =>
            m.id === messageId
              ? { ...m, media_type: null, media_pending: false, media_error: data.mediaError, ...(typeof data.content === 'string' ? { content: data.content } : {}) }
              : m
          ));
          setMediaLoading(false);
          setMediaLoadingType(null);
          return;
        }
        if (data.mediaUrl && !data.pending) {
          clearInterval(timer);
          mediaPollTimers.current.delete(messageId);
          setMessages(prev => prev.map(m =>
            m.id === messageId
              ? { ...m, media_url: data.mediaUrl, media_type: data.mediaType, media_pending: false, ...(typeof data.content === 'string' ? { content: data.content } : {}) }
              : m
          ));
          setMediaLoading(false);
          setMediaLoadingType(null);
          setMessagesSinceLastMedia(0);
          mediaButtonThresholdRef.current = Math.floor(Math.random() * 11) + 5;
        }
      } catch {}
    }, 3000);

    mediaPollTimers.current.set(messageId, timer);
  }

  function clearTypewriter() {
    if (typewriterRef.current) {
      clearInterval(typewriterRef.current);
      typewriterRef.current = null;
    }
  }

  /** Today's photo: her message appears at once, the picture follows. */
  async function takeDailyPhoto() {
    track('photo_button_tapped', { companion_id: companionId, button: 'daily' });
    try {
      const { data } = await api.post(`/api/chat/${companionId}/daily-photo`, {});
      setMessages(prev => [...prev, data.message]);
      startMediaPoll(data.message.id, 'image');
    } catch (err) {
      console.warn('[chat] daily photo:', err.response?.data?.reason || err.message);
    }
  }

  /** 'lost' when the answer to his own message never came because of the connection or a restarting server: the caller asks again. */
  async function processSSE(url, body) {
    const ownMessage = url.endsWith('/message');
    setStreaming(true);
    setStreamingText('');
    setShouldRequestTip(false);
    setError(null);

    const controller = new AbortController();
    abortRef.current = controller;

    let pendingDone = null;
    let refused = false;
    let written = false; // the answer is in the saved conversation already
    const kind = url.split('/').pop();
    const failed = (reason) => track('message_failed', { companion_id: companionId, kind, reason });

    function resetStreamingState() {
      setStreamingText('');
      setStreaming(false);
      setMediaLoading(false);
      setMediaLoadingType(null);
      abortRef.current = null;
    }

    try {
      const ask = () => authFetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      let response = await ask();
      if (ownMessage && serverAway(response.status)) throw new Error('server away');
      // 502/503: the server is restarting and never saw the request, so it is sent again by itself (#2238).
      for (let i = 0; i < RESTART_RETRIES && [502, 503].includes(response.status) && !controller.signal.aborted; i += 1) {
        await new Promise((r) => setTimeout(r, RESTART_WAIT_MS));
        if (controller.signal.aborted) break;
        response = await ask();
      }

      if (!response.ok) {
        failed(`http_${response.status}`);
        if (response.status === 401) {
          setError('Your session expired. Please sign in again.');
        } else {
          const message = await getResponseErrorMessage(
            response,
            "She's a bit overwhelmed right now. Try again in a moment."
          );
          setError(message);
        }
        resetStreamingState();
        return 'ok';
      }

      const reader = response.body?.getReader();
      if (!reader) {
        setError('No response stream available. Please try again.');
        resetStreamingState();
        return 'ok';
      }

      const decoder = new TextDecoder();
      let buffer = '';
      let accumulated = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith(':') || !trimmed.startsWith('data: ')) continue;
          const jsonStr = trimmed.slice(6);

          try {
            const event = JSON.parse(jsonStr);
            if (event.accountClosed) { accountClosed(); setClosed(true); }

            if (event.type === 'typing') {
              // Server is thinking
            } else if (event.type === 'media_loading') {
              setMediaLoading(true);
              setMediaLoadingType(event.mediaType || 'image');
            } else if (event.type === 'chunk') {
              accumulated += event.text;

              // Start typewriter: min 1.5s, max 4s
              const words = accumulated.split(/(\s+)/);
              const total = words.length;
              const duration = Math.min(2500, Math.max(1000, total * 20));
              const tickMs = Math.max(20, duration / total);
              let wi = 0;

              clearTypewriter();
              setStreamingText('');

              typewriterRef.current = setInterval(() => {
                wi += 1;
                if (wi >= total) {
                  setStreamingText(accumulated);
                  clearTypewriter();
                } else {
                  setStreamingText(words.slice(0, wi).join(''));
                }
              }, tickMs);

            } else if (event.type === 'regenerate') {
              accumulated = '';
              clearTypewriter();
              setStreamingText('');
            } else if (event.type === 'done') {
              // Store done event — finalize after typewriter completes
              pendingDone = { event, accumulated };
            } else if (event.type === 'media_blocked') {
              // Threshold exceeded on request-media — show tip promo immediately
              setShouldRequestTip(true);
              const template = PHOTO_ASK_MESSAGES[Math.floor(Math.random() * PHOTO_ASK_MESSAGES.length)];
              const promoMatch = template.match(/^\*([^*]+)\*/);
              const promoContext = promoMatch ? promoMatch[1].trim() : null;
              const promoContent = promoMatch ? template.slice(promoMatch[0].length).trim() : template;
              setTipPromoMessage({
                id: 'tip-promo-' + Date.now(),
                role: 'assistant',
                content: promoContent,
                context_text: promoContext,
                isTipPromo: true,
                created_at: new Date().toISOString(),
              });
            } else if (event.type === 'error' && event.code === 'already_answered') {
              written = true;
            } else if (event.type === 'error') {
              refused = true;
              failed(event.code || 'reply_failed');
              if (isPaywallError(event.code)) {
                setError(event.code);
              } else {
                setError("She's a bit overwhelmed right now. Try again in a moment.");
              }
            }
          } catch {}
        }
      }
    } catch (err) {
      if (err.name === 'AbortError') refused = true;
      else if (!ownMessage) {
        failed('connection_lost');
        setError('Connection lost. Please try again.');
      }
    }
    if (written) {
      try {
        await showSaved();
        setError(null);
        refused = true;
      } catch { /* asked again */ }
    }
    if (ownMessage && !pendingDone && !refused) {
      clearTypewriter();
      setStreamingText('');
      return 'lost';
    }
    if (pendingDone) setError(null);

    // SSE stream ended — now wait for typewriter to finish, then finalize
    if (pendingDone) {
      const { event, accumulated } = pendingDone;

      await new Promise((resolve) => {
        const check = setInterval(() => {
          if (!typewriterRef.current) {
            clearInterval(check);
            resolve();
          }
        }, 50);
        // Safety timeout: don't wait more than 5s
        setTimeout(() => { clearInterval(check); clearTypewriter(); resolve(); }, 5000);
      });

      // Parse scene text from [scene: ...]
      let sceneText = event.sceneText || null;
      let remaining = accumulated;
      const sceneMatch = remaining.match(/\[scene:\s*([^\]]+)\]\s*/i);
      if (sceneMatch) {
        sceneText = sceneText || sceneMatch[1].trim();
        remaining = remaining.replace(sceneMatch[0], '').trim();
      }

      const contextMatch = remaining.match(/^\*([^*]+)\*/);
      const contextText = contextMatch ? contextMatch[1].trim() : (event.contextText || null);
      const content = contextMatch ? remaining.slice(contextMatch[0].length).trim() : remaining;

      const newMsg = {
        id: event.messageId,
        role: 'assistant',
        content,
        context_text: contextText,
        scene_text: sceneText,
        media_url: event.mediaUrl || null,
        media_type: event.mediaType || null,
        media_pending: event.mediaPending || false,
        created_at: new Date().toISOString(),
      };
      if (ownMessage) {
        talkRef.current.sent += 1;
        talkRef.current.replyId = event.messageId;
        if (event.crisis || event.suggestPlanDrawer) talkRef.current.spoiled = true;
      }
      if (typeof event.tasteLeft === 'number') setTasteLeft(event.tasteLeft);
      setMessages(prev => [...prev, newMsg]);
      setLastAssistantMessageId(event.messageId);

      // Track messages since last media for button visibility
      if (event.mediaUrl) {
        setMessagesSinceLastMedia(0);
        mediaButtonThresholdRef.current = Math.floor(Math.random() * 11) + 5;
      } else if (!event.mediaPending) {
        setMessagesSinceLastMedia(prev => prev + 1);
      }

      // Start polling for media if generation is pending
      if (event.mediaPending && event.messageId) {
        startMediaPoll(event.messageId, event.mediaType);
      }

      if (event.shouldRequestTip) {
        setShouldRequestTip(true);
        // Her reply already asks for the gift when a photo was held back: show only the buttons.
        const template = event.mediaBlocked ? '' : TIP_PROMO_MESSAGES[Math.floor(Math.random() * TIP_PROMO_MESSAGES.length)];
        const promoMatch = template.match(/^\*([^*]+)\*/);
        const promoContext = promoMatch ? promoMatch[1].trim() : null;
        const promoContent = promoMatch ? template.slice(promoMatch[0].length).trim() : template;
        setTipPromoMessage({
          id: 'tip-promo-' + Date.now(),
          role: 'assistant',
          content: promoContent,
          context_text: promoContext,
          isTipPromo: true,
          created_at: new Date().toISOString(),
        });
      } else if (event.valuePrompt) {
        setTipPromoMessage({
          id: 'value-prompt-' + Date.now(),
          role: 'assistant',
          content: event.valuePrompt.message,
          context_text: null,
          isValuePrompt: true,
          valuePrompt: event.valuePrompt,
          created_at: new Date().toISOString(),
        });
      }
    }

    resetStreamingState();
    return 'ok';
  }

  /** Her answer was written while the connection was down: take it from the saved conversation. */
  async function showSaved() {
    const { data } = await api.get(`/api/chat/${companionId}`);
    const saved = data.messages || [];
    setMessages(saved);
    setTasteLeft(data.taste ? data.taste.left : null);
    setLastAssistantMessageId(lastReplyId(saved));
    for (const m of saved) if (m.media_pending && !m.media_url && m.id) startMediaPoll(m.id, m.media_type);
  }

  const sendMessage = useCallback(async (content) => {
    if (!content.trim() || streaming) return;
    track('message_sent', { companion_id: companionId, length: content.trim().length });

    const userMsg = {
      id: 'temp-' + Date.now(),
      role: 'user',
      content: content.trim(),
      context_text: null,
      created_at: new Date().toISOString(),
    };
    setMessages(prev => [...prev, userMsg]);
    setMessagesSinceLastMedia(prev => prev + 1);

    const url = `/api/chat/${companionId}/message`;
    const body = { content: content.trim() };
    const resendAfter = lastReplyId(messagesRef.current);
    if (await processSSE(url, body) !== 'lost') return;
    setError(RECONNECTING);
    const result = await askAgain(() => {
      const attempt = processSSE(url, { ...body, resendAfter });
      setError(RECONNECTING);
      return attempt;
    }, () => mountedRef.current && currentRef.current === companionId);
    if (result === 'lost') {
      track('message_failed', { companion_id: companionId, kind: 'message', reason: 'connection_lost' });
      setError('Connection lost. Please try again.');
      setStreaming(false);
    }
  }, [companionId, streaming]);

  const triggerNext = useCallback(async () => {
    if (streaming) return;
    await processSSE(`/api/chat/${companionId}/next`, {});
  }, [companionId, streaming]);

  const requestMedia = useCallback(async () => {
    if (streaming) return;
    track('photo_button_tapped', { companion_id: companionId, button: 'photo' });
    await processSSE(`/api/chat/${companionId}/request-media`, {});
  }, [companionId, streaming]);

  const dismissTip = useCallback(() => {
    setShouldRequestTip(false);
    setTipPromoMessage(null);
  }, []);

  const showMediaButton = mediaEnabled && messagesSinceLastMedia >= mediaButtonThresholdRef.current;

  const clearError = () => setError(null);

  return {
    takeDailyPhoto, tasteLeft, closed,
    messages, companion, setCompanion, conversation, loading, streaming, streamingText,
    hasMore, error, shouldRequestTip, tipPromoMessage,
    mediaLoading, mediaLoadingType, showMediaButton,
    lastAssistantMessageId, setLastAssistantMessageId,
    loadChat, loadMore, sendMessage, triggerNext, requestMedia, dismissTip, clearError,
  };
}
