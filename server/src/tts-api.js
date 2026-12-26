/**
 * TTS + STT API — text-to-speech (ElevenLabs Turbo v2.5 through fal; Fish.audio kept as a
 * switchable fallback, see ai.js) + OpenAI speech-to-text.
 * TTS: on-demand generation with R2 caching; emotion tags are for Fish.audio S2 and are
 * dropped for the fal voice.
 * STT: voice input transcription via OpenAI gpt-4o-mini-transcribe.
 */

const { Router } = require('express');
const { getPool } = require('./db');
const { authenticate } = require('./auth-middleware');
const { generateSpeech, transcribeSpeech } = require('./ai');
const { uploadBuffer } = require('./r2');
const consumption = require('./consumption');
const { getUserSubscription } = require('./billing');
const { paidFeatureAccess } = require('./access-gate');

const { requireAiConsent } = require('./ai-consent');

const router = Router();

function getAudioExtension(contentType = '') {
  const lower = String(contentType).toLowerCase();
  if (lower.includes('wav')) return 'wav';
  if (lower.includes('aac')) return 'aac';
  if (lower.includes('m4a')) return 'm4a';
  if (lower.includes('mp4')) return 'mp4';
  if (lower.includes('mp3') || lower.includes('mpeg')) return 'mp3';
  return 'webm';
}

// Fairy, Spark, Fizz, Honey, Blossom (#1672)
const REVOICED = new Set(['df5c6c19dca944918dcbd6f1368fd02f', 'b545c585f631496c914815291da4e893', '59e9dc1cb20c452584788a2690c80970',
  '8ef4a238714b45718ce04243307c57a7', '08b50a4cac844cea91a4b396bd1d10c3']);

// In-flight TTS requests: messageId → Promise<audioUrl>
// Prevents duplicate concurrent fish.audio calls for the same message
const ttsInFlight = new Map();

// Convert *actions* to fish.audio S2 emotion/sound tags
// Supported tags become [bracket tags], unsupported are stripped
function actionsToAudioTags(content) {
  return content.replace(/\*([^*]+)\*/g, (_, action) => {
    const lower = action.toLowerCase().trim();

    // Vocal sounds → fish.audio S2 tags
    if (/\bgiggles?\b|giggling/.test(lower)) return '[laughing] ';
    if (/\blaughs?\b|laughing/.test(lower)) return '[laughing] ';
    if (/\bchuckles?\b/.test(lower)) return '[laughing] ';
    if (/\bsighs?\b|sighing/.test(lower)) return '[sighing] ';
    if (/\bgasps?\b/.test(lower)) return '[surprised] ';
    if (/\bwhispers?\b|whispering/.test(lower)) return '[whispering] ';
    if (/\bmoans?\b|moaning/.test(lower)) return '[sighing] ';
    if (/\bpurrs?\b|purring/.test(lower)) return '[sighing] ';
    if (/\bcrying\b|cries\b|sobs?\b/.test(lower)) return '[sobbing] ';
    if (/\bexcited/.test(lower)) return '[excited] ';
    if (/\bhappil/.test(lower)) return '[happy] ';
    if (/\bsad\b|sorrowful/.test(lower)) return '[sad] ';
    if (/\bangr/.test(lower)) return '[angry] ';

    // Multi-word = stage direction → strip
    if (action.trim().includes(' ')) return '';
    // Single word, not a known action = emphasis (e.g. *felt*) → keep as plain text
    return action;
  }).replace(/\s+/g, ' ').trim();
}

// The app asks again every 2 seconds for 20: a line that failed twice is left alone for an hour,
// or each of those asks would be paid for (#1731).
const ttsFailures = new Map();
const TTS_MAX_FAILURES = 2;
function ttsGivenUp(messageId) {
  const f = ttsFailures.get(messageId);
  if (f && Date.now() - f.at > 3600000) { ttsFailures.delete(messageId); return false; }
  return !!f && f.n >= TTS_MAX_FAILURES;
}
function ttsFailed(messageId) {
  if (ttsFailures.size > 5000) ttsFailures.clear();
  ttsFailures.set(messageId, { n: (ttsFailures.get(messageId)?.n || 0) + 1, at: Date.now() });
}

// POST /api/chat/tts — generate audio for a message
router.post('/tts', authenticate, requireAiConsent, async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'No database' });

  try {
    const { messageId, source } = req.body || {};
    if (!messageId) return res.status(400).json({ error: 'messageId required' });

    // Verify message ownership via conversation → user
    const { rows: [msg] } = await pool.query(
      `SELECT m.id, m.content, m.role, c.user_id, c.companion_id
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE m.id = $1`,
      [messageId]
    );

    if (!msg) return res.status(404).json({ error: 'Message not found' });
    if (msg.user_id !== req.userId) return res.status(403).json({ error: 'Forbidden' });
    if (msg.role !== 'assistant') return res.status(400).json({ error: 'Only assistant messages can be played' });

    // No voice without a subscription, same as a message (card #538). 403 also stops the client's retry loop.
    // In the three messages before the paywall he may tap and hear her (#1776); auto-play stays paid.
    const taste = source === 'auto' ? null : await require('./taste').tasteLeft(pool, req.userId);
    const gate = taste?.companionId === msg.companion_id ? { blocked: false } : await paidFeatureAccess(req.userId, 'tts');
    if (gate.blocked) return res.status(403).json({ error: gate.code, code: gate.code });

    // Block auto-generated TTS when user has auto_audio disabled
    if (source === 'auto') {
      const { rows: [pref] } = await pool.query(
        'SELECT auto_audio FROM user_preferences WHERE user_id = $1',
        [req.userId]
      );
      if (!pref?.auto_audio) {
        return res.status(403).json({ error: 'Auto audio is disabled' });
      }
    }

    // Check R2 cache
    const R2_PUBLIC_URL = (process.env.R2_PUBLIC_URL || '').replace(/\/$/, '');
    // Lines these voices recorded before #1672 sound under 18: they are made again under a new name.
    const { rows: [voiced] } = await pool.query('SELECT voice_id FROM user_companions WHERE id = $1', [msg.companion_id]);
    const audioName = REVOICED.has(voiced?.voice_id) ? `${messageId}-v2` : messageId;
    const cachedUrl = `${R2_PUBLIC_URL}/audio/${audioName}.mp3`;

    try {
      const headRes = await fetch(cachedUrl, { method: 'HEAD' });
      if (headRes.ok) return res.json({ audioUrl: cachedUrl });
    } catch {}

    // Voice is the biggest paid cost: over the monthly cost limit nothing new is spoken, the same
    // limit that stops photos (audio already made above is still served). She asks for a gift.
    if (await consumption.checkMediaBlocked(req.userId, await getUserSubscription(req.userId))) {
      await consumption.askForTip(req.userId, { companionId: msg.companion_id });
      return res.status(403).json({ error: 'media_blocked', code: 'media_blocked' });
    }

    // Dedup: if same messageId is already being generated, wait for it
    if (ttsInFlight.has(messageId)) {
      try {
        const audioUrl = await ttsInFlight.get(messageId);
        return res.json({ audioUrl });
      } catch (err) {
        return res.status(500).json({ error: 'TTS generation failed' });
      }
    }

    // 403 is what stops the app from asking again.
    if (ttsGivenUp(messageId)) return res.status(403).json({ error: 'No voice for this message right now', code: 'tts_failed' });

    // Start generation and register the promise for dedup
    const generatePromise = (async () => {
      // Get companion voice
      const { rows: [companion] } = await pool.query(
        'SELECT voice_id FROM user_companions WHERE id = $1',
        [msg.companion_id]
      );
      let voiceId = companion?.voice_id || 'b089032e45db460fb1934ece75a8c51d';
      if (voiceId.length < 20) voiceId = 'b089032e45db460fb1934ece75a8c51d';

      const ttsText = actionsToAudioTags(msg.content);
      if (!ttsText) throw new Error('No speakable text');

      const { buffer, costUsd, credits, provider, model } = await generateSpeech(ttsText, voiceId);

      const { url: audioUrl } = await uploadBuffer(buffer, 'audio', {
        filename: audioName,
        extension: '.mp3',
        contentType: 'audio/mpeg',
      });

      await consumption.trackConsumption({
        userId: req.userId,
        companionId: msg.companion_id,
        provider: provider || 'fish_audio',
        model: model || 'fish_s2_pro',
        callType: 'tts',
        costUsd,
        metadata: { messageId, bytes: Buffer.byteLength(ttsText, 'utf8'), credits, voice: voiceId },
      });

      return audioUrl || cachedUrl;
    })();

    ttsInFlight.set(messageId, generatePromise);
    try {
      const audioUrl = await generatePromise;
      ttsFailures.delete(messageId);
      res.json({ audioUrl });
    } catch (err) {
      ttsFailed(messageId);
      throw err;
    } finally {
      ttsInFlight.delete(messageId);
    }
  } catch (err) {
    console.error('[tts] error:', err.message);
    res.status(500).json({ error: 'Failed to generate audio' });
  }
});

// POST /api/chat/stt — transcribe voice audio to text
router.post('/stt', authenticate, requireAiConsent, async (req, res) => {
  try {
    // Voice input is an AI call too: refused before reading the audio when there is no subscription (card #538).
    const gate = await paidFeatureAccess(req.userId, 'stt');
    if (gate.blocked) return res.status(403).json({ error: 'Subscribe to talk to her by voice', code: gate.code });

    // Expect raw audio body with content-type header
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const audioBuffer = Buffer.concat(chunks);

    if (!audioBuffer.length) return res.status(400).json({ error: 'No audio data' });

    const contentType = req.headers['content-type'] || 'audio/webm';
    const ext = getAudioExtension(contentType);

    const { text, durationSec, costUsd } = await transcribeSpeech(audioBuffer, `voice.${ext}`);
    res.json({ text });

    // Track STT credits (fire-and-forget)
    consumption.trackConsumption({
      userId: req.userId,
      provider: 'openai',
      model: 'gpt-4o-mini-transcribe',
      callType: 'stt',
      costUsd,
      metadata: { chars: text.length, audioBytes: audioBuffer.length, durationSec },
    }).catch(err => console.warn('[stt] consumption tracking failed:', err.message));
  } catch (err) {
    console.error('[stt] error:', err.message);
    res.status(500).json({ error: 'Failed to transcribe audio' });
  }
});

module.exports = router;
