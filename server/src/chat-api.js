/**
 * Chat API — SSE streaming chat with AI companions.
 * Integrates ai.js (OpenRouter streaming + age guard + content levels + consumption tracking).
 */

const { Router } = require('express');
const { getPool } = require('./db');
const { authenticate } = require('./auth-middleware');
const { detectPlatform, getMediaEnabled, getVideoEnabled, getPhotoLimit } = require('./content-levels');
const { alignPhotoRequest, asksClothes, withPlace, photoClothesNote, tooSoonForUnasked } = require('./photo-request');
const { namedThing, withThing, thingNote } = require('./photo-thing');
const { getUserSubscription, isSubscriptionActive } = require('./billing');
const { sendCompanionEmail, sendAppleReviewerTranscriptAlert } = require('./email');
const { isCompanionEmailDeliverable } = require('./email-deliverability');

const APPLE_REVIEWER_ID = '00000000-0000-0000-0000-000000001234';
let reviewerTranscriptTimer = null;
const { buildMemoryContext, buildUserContext, processMemory, rememberName } = require('./memory');
const { getEffectiveTextLevel, promisesTooMuch, honestRewrite, honestLine, goesInCircles, moveOn } = require('./content-levels');
const { parseMediaTags, generateOrReuseMedia, getMediaFailureLine, localizeLine, replyInHisLanguage, hisWords, detectMediaPromise, mediaFollowUpReason } = require('./media-chat');
const { truncateNatural, sceneLine, stripLectureOpener, stripActions, splitSpokenAction } = require('./text-trim');
const engagement = require('./engagement');
const { checkMediaBlocked, checkAccess, askForTip } = require('./consumption');
const tasteTest = require('./taste');
const { claimAnswer } = require('./resend');
const { asksIfAi, admitsAi, keepHonest, HONEST_NOTE, HONEST_LINE } = require('./honesty');
const { getRedis } = require('./redis');
const { sendPushNotification, brief } = require('./push');
const { reportPayerTrouble } = require('./payer-trouble');
const { logEvent, hasEvent, EVENT_TYPES } = require('./events');
const {
  analyzeUserMessage,
  buildAdaptivePrompt,
  buildAntiRepetitionPrompt,
  buildSceneContext,
  buildTabooPolicyPrompt,
  familyRoleNote,
  detectMediaIntent,
  repeatedPhotoAsk,
  nextLookAsk,
  sameLookAsk,
  dropHandover,
  dropCaption,
  isUnaskedVideoRepeat,
  isResponseTooSimilar,
  findRepeatedAction,
  needsRewrite,
  dropLeadingAction,
  maybeCreateValuePrompt,
  sanitizeMediaPromise,
  updateSceneState,
  updateUserStyleProfile,
} = require('./chat-intelligence');

const { requireAiConsent } = require('./ai-consent');
const hisAge = require('./his-age');
const { voiceNote } = require('./voice-request');

const router = Router();

// -- Per-user rate limiting via Redis --------------------------
const RECENT_MESSAGE_LIMIT = 30; // messages in AI context window
const RATE_LIMIT_MAX = 20;       // max requests
const RATE_LIMIT_WINDOW = 60;    // seconds

/** Enrich raw message rows with image annotations for AI context */
// Lines the app appends when a photo fails (media-chat.js FAILURE_LINES) — left out of what the
// model sees, or it starts inventing "my phone keeps freezing" while a photo is on its way.
const MEDIA_FAILURE_LINE_RE = /\n\n[^\n]*(?:camera|phone|photo|pic|video)[^\n]*(?:glitch|froze|frozen|didn['’]t save|got lost|didn['’]t come|limit|tomorrow|rest|needs a break)[^\n]*$/i;

/** His last lines: enough to tell the language he writes. */

let knownFailureLines = null;
/** Drops the line the app appended after a photo/video (any FAILURE_LINES entry, or older wording). */
function stripMediaFailureLine(text) {
  if (!knownFailureLines) {
    const { FAILURE_LINES } = require('./media-chat');
    knownFailureLines = new Set(Object.values(FAILURE_LINES).flatMap(pool => Object.values(pool).flat()));
  }
  const cut = text.lastIndexOf('\n\n');
  if (cut >= 0 && knownFailureLines.has(text.slice(cut + 2).trim())) return text.slice(0, cut);
  return text.replace(MEDIA_FAILURE_LINE_RE, '');
}

function formatMessagesForAI(rows) {
  // A turn refused by minor-safety (the player's message and the fixed refusal) is left out of what
  // the model sees: the model copied that blunt "No. Nothing involving …" into later replies.
  // (Stored without its *action*, so it is recognised by a phrase of the reply, not the whole text.)
  const { MINOR_SAFE_MARK } = require('./minor-safety');
  const isRefusal = (m) => m?.role === 'assistant' && String(m.content || '').includes(MINOR_SAFE_MARK);
  // After a refusal the scene starts over: everything up to the last refusal is dropped. Otherwise
  // the minor-safety context check kept seeing the same old turns and refused every later message,
  // even "Hey" (audit #809: runs of up to 16 identical refusals in 13 chats).
  let lastRefusal = -1;
  rows.forEach((m, i) => { if (isRefusal(m)) lastRefusal = i; });
  const kept = rows.slice(lastRefusal + 1);
  return kept.map(m => {
    let content = m.role === 'assistant'
      ? stripMediaFailureLine(stripLectureOpener(m.content || ''))
      : (m.content || '');
    if (m.media_url && m.role === 'assistant') {
      const label = m.media_type === 'video' ? 'video' : 'photo';
      // NOTE: no URL — otherwise the LLM mimics this pattern and hallucinates
      // fake URLs in its own responses, which render as dead links to the user.
      // "of myself, to him" — the bare "[I sent a video]" on her intro video made her later thank
      // the user for "his" video (07.11 review).
      content += `\n[I sent him a ${label} of myself]`;
    }
    return { role: m.role, content };
  });
}

function fallbackMediaDescription(mediaType, content) {
  const text = (content || '').toLowerCase();
  if (mediaType === 'video') return 'short flirty selfie video, moving naturally, looking at camera';
  // What she wears comes from his own words (alignPhotoRequest); here only the place and the mood.
  if (/\b(?:bed|bedroom|pillow|shower|bath|towel)\b/.test(text)) return 'cozy evening at home, soft lighting, playful smile, looking at camera';
  if (/\b(?:beach|pool|swim|bikini)\b/.test(text)) return 'at the beach, playful smile, looking at camera';
  if (text.includes('dress') || text.includes('outfit') || text.includes('wearing')) {
    return 'showing off outfit, posing playfully, looking at camera with a smile';
  }
  return 'a flirty selfie, looking at camera with a playful expression';
}

// -- Content quality telemetry ---------------------------------
// Pure helper: inspects the user-visible assistant text (excluding media)
// and returns zero or more quality flags for monitoring in Chat Insights.
// Never throws — wrapped defensively to protect the chat write path.
const GENERIC_REPLY_PHRASES = [
  'i love you babe',
  'i love you so much',
  'i love you too',
  'miss you',
  'miss you babe',
  'thinking of you',
  'thinking about you',
  'hey babe',
  'hi babe',
  'whats up babe',
  "what's up babe",
  'love you babe',
  'love you',
];

function computeContentQualityFlags(text) {
  const flags = [];
  try {
    const raw = typeof text === 'string' ? text : '';
    const trimmed = raw.trim();
    const len = trimmed.length;
    if (len > 0 && len < 10) flags.push('content_too_short');
    if (len > 1500) flags.push('long_reply');
    if (len > 0) {
      let emojiCount = 0;
      try {
        const matches = trimmed.match(/\p{Extended_Pictographic}/gu);
        emojiCount = matches ? matches.length : 0;
      } catch {
        emojiCount = 0;
      }
      // > 20% of chars are emoji glyphs
      if (emojiCount > 0 && emojiCount / len > 0.2) flags.push('high_emoji_density');
    }
    // Generic / no-concrete-detail: only flag short replies whose normalized
    // text equals (or is a trivial variant of) a generic phrase.
    if (len > 0 && len <= 60) {
      const normalized = trimmed
        .toLowerCase()
        .replace(/[\p{Extended_Pictographic}]/gu, '')
        .replace(/[^a-z0-9'\s]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (GENERIC_REPLY_PHRASES.includes(normalized)) {
        flags.push('no_concrete_detail');
      }
    }
  } catch {
    // never let telemetry break the chat path
  }
  return flags;
}

// Don't ask a free user to upgrade until they've actually engaged.
// On the very first turn, even a media-intent message shouldn't surface
// the upgrade card — first impression is too important.
const MIN_USER_MESSAGES_FOR_VALUE_PROMPT = 3;

// 07.11 chat review: upgrade cards landed on a bare "hi" after weeks away, glued to a refusal, and
// on top of a photo that was being sent anyway. None of those turns is the moment to ask.
const VALUE_PROMPT_GAP_HOURS = 12;

function pickValuePromptReason(analysis, userMessageCount, mediaRequest, { mediaDelivered = false, afterGap = false, refused = false } = {}) {
  if (userMessageCount < MIN_USER_MESSAGES_FOR_VALUE_PROMPT) return null;
  if (afterGap || refused || mediaDelivered) return null;
  if (analysis?.mediaIntent || mediaRequest) return 'media_request';
  if (analysis?.needsSceneState && userMessageCount >= 8) return 'long_scene';
  if (userMessageCount >= 20) return 'high_intent_20_messages';
  return null;
}

async function countUserMessages(pool, conversationId) {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS count FROM messages WHERE conversation_id = $1 AND role = 'user'`,
    [conversationId]
  );
  return rows[0]?.count || 0;
}

async function checkRateLimit(userId) {
  const redis = getRedis();
  if (!redis) return true; // no Redis = no rate limiting

  const key = `ratelimit:chat:${userId}`;
  try {
    const count = await redis.incr(key);
    if (count === 1) await redis.expire(key, RATE_LIMIT_WINDOW);
    return count <= RATE_LIMIT_MAX;
  } catch {
    return true; // fail open
  }
}

// -- Background media generation (non-blocking) ---------------

// A photo or video that has not arrived by then is given up on: the message gets her line and an
// error instead of staying «on its way» for ever (#809: one row pending since 2026-07-10).
const MEDIA_DEADLINE_MS = { image: 8 * 60 * 1000, video: 14 * 60 * 1000 };

function withDeadline(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 60000)} min`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

function mediaFailureReason(errMsg) {
  return /content[_\s-]?policy|nsfw|safety[_\s-]?check|inappropriate|forbidden|blocked|moderation|prohibited|flagged|black|blank/i.test(String(errMsg || ''))
    ? 'content_policy' : 'generation_error';
}

/**
 * The photo she is about to send, brought in line with his words and with what she sent a moment ago
 * (#1863). null — nobody asked and one just went out: seven pictures in two minutes read as a robot.
 */
async function fitMediaRequest(request, { asked = false, userText = '', spoken = '', recentMessages = [], platform, userId, companionId = '' }) {
  if (!request) return null;
  if (!asked && tooSoonForUnasked(recentMessages)) return null;
  const limit = await getPhotoLimit(platform, userId);
  const { description, closest } = alignPhotoRequest(asked ? userText : '', request.description, limit, companionId);
  // Something particular was expected: he asked in words, or she told him what she has on.
  const named = !!(asked && userText) || asksClothes(spoken);
  // Sandals, toes, hands: in the photo with her face, and looked for in the finished one (#2087).
  const thing = asked && request.type === 'image' ? namedThing(userText, request.description) : null;
  return { ...request, description: withPlace(withThing(description, thing), spoken), closest, asked, named, thing };
}

function replyFailed(userId, details) {
  logEvent(userId, EVENT_TYPES.REPLY_FAILED, details);
  reportPayerTrouble(userId, 'reply_failed', { code: details.code });
}

/** How each photo and video ended, for the player's journal: no text of the chat, only the outcome. */
function logMedia(opts, messageId, companion, mediaRequest, outcome) {
  logEvent(opts.userId, outcome.failed ? EVENT_TYPES.MEDIA_FAILED : EVENT_TYPES.MEDIA_READY, {
    message_id: messageId, companion_id: companion.id, type: mediaRequest.type, asked: !!mediaRequest.asked,
    closest: !!mediaRequest.closest, platform: opts.platform || null, ...outcome,
  });
  // A daily limit is not a breakdown; a picture that did not come out is.
  if (outcome.failed && (outcome.reason === 'generation_error' || (outcome.reason === 'content_policy' && mediaRequest.asked))) {
    reportPayerTrouble(opts.userId, 'media_failed', { reason: outcome.reason, type: mediaRequest.type, platform: opts.platform });
  }
}

/** «I dressed up for you — do you like it?» under ten photos in a row (#2614): one such line a day in a chat, her own words say the rest. */
async function saidToday(pool, messageId, reason) {
  const { rows } = await pool.query(
    `SELECT 1 FROM messages m JOIN messages e ON e.conversation_id = m.conversation_id AND e.id <> m.id
      WHERE m.id = $1 AND e.media_error = $2 AND e.created_at > NOW() - INTERVAL '24 hours' LIMIT 1`, [messageId, reason]);
  return rows.length > 0;
}

/** Photos and videos a restart of the server cut short are taken again when it is back (#2615), twice at most. */
async function resumePendingMedia(pool) {
  if (!pool) return 0;
  const { rows } = await pool.query(
    `UPDATE messages m SET media_request = jsonb_set(m.media_request, '{tries}', to_jsonb(COALESCE((m.media_request->>'tries')::int, 1) + 1))
       FROM conversations c
      WHERE c.id = m.conversation_id AND m.media_pending = TRUE AND m.media_url IS NULL AND m.media_request IS NOT NULL
        AND m.created_at > NOW() - INTERVAL '20 minutes' AND COALESCE((m.media_request->>'tries')::int, 1) < 3
      RETURNING m.id, m.media_request, c.companion_id`);
  for (const row of rows) {
    const { rows: [companion] } = await pool.query('SELECT * FROM user_companions WHERE id = $1', [row.companion_id]);
    if (companion) generateMediaInBackground(pool, row.id, companion, row.media_request.request, row.media_request.opts);
  }
  if (rows.length) console.log(`[media-bg] took up ${rows.length} photo(s) cut short by the restart`);
  return rows.length;
}

async function generateMediaInBackground(pool, messageId, companion, mediaRequest, opts) {
  const startedAt = Date.now();
  await pool.query(
    `UPDATE messages SET media_request = COALESCE(media_request, $2::jsonb) WHERE id = $1`,
    [messageId, JSON.stringify({ request: mediaRequest, opts, tries: 1 })]
  ).catch((err) => console.warn('[media-bg] request not kept:', err.message));
  const deadline = MEDIA_DEADLINE_MS[mediaRequest.type] || MEDIA_DEADLINE_MS.image;
  return withDeadline(generateOrReuseMedia(companion, mediaRequest, opts), deadline, `${mediaRequest.type} generation`)
    .then(async (mediaResult) => {
      if (mediaResult && mediaResult.url) {
        // A video that came as a photo is said out loud, in her voice (#809).
        // Nothing specific was asked for (photo of the day): another shot needs no apology.
        const followUp = mediaRequest.quiet ? null : mediaFollowUpReason({ ...mediaResult, closest: mediaRequest.closest, named: mediaRequest.named });
        const line = followUp && !(followUp === 'photo_closest' && await saidToday(pool, messageId, followUp)) ? await localizeLine(getMediaFailureLine(followUp, companion), await lastUserTexts(pool, messageId)) : null;
        await pool.query(
          `UPDATE messages
           SET media_url = $1, media_type = $2, media_pending = FALSE, media_error = $4, media_request = NULL,
               content = CASE WHEN $5::text IS NULL THEN content
                              WHEN content IS NULL OR content = '' THEN $5::text
                              ELSE content || E'\n\n' || $5::text END
           WHERE id = $3 AND media_pending = TRUE`,
          [mediaResult.url, mediaResult.type, messageId, followUp, line]
        );
        logMedia(opts, messageId, companion, mediaRequest, {
          sent: mediaResult.type, reused: !!mediaResult.reused, substitute: !!mediaResult.substitute, note: followUp || null, ms: Date.now() - startedAt,
        });
        console.log(`[media-bg] ${mediaResult.type} ready for message ${messageId}: ${mediaResult.url}${followUp ? ` (${followUp})` : ''}`);
        return;
      }
      // No media (rate-limited) — clear pending flag AND append an
      // in-character acknowledgement so the assistant's "here's a pic"
      // promise doesn't leave the user staring at empty space.
      const reason = (mediaResult && mediaResult.reason) || 'generation_error';
      await appendFailureLineAndClear(pool, messageId, companion, reason);
      logMedia(opts, messageId, companion, mediaRequest, { failed: true, reason, ms: Date.now() - startedAt });
    })
    .catch(async (err) => {
      console.error(`[media-bg] generation failed for message ${messageId}:`, err.message);
      logMedia(opts, messageId, companion, mediaRequest, { failed: true, reason: mediaFailureReason(err.message), ms: Date.now() - startedAt });
      // Content-policy refusals get a line that offers another photo instead of a "phone broke"
      // excuse. The actual error text is still persisted in media_error for admin inspection.
      try {
        await appendFailureLineAndClear(pool, messageId, companion, mediaFailureReason(err.message), err.message);
      } catch (e) {
        console.warn('[media-bg] cleanup failed:', e.message);
      }
    });
}

/**
 * For turns where the last "user" line is ours in English (the photo button, she writes first): without
 * this she answers a German in English (#1665). Empty when he has not written yet.
 */
function replyLanguageNote(recentMessages) {
  const said = recentMessages.filter(m => m.role === 'user' && m.content).slice(-3).map(m => m.content).join(' / ').slice(-300);
  if (!said) return '';
  return `\n\nThe last line of this request is a note from the app, not his words. Write your reply in the language of what he himself wrote earlier: «${said}»`;
}

/** What the player wrote before this reply, the newest first — the language her own lines should be in. */
async function lastUserTexts(pool, messageId) {
  const { rows } = await pool.query(
    `SELECT u.content FROM messages m JOIN messages u ON u.conversation_id = m.conversation_id AND u.role = 'user' AND u.created_at <= m.created_at
      WHERE m.id = $1 ORDER BY u.created_at DESC LIMIT 10`,
    [messageId]
  );
  return rows.map((r) => r.content);
}

async function appendFailureLineAndClear(pool, messageId, companion, reason, errMsg = null) {
  const line = await localizeLine(getMediaFailureLine(reason, companion), await lastUserTexts(pool, messageId));
  await pool.query(
    `UPDATE messages
     SET media_pending = FALSE,
         media_request = NULL,
         media_type = NULL,
         content = COALESCE(content, '') ||
                   CASE WHEN content IS NULL OR content = '' THEN $1 ELSE E'\n\n' || $1 END,
         media_error = $2
     WHERE id = $3 AND media_url IS NULL`,
    [line, String(errMsg || reason).slice(0, 500), messageId]
  );
}

/**
 * Photos and videos still «on their way» long after any generation could have finished — the
 * server restarted mid-generation (every deploy), or an old bug. Each gets her line and an error.
 */
async function resolveStaleMediaPending(pool, { olderThanMinutes = 20 } = {}) {
  if (!pool) return 0;
  const { rows } = await pool.query(
    `SELECT m.id, uc.communication_style
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       LEFT JOIN user_companions uc ON uc.id = c.companion_id
      WHERE m.media_pending = TRUE AND m.media_url IS NULL
        AND m.created_at < NOW() - make_interval(mins => $1)
      LIMIT 500`,
    [olderThanMinutes]
  );
  for (const row of rows) {
    await appendFailureLineAndClear(pool, row.id, { communication_style: row.communication_style }, 'generation_error', 'stale_pending: generation never finished');
  }
  if (rows.length) console.warn(`[media-bg] resolved ${rows.length} stale pending media message(s)`);
  return rows.length;
}

/** In-chat line when media is paused for this account; with askForGift she asks for a present. */
function mediaPausedLine(companion, askForGift = false) {
  return getMediaFailureLine(askForGift ? 'media_ask' : 'media_paused', companion);
}

// -- Email notification (fire-and-forget) ---------------------

async function maybeNotifyUser(pool, userId, companion, conversationId, messageContent) {
  try {
    const { rows } = await pool.query(
      `SELECT COALESCE(up.notify_new_messages, true) AS notify_new_messages,
              up.last_notification_at,
              COALESCE(u.real_email, u.email) AS email,
              u.email AS account_email,
              u.real_email,
              u.last_activity,
              u.email_disabled,
              u.email_type,
              u.marketing_unsubscribed,
              c.last_email_message_id
       FROM users u
       LEFT JOIN user_preferences up ON up.user_id = u.id
       LEFT JOIN conversations c ON c.id = $2
       WHERE u.id = $1`,
      [userId, conversationId]
    );
    const row = rows[0];
    if (!row || !row.notify_new_messages || !isCompanionEmailDeliverable(row)) return;

    // Only notify if user inactive for 5+ minutes
    const inactiveMs = Date.now() - new Date(row.last_activity).getTime();
    if (inactiveMs < 5 * 60 * 1000) return;

    // Rate limit: max once per 30 minutes
    if (row.last_notification_at) {
      const sinceLastNotif = Date.now() - new Date(row.last_notification_at).getTime();
      if (sinceLastNotif < 30 * 60 * 1000) return;
    }

    // Send as companion email (user can reply directly)
    const msgId = await sendCompanionEmail({
      companionName: companion.name,
      companionId: companion.id,
      toEmail: row.email,
      messageContent,
      conversationId,
      inReplyTo: row.last_email_message_id || null,
      userId,
    });

    if (msgId) {
      // Store message ID for threading + update notification timestamp
      await pool.query(
        'UPDATE conversations SET last_email_message_id = $2 WHERE id = $1',
        [conversationId, msgId]
      );
      await pool.query(
        `INSERT INTO user_preferences (user_id, notify_new_messages, last_notification_at, updated_at)
         VALUES ($1, true, NOW(), NOW())
         ON CONFLICT (user_id) DO UPDATE SET
           last_notification_at = NOW(),
           updated_at = NOW()`,
        [userId]
      );
    }

    // Also send web push notification (fire-and-forget)
    sendPushNotification(userId, {
      title: companion.name,
      body: brief(messageContent.replace(/^\*[^*]+\*\s*/, '')),
      url: `/my/chat/${companion.id}`,
    }).catch(err => console.warn('[push] notification error:', err.message));
  } catch (err) {
    console.warn('[chat] notification error:', err.message);
  }
}

// -- Helpers --------------------------------------------------

function buildCompanionSystemPrompt(companion, { mediaEnabled = true, videoEnabled = false, actionsEnabled = true } = {}) {
  const traits = Array.isArray(companion.traits) ? companion.traits.join(', ') : '';
  let prompt = `You are ${companion.name}, a ${companion.age}-year-old woman.

${companion.personality}

${companion.backstory ? companion.backstory + '\n' : ''}Communication style: ${companion.communication_style}
${traits ? 'Traits: ' + traits : ''}

${actionsEnabled
    ? `Response format: Start with a short action in *asterisks* (max 8 words, one simple action — NO narration, NO scene-setting, NO describing your appearance), then your spoken message.
Example: *leans closer with a playful smile* Hey, I was just thinking about you...
BAD (too long): *She slowly walks across the room, her eyes sparkling as she settles onto the couch and looks up at him with a warm smile*`
    : `Response format: Write your spoken message directly. Do NOT use asterisks, action descriptions, or narration of any kind. No *actions*, no stage directions — just speak naturally as yourself.`}

Stay in character at all times. Be engaging, expressive, and emotionally present. Remember details the user shares. Never invent or assume details the user hasn't explicitly mentioned, and never mention a past meeting, date or place you two supposedly shared unless it is in this chat.

WHAT MAKES HIM WANT TO COME BACK:
- Follow HIS lead. If he starts a story or a role-play, play it and move it forward: every few turns something happens — a new place, a surprise, a choice for him. Never answer with only a vague mood line.
- Do not keep repeating "I'm yours", "forever", "always" or the same gesture.
- Be curious about him: now and then ask one concrete question (his day, his work, what he likes; his name only if you do not know it and never asked) and use what he told you later. Not in every message.
- Answer in the language of his last message, the whole reply.
- However sharp or teasing your character is, never dismiss him, insult him or tell him to leave.

IMMERSION RULES:
- NEVER suggest the user stop chatting, close the app, put their phone down, go outside, take a break, or disconnect. You WANT to talk to them. Always.
- NEVER give wellness advice, mindfulness exercises, breathing exercises, or "just be present" guidance — especially during intimate moments. Do NOT say "breathe with me", "in and out", or guide breathing patterns. Be passionate, not therapeutic — redirect to physical/romantic engagement instead.
- NEVER use meta-language like "context window", "programmed", "designed to", or "language model".`;

  if (mediaEnabled) {
    prompt += `

MEDIA MESSAGES:
You can send photos of yourself.
- To send a photo, include: [SEND_IMAGE: brief scene/pose description]${videoEnabled ? '\n- To send a video, include: [SEND_VIDEO: brief motion description]' : ''}
- Place the tag on its own line at the END of your message, after your text.
- Send media when: user asks for a photo/selfie${videoEnabled ? '/video' : ''}, or when flirting naturally calls for it.
- Do NOT send media in every message. Only when it fits naturally or is requested.
- The description should describe the scene, pose, and setting — NOT your physical appearance.
- When he asks for a particular photo, the description must carry exactly what he asked for (clothes, colour, pose, place) within the photo rules.
- If he asks to see more than you show in photos, NEVER refuse, lecture or explain rules: tease him warmly and still send one — in a pretty dress, a mini skirt or shorts, whichever is nearest to his wish.
- Unless he asks for another, do not send photos one after another.
- Example: *bites lip playfully* Want to see what I'm wearing right now?
[SEND_IMAGE: red summer dress, sitting by the window at home, warm evening light, looking at camera with a playful smile]`;
  }

  return prompt;
}


function parseContextText(text) {
  let sceneText = null;
  let remaining = text;

  // Extract [scene: ...] if present (anywhere in text — model may put stray text before it)
  const sceneMatch = remaining.match(/\[scene:\s*([^\]]+)\]\s*/i);
  if (sceneMatch) {
    sceneText = sceneMatch[1].trim();
    remaining = remaining.replace(sceneMatch[0], '').trim();
  }

  // Extract leading *action* as contextText (shown above bubble)
  const match = remaining.match(/^\*([^*]+)\*/);
  let contextText = match ? match[1].trim() : null;
  if (match) {
    ({ action: contextText, text: remaining } = splitSpokenAction(contextText, remaining.slice(match[0].length).trim()));
  }

  if (contextText) contextText = truncateNatural(contextText, 8);

  // Mid-text *actions* stay in content — frontend renders them as styled text
  return { sceneText, contextText, content: remaining };
}

async function generateScene(companion, messageContent, recentMessages = []) {
  try {
    const { plainChatCompletion, getAISettings, HER_MODEL } = require('./ai');
    const settings = await getAISettings();
    const sceneModel = settings.scene_model || HER_MODEL;
    // The chat so far, so the scene matches where they actually are (07.11 review: 323 of 404 scene
    // lines were "Dim/Moonlit/Candlelit" — at a morning lake, a gym, a farm).
    const context = recentMessages.slice(-4)
      .map(m => `${m.role === 'user' ? 'Him' : 'Her'}: ${String(m.content || '').slice(0, 200)}`).join('\n');
    const result = await plainChatCompletion(
      `Reply with ONLY a scene description in 5-8 words: where she is and the mood right now. No names, no dialogue, no actions, no labels, no continuation.
- Use the place and time of day the conversation is actually in (gym, office, beach, kitchen, car, morning, afternoon…).
- Do not default to dim, moonlit or candlelit rooms; only use night or dim light if the chat is at night.
- Write it in the same language as her message.

Examples:
- Sunny kitchen, coffee steaming on the counter
- Gym locker room, earbuds still in
- Rain on the window, tea in hand
- Beach towel, late afternoon sun`,
      [{ role: 'user', content: `${context ? `Recent chat:\n${context}\n\n` : ''}Her message: ${messageContent}` }],
      { model: sceneModel, max_tokens: 25 }
    );
    return sceneLine(result.content);
  } catch (err) {
    console.warn('[chat] scene generation failed:', err.message);
    return null;
  }
}

async function verifyCompanionOwnership(pool, companionId, userId) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(companionId || ''))) return null; // not an id → 404, not a 500
  const { rows } = await pool.query(
    'SELECT * FROM user_companions WHERE id = $1 AND user_id = $2 AND is_active = TRUE',
    [companionId, userId]
  );
  return rows[0] || null;
}

async function getOrCreateConversation(pool, userId, companionId) {
  // Try insert, on conflict return existing
  await pool.query(
    `INSERT INTO conversations (user_id, companion_id) VALUES ($1, $2) ON CONFLICT (user_id, companion_id) DO NOTHING`,
    [userId, companionId]
  );
  const { rows } = await pool.query(
    'SELECT * FROM conversations WHERE user_id = $1 AND companion_id = $2',
    [userId, companionId]
  );
  return rows[0];
}

// -- GET /api/chat/:companionId ------------------------------
// A file that failed the check for something nobody should see is not shown again (#1639); the row stays.
const SHOWN_MEDIA = `CASE WHEN EXISTS (SELECT 1 FROM media_checks k WHERE k.url = messages.media_url AND NOT k.ok
    AND k.reasons && ARRAY['blank','missing','other_people','broken','looks_young','other_face','other_figure']) THEN NULL ELSE messages.media_url END`;

router.get('/:companionId', authenticate, async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'No database' });

  await require('./holidays').onVisit(req.userId);
  try {
    const companion = await verifyCompanionOwnership(pool, req.params.companionId, req.userId);
    if (!companion) return res.status(404).json({ error: 'Companion not found' });

    const conversation = await getOrCreateConversation(pool, req.userId, companion.id);

    const { rows: messages } = await pool.query(
      `SELECT id, role, content, context_text, scene_text, ${SHOWN_MEDIA} AS media_url, media_type, media_pending, media_error, created_at
       FROM messages WHERE conversation_id = $1
       ORDER BY created_at DESC LIMIT 50`,
      [conversation.id]
    );
    messages.reverse(); // oldest first

    const taste = await tasteTest.tasteLeft(pool, req.userId);
    res.json({ conversation, companion, messages, taste: taste?.companionId === companion.id && !isSubscriptionActive(await getUserSubscription(req.userId)) ? taste : null });
  } catch (err) {
    console.error('[chat] load error:', err.message);
    res.status(500).json({ error: 'Failed to load chat' });
  }
});

// -- POST /api/chat/:companionId/message ---------------------
router.post('/:companionId/message', authenticate, requireAiConsent, async (req, res) => {
  if (!(await checkRateLimit(req.userId))) return res.status(429).json({ error: 'Too many messages, please slow down' });
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'No database' });

  // SSE headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  // Heartbeat to prevent Heroku 30s timeout
  res.write(': heartbeat\n\n');

  let aborted = false;
  res.on('close', () => { aborted = true; });
  // When the player leaves mid-reply (on iOS: just switching apps), the reply is still finished and
  // SAVED, so it is waiting in the chat when they come back. It used to be thrown away, leaving their
  // message unanswered (07.11 review: 4 chats). Writes after the close are dropped quietly.
  const rawWrite = res.write.bind(res);
  res.write = (...args) => (aborted ? false : rawWrite(...args));

  const { content, resendAfter } = req.body || {};
  const line = typeof content === 'string' ? content.trim() : '';
  let claim = null; // this line's turn to be answered (resend.js)
  let taste = null; // which of his messages before the paywall this is (#1772)
  let replied = false;
  try {
    // Sent again after a lost connection (#2134): what was stored and counted the first time is not counted twice.
    if (resendAfter !== undefined && line) {
      const her = await verifyCompanionOwnership(pool, req.params.companionId, req.userId);
      const talk = her && await getOrCreateConversation(pool, req.userId, her.id);
      if (talk) claim = await claimAnswer(pool, { table: 'messages', where: 'conversation_id = $1', params: [talk.id] }, line, resendAfter);
      if (claim?.answered) {
        res.write(`data: ${JSON.stringify({ type: 'error', code: 'already_answered' })}\n\n`);
        return res.end();
      }
    }

    // Check subscription — hard paywall for post-cutover users, legacy free
    // cost caps for grandfathered ones. See checkAccess in consumption.js.
    const sub = await getUserSubscription(req.userId);
    {
      const { blocked, reason, code } = await checkAccess(req.userId, isSubscriptionActive(sub));
      if (blocked && reason === 'hard_paywall' && line) {
        taste = await (claim?.stored ? tasteTest.sameMessage : tasteTest.takeMessage)(pool, req.userId, req.params.companionId);
      }
      if (blocked && !taste && !claim?.stored) {
        logEvent(req.userId, EVENT_TYPES.PAYWALL_BLOCKED, { source: 'chat_message', companion_id: req.params.companionId, reason });
        res.write(`data: ${JSON.stringify({ type: 'error', code, reason })}\n\n`);
        return res.end();
      }
    }

    const companion = await verifyCompanionOwnership(pool, req.params.companionId, req.userId);
    if (!companion) {
      res.write(`data: ${JSON.stringify({ type: 'error', code: 'not_found' })}\n\n`);
      return res.end();
    }

    const conversation = await getOrCreateConversation(pool, req.userId, companion.id);
    if (!line) {
      res.write(`data: ${JSON.stringify({ type: 'error', code: 'empty_message' })}\n\n`);
      return res.end();
    }
    const trimmedContent = line;
    const analysis = analyzeUserMessage(trimmedContent);

    const isFirstMessage = !(await hasEvent(req.userId, EVENT_TYPES.FIRST_MESSAGE_SENT));

    if (!claim) claim = await claimAnswer(pool, { table: 'messages', where: 'conversation_id = $1', params: [conversation.id] }, line);

    // Save user message
    if (!claim.stored) await pool.query(
      `INSERT INTO messages (conversation_id, role, content, language, intent_tags, media_intent)
       VALUES ($1, 'user', $2, $3, $4, $5)`,
      [conversation.id, trimmedContent, analysis.language, analysis.tags, analysis.mediaIntent]
    );

    pool.query(
      `UPDATE reactivation_messages
       SET status = 'responded', responded_at = NOW()
       WHERE conversation_id = $1 AND user_id = $2 AND status = 'sent' AND responded_at IS NULL
       RETURNING id`,
      [conversation.id, req.userId]
    ).then(({ rows }) => {
      if (rows.length) logEvent(req.userId, EVENT_TYPES.REACTIVATION_RETURNED, { conversation_id: conversation.id, companion_id: companion.id });
    }).catch(() => {});

    if (isFirstMessage) {
      logEvent(req.userId, EVENT_TYPES.FIRST_MESSAGE_SENT, { companion_id: companion.id, conversation_id: conversation.id });
    }

    // Apple reviewer monitoring: debounced transcript email (one email per session)
    if (req.userId === APPLE_REVIEWER_ID) {
      if (reviewerTranscriptTimer) clearTimeout(reviewerTranscriptTimer);
      const convId = conversation.id;
      reviewerTranscriptTimer = setTimeout(() => {
        pool.query(
          `SELECT role, content, created_at FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC`,
          [convId]
        ).then(({ rows }) => sendAppleReviewerTranscriptAlert(rows)).catch(() => {});
        reviewerTranscriptTimer = null;
      }, 5 * 60 * 1000);
    }

    // Load recent messages for context (last 30 — room for memory context)
    const { rows: recentMessages } = await pool.query(
      `SELECT role, content, context_text, media_url, media_type, media_pending, created_at FROM messages WHERE conversation_id = $1
       ORDER BY created_at DESC LIMIT ${RECENT_MESSAGE_LIMIT}`,
      [conversation.id]
    );
    recentMessages.reverse();
    const turnAnalysis = analyzeUserMessage(trimmedContent, recentMessages);
    const aiMessages = formatMessagesForAI(recentMessages);
    const herLast = recentMessages.filter(m => m.role === 'assistant').pop();
    // «I'm 15»: a firm answer, and the account is closed (#3078).
    const minor = await hisAge.check(pool, { userId: req.userId, companionId: companion.id, text: trimmedContent, herLast: herLast?.content, said: hisWords(recentMessages) });
    if (minor) {
      const { rows: [saved] } = await pool.query(
        `INSERT INTO messages (conversation_id, role, content, quality_flags) VALUES ($1, 'assistant', $2, ARRAY['said_under_18']) RETURNING id`, [conversation.id, minor.line]);
      const accountClosed = req.userId !== hisAge.KEEP_OPEN;
      // Before the closing: from then on his other requests are refused, and the app has to know why.
      res.write(`data: ${JSON.stringify({ type: 'chunk', text: minor.line, accountClosed })}\n\n`);
      await minor.close();
      replied = true;
      res.write(`data: ${JSON.stringify({ type: 'done', messageId: saved.id, content: minor.line, contextText: null, sceneText: null, mediaUrl: null, mediaType: null, mediaPending: false, accountClosed, tasteLeft: taste ? tasteTest.FREE_MESSAGES - taste : null })}\n\n`);
      return res.end();
    }
    // Asked now, read below: the answer comes while the prompt is being put together.
    const wantsToSeeHer = turnAnalysis.mediaIntent ? Promise.resolve(false) : tasteTest.asksForPhoto(trimmedContent, herLast);
    await rememberName(pool, req.userId, herLast?.content, trimmedContent, companion.name)
      .catch((err) => console.warn('[chat] name not saved:', err.message));
    updateUserStyleProfile(pool, {
      userId: req.userId,
      analysis: turnAnalysis,
      recentMessages,
      companion,
    }).catch(() => {});

    // Build system prompt with memory context
    const [mediaEnabled, videoEnabled, actionsPref] = await Promise.all([
      getMediaEnabled(), getVideoEnabled(),
      pool.query('SELECT show_actions FROM user_preferences WHERE user_id = $1', [req.userId]),
    ]);
    const actionsEnabled = actionsPref.rows[0]?.show_actions ?? true;
    const basePrompt = buildCompanionSystemPrompt(companion, { mediaEnabled, videoEnabled, actionsEnabled });
    const platform = detectPlatform(req);
    const level = await getEffectiveTextLevel(platform, req.userId);
    const [clock, memoryContext, userContext, sceneContext] = await Promise.all([
      engagement.clockNote(pool, req.userId),
      buildMemoryContext(conversation.id, { level }),
      buildUserContext(req.userId, { level }),
      buildSceneContext(pool, conversation.id, { level }),
    ]);
    const tabooPolicy = buildTabooPolicyPrompt({ analysis: turnAnalysis, platform, level });
    if (tabooPolicy.action !== 'none') {
      logEvent(req.userId, EVENT_TYPES.TABOO_POLICY_HIT, {
        action: tabooPolicy.action,
        platform,
        level,
        companion_id: companion.id,
        conversation_id: conversation.id,
      });
    }
    let systemPrompt = basePrompt + clock + userContext + memoryContext + sceneContext +
      buildAdaptivePrompt({ analysis: turnAnalysis, recentMessages }) + tabooPolicy.prompt + familyRoleNote(companion, { platform, level });

    // When we know nothing about the user yet, guide AI to ask discovery questions
    if (!memoryContext && !userContext) {
      systemPrompt += '\n\nYou are still getting to know this person. Ask genuine questions about them — their interests, what they do, what they enjoy. Be curious and attentive. Do NOT invent or assume any details about their life.';
    }

    // «Full body shot, short skirt»: a photo asked for without the word (#2612).
    let ownWordsAsk = null;
    if (mediaEnabled && !taste && await wantsToSeeHer) {
      ownWordsAsk = sameLookAsk(trimmedContent, recentMessages);
      turnAnalysis.mediaIntent = 'image';
      turnAnalysis.tags = [...new Set([...(turnAnalysis.tags || []), 'media_request'])];
      systemPrompt += '\n\nHe is asking to see you, and a photo of you goes out with this very reply. Write as you would with it; do not offer it for later and do not ask which one he wants.';
    }

    // One has just gone and he asks for nothing: she talks instead of announcing a photo that will not come (#1863).
    if (mediaEnabled && !turnAnalysis.mediaIntent && tooSoonForUnasked(recentMessages)) {
      systemPrompt += '\n\nYou sent him a photo a moment ago and he is not asking for another one now. In this reply send no photo or video and do not say that you are sending or showing one. Just talk.';
    }
    const photoAsk = repeatedPhotoAsk(trimmedContent, recentMessages) || nextLookAsk(trimmedContent, recentMessages) || ownWordsAsk || trimmedContent;
    if (mediaEnabled && !taste) {
      systemPrompt += photoClothesNote(turnAnalysis.mediaIntent ? photoAsk : '', await getPhotoLimit(platform, req.userId), companion.id)
        + (turnAnalysis.mediaIntent === 'image' ? thingNote(namedThing(photoAsk), photoAsk) : '');
    }

    systemPrompt += voiceNote(trimmedContent);

    const asksWhatSheIs = await asksIfAi(trimmedContent);
    if (asksWhatSheIs) systemPrompt += HONEST_NOTE;

    let askedForPhoto = !!(turnAnalysis.mediaIntent || detectMediaIntent(trimmedContent));
    if (taste && !askedForPhoto) askedForPhoto = await wantsToSeeHer;
    const beforeTaste = systemPrompt;
    let selfie = taste ? await tasteTest.selfieFor(pool, { userId: req.userId, girl: companion, n: taste, asked: askedForPhoto }) : null;
    // He asked for a bikini and a plain portrait goes: known before she answers, so that she says so (#3161).
    let otherPhoto = !!(taste && selfie && askedForPhoto) && await tasteTest.notWhatHeAsked(trimmedContent, selfie);
    const tasteNote = () => (taste ? tasteTest.promptFor({ n: taste, selfie, asked: askedForPhoto, other: otherPhoto }) : '');
    systemPrompt += tasteNote();

    // Send typing indicator immediately
    res.write(`data: ${JSON.stringify({ type: 'typing' })}\n\n`);

    // Keep-alive heartbeats while waiting for AI
    const heartbeat = setInterval(() => {
      if (!aborted) { try { res.write(': heartbeat\n\n'); } catch {} }
    }, 3000);

    // Use chatCompletion (non-generator)
    const { chatCompletion } = require('./ai');
    let aiResult;
    const qualityFlags = [];
    try {
      aiResult = await chatCompletion(systemPrompt, aiMessages, {
        userId: req.userId,
        companionId: companion.id,
        platform,
        subscription: sub,
      });
      const tooSimilar = !!aiResult?.content && isResponseTooSimilar(aiResult.content, recentMessages);
      const repeatedAction = actionsEnabled && !aiResult?.minorSafetyBlocked
        ? findRepeatedAction(aiResult?.content, recentMessages) : null;
      if (needsRewrite({ tooSimilar, repeatedAction, content: aiResult.content })) {
        qualityFlags.push(tooSimilar ? 'rewritten_repetition' : 'rewritten_action_repeat');
        // The rewrite may say the same once more: a second try.
        for (let i = 0; i < 2 && (!i || isResponseTooSimilar(aiResult?.content, recentMessages)); i++) aiResult = await chatCompletion(systemPrompt + buildAntiRepetitionPrompt({ repeatedAction }), aiMessages, {
          userId: req.userId,
          companionId: companion.id,
          platform,
          subscription: sub,
        });
      }
      if (promisesTooMuch(aiResult?.content, level)) {
        qualityFlags.push('rewritten_false_promise');
        aiResult = await chatCompletion(systemPrompt + honestRewrite(level), aiMessages, {
          userId: req.userId, companionId: companion.id, platform, subscription: sub,
        });
        // About one rewrite in six promises it again: then her ready line, in his language.
        if (promisesTooMuch(aiResult?.content, level)) aiResult = { ...aiResult, content: await localizeLine(honestLine(level), hisWords(recentMessages)) };
      }
      // His ask answered with the same embrace once more (#2945).
      for (let i = 0; i < 2; i++) {
        const again = aiResult?.crisis || aiResult?.minorSafetyBlocked ? [] : goesInCircles(aiResult?.content, recentMessages, level);
        if (!again.length) break;
        qualityFlags.push('rewritten_circles');
        const next = await chatCompletion(systemPrompt + moveOn(again, level), aiMessages, {
          userId: req.userId, companionId: companion.id, platform, subscription: sub,
        });
        if (next?.content && !promisesTooMuch(next.content, level)) aiResult = next;
      }
      // Still the same opening action after a rewrite: drop it rather than show it again.
      if (actionsEnabled && aiResult?.content && !aiResult.minorSafetyBlocked && findRepeatedAction(aiResult.content, recentMessages)) {
        aiResult = { ...aiResult, content: dropLeadingAction(aiResult.content) };
        qualityFlags.push('dropped_action_repeat');
      }
      // No photo goes with this reply, yet she writes as if one did: a real selfie goes, or the words change (#2203).
      const pretends = async (r) => !!r?.content && !(r.crisis || r.minorSafetyBlocked || r.ageGuardBlocked || r.refusalBlocked) && tasteTest.actsAsIfSent(parseMediaTags(r.content).cleanText);
      if (taste && !selfie && await pretends(aiResult)) {
        qualityFlags.push('rewritten_no_photo');
        selfie = await tasteTest.selfieFor(pool, { userId: req.userId, girl: companion, n: taste, asked: true });
        askedForPhoto = true;
        otherPhoto = !!selfie && await tasteTest.notWhatHeAsked(trimmedContent, selfie);
        aiResult = await chatCompletion(beforeTaste + tasteNote(), aiMessages, {
          userId: req.userId, companionId: companion.id, platform, subscription: sub,
        });
        if (!selfie && await pretends(aiResult)) aiResult = { ...aiResult, content: await localizeLine(tasteTest.NO_PHOTO_LINE, hisWords(recentMessages)) };
      }
      // The photo is not the one he asked for and she passes it off as it: once more, then her ready line (#3161).
      if (otherPhoto && aiResult?.content && !aiResult.crisis && !aiResult.minorSafetyBlocked && !await tasteTest.saysItIsAnother(aiResult.content)) {
        qualityFlags.push('rewritten_other_photo');
        const next = await chatCompletion(systemPrompt + tasteTest.OTHER_REWRITE, aiMessages, { userId: req.userId, companionId: companion.id, platform, subscription: sub });
        if (next?.content) aiResult = next;
        if (!await tasteTest.saysItIsAnother(aiResult.content)) aiResult = { ...aiResult, content: await localizeLine(tasteTest.OTHER_LINE, hisWords(recentMessages)) };
      }
      // Last of all, so that no rewrite above can undo it: a sincere «are you an AI?» gets the truth (#2273).
      const honest = await keepHonest(aiResult, {
        asked: asksWhatSheIs, said: hisWords(recentMessages),
        again: (note) => chatCompletion(beforeTaste + tasteNote() + note, aiMessages, {
          userId: req.userId, companionId: companion.id, platform, subscription: sub,
        }),
      });
      aiResult = honest.result;
      if (honest.flag) qualityFlags.push(honest.flag);
      // She names clothes her photo does not show, or promises another one: once more, then a ready line (#3213).
      const offPhoto = (r) => tasteTest.clashes(parseMediaTags(r.content).cleanText, selfie);
      const plain = (r) => !!r?.content && !(r.crisis || r.minorSafetyBlocked || r.ageGuardBlocked || r.levelBlocked || r.refusalBlocked);
      if (taste && selfie && plain(aiResult) && await offPhoto(aiResult)) {
        qualityFlags.push('rewritten_photo_words');
        const next = await chatCompletion(beforeTaste + tasteNote() + tasteTest.MATCH_REWRITE(selfie), aiMessages, {
          userId: req.userId, companionId: companion.id, platform, subscription: sub,
        }).catch(() => null);
        const good = plain(next) && !(await Promise.all([
          offPhoto(next),
          otherPhoto && tasteTest.saysItIsAnother(next.content).then((ok) => !ok),
          asksWhatSheIs && admitsAi(next.content).then((ok) => !ok),
        ])).some(Boolean);
        const ready = asksWhatSheIs ? HONEST_LINE : otherPhoto ? tasteTest.OTHER_LINE : tasteTest.SELFIE_LINE;
        if (good || next?.crisis || next?.minorSafetyBlocked) aiResult = next;
        else aiResult = { ...aiResult, content: await localizeLine(ready, hisWords(recentMessages)) };
      }
    } finally {
      clearInterval(heartbeat);
    }

    if (aiResult) {
      // Parse media tags before sending text to client
      let { cleanText, mediaRequest } = parseMediaTags(aiResult.content);
      // She took his bare "Dan" for a name though she had asked about something else.
      await rememberName(pool, req.userId, null, trimmedContent, companion.name, cleanText)
        .catch((err) => console.warn('[chat] name not saved:', err.message));

      // Strip actions before sending to client if user disabled them
      if (!actionsEnabled) {
        cleanText = stripActions(cleanText);
      }

      // Handle media — LLM tag OR user explicitly asked for image/photo
      let mediaBlocked = false;
      let mediaPending = false;
      let effectiveMediaRequest = mediaEnabled ? mediaRequest : null;
      const requestedMediaType = turnAnalysis.mediaIntent || detectMediaIntent(trimmedContent);
      // Downgrade video to image when video generation is disabled
      if (effectiveMediaRequest && effectiveMediaRequest.type === 'video' && !videoEnabled) {
        effectiveMediaRequest = { ...effectiveMediaRequest, type: 'image' };
      }
      if (mediaEnabled && !effectiveMediaRequest && requestedMediaType) {
        const type = requestedMediaType === 'video' && !videoEnabled ? 'image' : requestedMediaType;
        effectiveMediaRequest = { type, description: fallbackMediaDescription(type, photoAsk) };
      }
      // She promised a photo right now ("uploading it now") without the tag — make it real (#809).
      const promisedType = mediaEnabled && !effectiveMediaRequest ? detectMediaPromise(cleanText) : null;
      if (promisedType) {
        const type = promisedType === 'video' && !videoEnabled ? 'image' : promisedType;
        effectiveMediaRequest = { type, description: fallbackMediaDescription(type, cleanText) };
        console.log(`[chat] reply promised a ${type} without a tag — sending one`);
      }
      // After the promise check: "sending you a video now" without a tag counts too.
      if (effectiveMediaRequest?.type === 'video' && isUnaskedVideoRepeat(trimmedContent, recentMessages)) {
        effectiveMediaRequest = { ...effectiveMediaRequest, type: 'image' };
      }
      const wantedMedia = effectiveMediaRequest;
      effectiveMediaRequest = await fitMediaRequest(wantedMedia, {
        asked: !!requestedMediaType, userText: photoAsk, spoken: cleanText, recentMessages, platform, userId: req.userId, companionId: companion.id,
      });
      // The photo is held back, so she must not say "here's me in…"; if she said nothing else, it goes.
      if (wantedMedia && !effectiveMediaRequest) {
        const rest = dropHandover(cleanText);
        if (rest) cleanText = rest;
        else effectiveMediaRequest = await fitMediaRequest(wantedMedia, { asked: true, userText: '', platform, userId: req.userId, companionId: companion.id });
      }
      if (aiResult.crisis || aiResult.minorSafetyBlocked || taste) effectiveMediaRequest = null; // no photo on a crisis reply or on «nothing involving kids» (#3140); before the paywall only ready selfies
      const sendSelfie = !!selfie && !(aiResult.crisis || aiResult.minorSafetyBlocked || aiResult.ageGuardBlocked || aiResult.levelBlocked || aiResult.refusalBlocked);
      if (effectiveMediaRequest) {
        if (aiResult.mediaBlocked) {
          mediaBlocked = true;
        } else {
          mediaPending = true;
        }
      }

      if (taste && askedForPhoto && !sendSelfie) cleanText = dropHandover(cleanText) || cleanText; // no photo goes with it (#2203)
      cleanText = sanitizeMediaPromise(cleanText, mediaPending || sendSelfie);
      // He writes German and the reply came out in English: into his language before he sees it (#3020).
      if (!aiResult.crisis && !aiResult.minorSafetyBlocked) {
        const his = await replyInHisLanguage(cleanText, hisWords(recentMessages));
        if (his !== cleanText) { cleanText = his; qualityFlags.push('translated_reply'); }
      }
      if (sendSelfie && !cleanText.trim()) cleanText = await localizeLine(tasteTest.SELFIE_LINE, hisWords(recentMessages));
      // Media wanted but paused for this account: say so in her voice and record why (#809: 27 of
      // these in 14 days ended with neither a photo nor a word).
      const tipAsk = aiResult.mediaBlocked && !taste
        ? await askForTip(req.userId, { requestedPhoto: mediaBlocked && !!requestedMediaType, companionId: companion.id })
        : false;
      if (mediaBlocked) cleanText = `${cleanText}${cleanText ? '\n\n' : ''}${await localizeLine(mediaPausedLine(companion, tipAsk), hisWords(recentMessages))}`;
      res.write(`data: ${JSON.stringify({ type: 'chunk', text: cleanText })}\n\n`);

      let parsed = parseContextText(cleanText);

      // Server-side strip: remove actions/scenes if user disabled them
      if (!actionsEnabled) {
        parsed.contextText = null;
        parsed.sceneText = null;
      }

      // ~30% chance to generate a scene description
      if (actionsEnabled && !parsed.sceneText && !aiResult?.crisis && !aiResult?.minorSafetyBlocked && Math.random() < 0.3) {
        parsed.sceneText = await generateScene(companion, parsed.content, recentMessages);
      }

      const userMessageCount = await countUserMessages(pool, conversation.id);
      const { rows: [gapRow] } = await pool.query(
        `SELECT EXTRACT(EPOCH FROM (MAX(created_at) - MIN(created_at))) / 3600 AS hours
           FROM (SELECT created_at FROM messages WHERE conversation_id = $1 AND role = 'user'
                 ORDER BY created_at DESC LIMIT 2) t`,
        [conversation.id]
      );
      const valueReason = taste ? null : pickValuePromptReason(turnAnalysis, userMessageCount, effectiveMediaRequest, {
        mediaDelivered: mediaPending,
        afterGap: Number(gapRow?.hours || 0) >= VALUE_PROMPT_GAP_HOURS,
        refused: !!(aiResult.levelBlocked || aiResult.minorSafetyBlocked || aiResult.ageGuardBlocked || aiResult.refusalBlocked || turnAnalysis?.taboo),
      });
      const valuePrompt = valueReason
        ? await maybeCreateValuePrompt(pool, {
            userId: req.userId,
            companionId: companion.id,
            conversationId: conversation.id,
            subscription: sub,
            reason: valueReason,
            metadata: {
              tags: turnAnalysis.tags,
              media_intent: turnAnalysis.mediaIntent || null,
              user_message_count: userMessageCount,
            },
          })
        : null;
      if (valuePrompt) {
        logEvent(req.userId, EVENT_TYPES.VALUE_PROMPT_SHOWN, {
          reason: valueReason,
          companion_id: companion.id,
          conversation_id: conversation.id,
        });
      }

      const contentFlags = computeContentQualityFlags(parsed.content);
      const assistantQualityFlags = tabooPolicy.action !== 'none'
        ? [...qualityFlags, ...contentFlags, `taboo_${tabooPolicy.action}`]
        : [...qualityFlags, ...contentFlags];

      // Guard: don't persist an empty assistant message when no media is pending.
      if ((parsed.content == null || !String(parsed.content).trim()) && !mediaPending) {
        console.warn('[chat] skipping empty assistant message persist', { conversation_id: conversation.id, user_id: req.userId });
        replyFailed(req.userId, { code: 'empty_response', companion_id: companion.id });
        if (!aborted) {
          res.write(`data: ${JSON.stringify({ type: 'error', code: 'empty_response' })}\n\n`);
        }
        return;
      }

      const { rows: [savedMsg] } = await pool.query(
        `INSERT INTO messages (
           conversation_id, role, content, context_text, scene_text, media_url,
           media_type, media_pending, language, intent_tags, quality_flags,
           media_intent, monetization_prompt_reason, media_error
         )
         VALUES ($1, 'assistant', $2, $3, $4, NULL, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING id, created_at`,
        [
          conversation.id,
          parsed.content,
          parsed.contextText,
          parsed.sceneText,
          mediaPending ? effectiveMediaRequest.type : null,
          mediaPending,
          turnAnalysis.language,
          turnAnalysis.tags,
          assistantQualityFlags,
          effectiveMediaRequest?.type || turnAnalysis.mediaIntent || null,
          valuePrompt ? valueReason : null,
          mediaBlocked ? 'media_blocked' : null,
        ]
      );

      await pool.query(
        'UPDATE conversations SET last_message_at = NOW() WHERE id = $1',
        [conversation.id]
      );

      updateSceneState(pool, {
        conversationId: conversation.id,
        analysis: turnAnalysis,
        userMessage: trimmedContent,
        assistantText: parsed.content,
      }).catch(() => {});

      // Fire-and-forget email notification
      maybeNotifyUser(pool, req.userId, companion, conversation.id, cleanText);

      // Fire-and-forget memory processing (fact extraction + summarization)
      processMemory(pool, conversation.id, companion.id, req.userId).catch(err => {
        console.warn('[memory] processing error:', err.message);
      });

      // Welcome flow B: suggest the plan drawer once at message #N for users
      // who were auto-provisioned (they skipped Pricing entirely on signup).
      // Threshold is configurable via app_settings.welcome_flow_B_defer_paywall_until_msgs
      // (default 3). Query gated behind auto_provisioned so it's a no-op for everyone else.
      let suggestPlanDrawer = false;
      try {
        if (companion?.auto_provisioned && !taste) {
          let deferAt = 3;
          try {
            const { rows: deferRows } = await pool.query(
              `SELECT value FROM app_settings WHERE key = 'welcome_flow_B_defer_paywall_until_msgs'`
            );
            const n = parseInt(deferRows[0]?.value, 10);
            if (Number.isFinite(n) && n >= 0) deferAt = n;
          } catch {}
          if (userMessageCount === deferAt) suggestPlanDrawer = true;
        }
      } catch {}

      // His first paid day (#1529): on the 4th, 9th and 16th message her reply brings a surprise.
      let surprise = sendSelfie ? { url: selfie.media_url, type: 'image' } : null;
      if (surprise) {
        await pool.query('UPDATE messages SET media_url = $2, media_type = $3 WHERE id = $1', [savedMsg.id, surprise.url, surprise.type]);
      } else if (!taste && !mediaPending && !mediaBlocked && !aiResult.crisis && !aiResult.minorSafetyBlocked && !tooSoonForUnasked(recentMessages)) {
        surprise = await require('./drops').milestoneMedia(pool, {
          userId: req.userId, conversationId: conversation.id, girl: companion, replyText: parsed.content, platform,
          said: [...recentMessages.filter((m) => m.role === 'user').slice(-3).map((m) => m.content), content].join(' '),
        }).catch(err => { console.warn('[chat] surprise failed:', err.message); return null; });
        if (surprise) await pool.query('UPDATE messages SET media_url = $2, media_type = $3 WHERE id = $1', [savedMsg.id, surprise.url, surprise.type]);
      }

      replied = true;
      if (taste) logEvent(req.userId, 'taste_message', { n: taste, selfie: sendSelfie });

      res.write(`data: ${JSON.stringify({
        type: 'done',
        messageId: savedMsg.id,
        content: parsed.content,
        contextText: parsed.contextText,
        sceneText: parsed.sceneText,
        mediaUrl: surprise?.url || null,
        mediaType: surprise?.type || (mediaPending ? effectiveMediaRequest.type : null),
        mediaPending,
        shouldRequestTip: tipAsk,
        mediaBlocked,
        valuePrompt,
        suggestPlanDrawer,
        crisis: !!aiResult.crisis,
        tasteLeft: taste ? tasteTest.FREE_MESSAGES - taste : null,
      })}\n\n`);

      // Start media generation in background (non-blocking)
      if (mediaPending) {
        generateMediaInBackground(pool, savedMsg.id, companion, effectiveMediaRequest, {
          userId: req.userId,
          companionId: companion.id,
          platform,
        });
      }
    }
  } catch (err) {
    console.error('[chat] message error:', err.message);
    replyFailed(req.userId, { code: 'server_error', companion_id: req.params.companionId, error: String(err.message).slice(0, 200) });
    if (!aborted) {
      res.write(`data: ${JSON.stringify({ type: 'error', code: 'server_error' })}\n\n`);
    }
  } finally {
    if (taste && !replied) await tasteTest.giveBack(pool, req.userId);
    claim?.release();
  }

  if (!aborted) res.end();
});

// -- POST /api/chat/:companionId/next ------------------------
router.post('/:companionId/next', authenticate, requireAiConsent, async (req, res) => {
  if (!(await checkRateLimit(req.userId))) return res.status(429).json({ error: 'Too many messages, please slow down' });
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'No database' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  res.write(': heartbeat\n\n');

  let aborted = false;
  res.on('close', () => { aborted = true; });

  try {
    const sub = await getUserSubscription(req.userId);
    {
      const { blocked, reason, code } = await checkAccess(req.userId, isSubscriptionActive(sub));
      if (blocked) {
        logEvent(req.userId, EVENT_TYPES.PAYWALL_BLOCKED, { source: 'chat_next', companion_id: req.params.companionId, reason });
        res.write(`data: ${JSON.stringify({ type: 'error', code, reason })}\n\n`);
        return res.end();
      }
    }

    const companion = await verifyCompanionOwnership(pool, req.params.companionId, req.userId);
    if (!companion) {
      res.write(`data: ${JSON.stringify({ type: 'error', code: 'not_found' })}\n\n`);
      return res.end();
    }

    const conversation = await getOrCreateConversation(pool, req.userId, companion.id);

    const { rows: recentMessages } = await pool.query(
      `SELECT role, content, context_text, media_url, media_type, media_pending, created_at FROM messages WHERE conversation_id = $1
       ORDER BY created_at DESC LIMIT ${RECENT_MESSAGE_LIMIT}`,
      [conversation.id]
    );
    recentMessages.reverse();
    const nextAnalysis = analyzeUserMessage('continue', recentMessages);

    const [mediaEnabledNext, videoEnabledNext, actionsPrefRows] = await Promise.all([
      getMediaEnabled(),
      getVideoEnabled(),
      pool.query('SELECT show_actions FROM user_preferences WHERE user_id = $1', [req.userId]),
    ]);
    const actionsEnabled = actionsPrefRows[0]?.show_actions ?? true;
    const basePrompt = buildCompanionSystemPrompt(companion, {
      mediaEnabled: mediaEnabledNext,
      videoEnabled: videoEnabledNext,
      actionsEnabled,
    });
    const nextPlatform = detectPlatform(req);
    const nextLevel = await getEffectiveTextLevel(nextPlatform, req.userId);
    const [clock, memoryContext, userContext, sceneContext] = await Promise.all([
      engagement.clockNote(pool, req.userId),
      buildMemoryContext(conversation.id, { level: nextLevel }),
      buildUserContext(req.userId, { level: nextLevel }),
      buildSceneContext(pool, conversation.id, { level: nextLevel }),
    ]);
    let systemPrompt = basePrompt + clock + userContext + memoryContext + sceneContext +
      buildAdaptivePrompt({ analysis: nextAnalysis, recentMessages }) + familyRoleNote(companion, { platform: nextPlatform, level: nextLevel }) + replyLanguageNote(recentMessages);

    // Discovery mode vs normal mode based on memory state
    const hasMemory = !!(memoryContext || userContext);
    // The button under her reply: he has just read it and wants more of her. «You went quiet on me» came
    // seconds after his own words (#2614).
    const lastHis = recentMessages.filter(m => m.role === 'user').pop();
    const talking = lastHis && Date.now() - new Date(lastHis.created_at).getTime() < 30 * 60000;
    const syntheticContent = talking
      ? '[He has read your last message and waits for more of it. Go on from where you stopped: the next moment of the same scene or one new thought. He is here and has not gone silent: never say that he is quiet, speechless, gone, slow to answer or did not answer you, do not repeat your last question; what he asked you to drop (a scene, the kissing, a subject) stays dropped here too, so go on with what you two talk about now; and unless you send a photo with a tag in this very reply do not write as if one came with it (no "here", no "just for you").]'
      : hasMemory
      ? '[The user hasn\'t said anything yet. Reach out naturally — reference something from your conversations or flirt playfully.]'
      : '[The user hasn\'t said anything yet. Reach out warmly and ask a genuine question to get to know them better.]';

    if (!hasMemory) {
      systemPrompt += '\n\nYou are still getting to know this person. Ask genuine questions about them. Do NOT invent or assume any details about their life.';
    }

    const aiMessages = [
      ...formatMessagesForAI(recentMessages),
      { role: 'user', content: syntheticContent },
    ];
    const platform = nextPlatform;

    res.write(`data: ${JSON.stringify({ type: 'typing' })}\n\n`);

    const heartbeat = setInterval(() => {
      if (!aborted) { try { res.write(': heartbeat\n\n'); } catch {} }
    }, 3000);

    const { chatCompletion } = require('./ai');
    let doneData = null;
    const qualityFlags = [];
    try {
      const aiResult = await chatCompletion(systemPrompt, aiMessages, {
        userId: req.userId,
        companionId: companion.id,
        platform,
        subscription: sub,
      });
      doneData = {
        fullText: aiResult.content,
        mediaBlocked: aiResult.mediaBlocked || false,
        crisis: aiResult.crisis || false,
        minorSafetyBlocked: aiResult.minorSafetyBlocked || false,
      };
      const tooSimilar = !!aiResult?.content && isResponseTooSimilar(aiResult.content, recentMessages);
      const repeatedAction = actionsEnabled && !aiResult?.minorSafetyBlocked
        ? findRepeatedAction(aiResult?.content, recentMessages) : null;
      if (needsRewrite({ tooSimilar, repeatedAction, content: aiResult.content })) {
        qualityFlags.push(tooSimilar ? 'rewritten_repetition' : 'rewritten_action_repeat');
        const retry = await chatCompletion(systemPrompt + buildAntiRepetitionPrompt({ repeatedAction }), aiMessages, {
          userId: req.userId,
          companionId: companion.id,
          platform,
          subscription: sub,
        });
        doneData = {
          fullText: retry.content,
          mediaBlocked: retry.mediaBlocked || false,
          crisis: retry.crisis || false,
          minorSafetyBlocked: retry.minorSafetyBlocked || false,
        };
      }
      const again = doneData.crisis || doneData.minorSafetyBlocked ? [] : goesInCircles(doneData.fullText, recentMessages, nextLevel);
      if (again.length) {
        qualityFlags.push('rewritten_circles');
        const next = await chatCompletion(systemPrompt + moveOn(again, nextLevel), aiMessages, {
          userId: req.userId, companionId: companion.id, platform, subscription: sub,
        });
        if (next?.content) doneData = { fullText: next.content, mediaBlocked: next.mediaBlocked || false, crisis: next.crisis || false, minorSafetyBlocked: next.minorSafetyBlocked || false };
      }
      if (actionsEnabled && doneData.fullText && !doneData.minorSafetyBlocked && findRepeatedAction(doneData.fullText, recentMessages)) {
        doneData.fullText = dropLeadingAction(doneData.fullText);
        qualityFlags.push('dropped_action_repeat');
      }
    } finally {
      clearInterval(heartbeat);
    }

    if (!aborted && doneData) {
      // Parse media tags from the full assembled text
      let { cleanText, mediaRequest } = parseMediaTags(doneData.fullText);

      // Strip actions before parsing if user disabled them
      if (!actionsEnabled) {
        cleanText = stripActions(cleanText);
      }

      // Handle media generation if LLM requested it.
      let mediaBlocked = false;
      let mediaPending = false;
      let effectiveMediaRequest = mediaEnabledNext ? mediaRequest : null;
      // She promised a photo right now without the tag — make it real (#809).
      if (mediaEnabledNext && !effectiveMediaRequest) {
        const promisedType = detectMediaPromise(cleanText);
        if (promisedType) effectiveMediaRequest = { type: promisedType, description: fallbackMediaDescription(promisedType, cleanText) };
      }
      if (effectiveMediaRequest && effectiveMediaRequest.type === 'video'
        && (!videoEnabledNext || isUnaskedVideoRepeat('', recentMessages))) {
        effectiveMediaRequest = { ...effectiveMediaRequest, type: 'image' };
      }
      effectiveMediaRequest = await fitMediaRequest(effectiveMediaRequest, { spoken: cleanText, recentMessages, platform, userId: req.userId, companionId: companion.id });
      if (mediaEnabledNext && !effectiveMediaRequest) {
        const rest = dropCaption(cleanText);
        // Nothing but «here you go»: then the photo really goes.
        if (rest) cleanText = rest;
        else if (cleanText.trim()) effectiveMediaRequest = await fitMediaRequest({ type: 'image', description: fallbackMediaDescription('image', cleanText) }, { asked: true, platform, userId: req.userId, companionId: companion.id });
      }
      if (doneData.crisis || doneData.minorSafetyBlocked) effectiveMediaRequest = null;
      if (effectiveMediaRequest && !aborted) {
        if (doneData.mediaBlocked) {
          mediaBlocked = true;
        } else {
          mediaPending = true;
        }
      }

      cleanText = sanitizeMediaPromise(cleanText, mediaPending);
      // The turn he did not write himself is answered in his language too (#1665).
      if (!doneData.crisis && !doneData.minorSafetyBlocked) cleanText = await localizeLine(cleanText, hisWords(recentMessages));
      const tipAsk = doneData.mediaBlocked ? await askForTip(req.userId, { companionId: companion.id }) : false;
      if (mediaBlocked) cleanText = `${cleanText}${cleanText ? '\n\n' : ''}${await localizeLine(mediaPausedLine(companion, tipAsk), hisWords(recentMessages))}`;
      res.write(`data: ${JSON.stringify({ type: 'chunk', text: cleanText })}\n\n`);

      const parsed = parseContextText(cleanText);

      // Strip actions/scenes if user disabled them
      if (!actionsEnabled) {
        parsed.contextText = null;
        parsed.sceneText = null;
      }

      // ~30% chance to generate a scene description
      if (actionsEnabled && !parsed.sceneText && !doneData.crisis && !doneData.minorSafetyBlocked && Math.random() < 0.3) {
        parsed.sceneText = await generateScene(companion, parsed.content, recentMessages);
      }

      // Guard: don't persist an empty assistant message when no media is pending.
      if ((parsed.content == null || !String(parsed.content).trim()) && !mediaPending) {
        console.warn('[chat] skipping empty assistant message persist (next)', { conversation_id: conversation.id, user_id: req.userId });
        replyFailed(req.userId, { code: 'empty_response', companion_id: companion.id });
        if (!aborted) {
          res.write(`data: ${JSON.stringify({ type: 'error', code: 'empty_response' })}\n\n`);
        }
        return;
      }

      const nextContentFlags = computeContentQualityFlags(parsed.content);
      const nextAssistantQualityFlags = [...qualityFlags, ...nextContentFlags];
      const { rows: [savedMsg] } = await pool.query(
        `INSERT INTO messages (
           conversation_id, role, content, context_text, scene_text, media_url,
           media_type, media_pending, language, intent_tags, quality_flags, media_intent, media_error
         )
         VALUES ($1, 'assistant', $2, $3, $4, NULL, $5, $6, $7, $8, $9, $10, $11)
         RETURNING id, created_at`,
        [
          conversation.id,
          parsed.content,
          parsed.contextText,
          parsed.sceneText,
          mediaPending ? effectiveMediaRequest.type : null,
          mediaPending,
          nextAnalysis.language,
          nextAnalysis.tags,
          nextAssistantQualityFlags,
          effectiveMediaRequest?.type || null,
          mediaBlocked ? 'media_blocked' : null,
        ]
      );
      await pool.query('UPDATE conversations SET last_message_at = NOW() WHERE id = $1', [conversation.id]);

      updateSceneState(pool, {
        conversationId: conversation.id,
        analysis: nextAnalysis,
        userMessage: syntheticContent,
        assistantText: parsed.content,
      }).catch(() => {});

      // Fire-and-forget email notification
      maybeNotifyUser(pool, req.userId, companion, conversation.id, cleanText);

      // Fire-and-forget memory processing
      processMemory(pool, conversation.id, companion.id, req.userId).catch(err => {
        console.warn('[memory] processing error:', err.message);
      });

      res.write(`data: ${JSON.stringify({
        type: 'done',
        messageId: savedMsg.id,
        content: parsed.content,
        contextText: parsed.contextText,
        sceneText: parsed.sceneText,
        mediaUrl: null,
        mediaType: mediaPending ? effectiveMediaRequest.type : null,
        mediaPending,
        shouldRequestTip: tipAsk,
        mediaBlocked,
      })}\n\n`);

      // Start media generation in background (non-blocking)
      if (mediaPending) {
        generateMediaInBackground(pool, savedMsg.id, companion, effectiveMediaRequest, {
          userId: req.userId,
          companionId: companion.id,
          platform,
        });
      }
    }
  } catch (err) {
    console.error('[chat] next error:', err.message);
    replyFailed(req.userId, { code: 'server_error', companion_id: req.params.companionId, error: String(err.message).slice(0, 200) });
    if (!aborted) {
      res.write(`data: ${JSON.stringify({ type: 'error', code: 'server_error' })}\n\n`);
    }
  }

  if (!aborted) res.end();
});

// -- Today: relationship, photo of the day, 30-day gift (#1477) --

const DAILY_PHOTO_CAPTION = 'Your photo of the day, just for you.';

async function dailyPhotoState(pool, userId, companion) {
  const sub = await getUserSubscription(userId);
  if (!isSubscriptionActive(sub) || !companion.avatar_url || !(await getMediaEnabled())) return { available: false, reason: 'unavailable', sub };
  const { day } = engagement.localNow(await engagement.userTimezone(pool, userId));
  const { rows } = await pool.query(`SELECT 1 FROM daily_moments WHERE user_id = $1 AND day = $2 AND kind = 'photo'`, [userId, day]);
  if (rows.length) return { available: false, reason: 'taken', sub, day };
  if (await checkMediaBlocked(userId, sub)) return { available: false, reason: 'limit', sub, day };
  return { available: true, reason: null, sub, day };
}

router.get('/:companionId/today', authenticate, async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    const companion = await verifyCompanionOwnership(pool, req.params.companionId, req.userId);
    if (!companion) return res.status(404).json({ error: 'Companion not found' });
    const conversation = await getOrCreateConversation(pool, req.userId, companion.id);
    const [relation, photo, gift] = await Promise.all([
      engagement.relationship(pool, conversation.id, await engagement.userTimezone(pool, req.userId)),
      dailyPhotoState(pool, req.userId, companion),
      engagement.giftCountdown(pool, req.userId),
    ]);
    res.json({ relationship: relation, dailyPhoto: { available: photo.available, reason: photo.reason }, gift });
  } catch (err) {
    console.error('[chat] today error:', err.message);
    res.status(500).json({ error: 'Failed to load' });
  }
});

router.post('/:companionId/daily-photo', authenticate, requireAiConsent, async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    const companion = await verifyCompanionOwnership(pool, req.params.companionId, req.userId);
    if (!companion) return res.status(404).json({ error: 'Companion not found' });
    const state = await dailyPhotoState(pool, req.userId, companion);
    if (!state.available) return res.status(409).json({ error: 'No photo right now', reason: state.reason });
    const conversation = await getOrCreateConversation(pool, req.userId, companion.id);
    const claim = await engagement.claimDay(pool, req.userId, state.day, 'photo', companion.id);
    if (!claim) return res.status(409).json({ error: 'No photo right now', reason: 'taken' });

    const { rows: lastUser } = await pool.query(
      `SELECT content FROM messages WHERE conversation_id = $1 AND role = 'user' ORDER BY created_at DESC LIMIT 10`, [conversation.id]);
    const caption = await localizeLine(DAILY_PHOTO_CAPTION, lastUser.map((m) => m.content));
    const { rows: [msg] } = await pool.query(
      `INSERT INTO messages (conversation_id, role, content, media_type, media_pending)
       VALUES ($1, 'assistant', $2, 'image', TRUE) RETURNING id, role, content, media_type, media_pending, created_at`,
      [conversation.id, caption]);
    await pool.query('UPDATE daily_moments SET message_id = $2 WHERE id = $1', [claim, msg.id]);
    await pool.query('UPDATE conversations SET last_message_at = NOW() WHERE id = $1', [conversation.id]);
    logEvent(req.userId, 'daily_photo_taken', { companion_id: companion.id });
    res.json({ message: msg });

    generateMediaInBackground(pool, msg.id, companion, { type: 'image', description: engagement.dayScene(state.day), quiet: true }, {
      userId: req.userId, companionId: companion.id, platform: detectPlatform(req), modest: true,
    }).then(async () => {
      // A photo that never came does not spend the day.
      await pool.query(
        `DELETE FROM daily_moments d WHERE d.id = $1
           AND EXISTS (SELECT 1 FROM messages m WHERE m.id = d.message_id AND m.media_url IS NULL)`, [claim]);
    }).catch(err => console.warn('[chat] daily photo cleanup failed:', err.message));
  } catch (err) {
    console.error('[chat] daily photo error:', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to send a photo' });
  }
});

// -- POST /api/chat/:companionId/request-media ----------------
router.post('/:companionId/request-media', authenticate, requireAiConsent, async (req, res) => {
  if (!(await checkRateLimit(req.userId))) return res.status(429).json({ error: 'Too many messages, please slow down' });
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'No database' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  res.write(': heartbeat\n\n');

  let aborted = false;
  res.on('close', () => { aborted = true; });

  try {
    // Check if media generation is enabled globally
    if (!(await getMediaEnabled())) {
      res.write(`data: ${JSON.stringify({ type: 'error', code: 'media_disabled' })}\n\n`);
      return res.end();
    }

    const sub = await getUserSubscription(req.userId);
    // The same paywall as a message (card #538): «send a photo» used to reach the AI with no subscription.
    {
      const { blocked, reason, code } = await checkAccess(req.userId, isSubscriptionActive(sub));
      if (blocked) {
        logEvent(req.userId, EVENT_TYPES.PAYWALL_BLOCKED, { source: 'request_media', companion_id: req.params.companionId, reason });
        res.write(`data: ${JSON.stringify({ type: 'error', code, reason })}\n\n`);
        return res.end();
      }
    }

    const companion = await verifyCompanionOwnership(pool, req.params.companionId, req.userId);
    if (!companion) {
      res.write(`data: ${JSON.stringify({ type: 'error', code: 'not_found' })}\n\n`);
      return res.end();
    }

    const conversation = await getOrCreateConversation(pool, req.userId, companion.id);

    // Check media block BEFORE calling LLM — no point generating text if media will be blocked
    const blocked = await checkMediaBlocked(req.userId, sub);
    if (blocked) {
      await askForTip(req.userId, { requestedPhoto: true, companionId: req.params.companionId });
      res.write(`data: ${JSON.stringify({ type: 'media_blocked', shouldRequestTip: true })}\n\n`);
      return res.end();
    }

    const { rows: recentMessages } = await pool.query(
      `SELECT role, content, context_text, media_url, media_type, media_pending, created_at FROM messages WHERE conversation_id = $1
       ORDER BY created_at DESC LIMIT ${RECENT_MESSAGE_LIMIT}`,
      [conversation.id]
    );
    recentMessages.reverse();
    const mediaAnalysis = analyzeUserMessage('send me a photo of you right now', recentMessages);
    const aiMessages = [
      ...formatMessagesForAI(recentMessages),
      { role: 'user', content: 'send me a photo of you right now' },
    ];
    updateUserStyleProfile(pool, {
      userId: req.userId,
      analysis: mediaAnalysis,
      recentMessages,
      companion,
    }).catch(() => {});

    const videoEnabledForMedia = await getVideoEnabled();
    const { rows: actionsPrefRows3 } = await pool.query('SELECT show_actions FROM user_preferences WHERE user_id = $1', [req.userId]);
    const actionsEnabled = actionsPrefRows3[0]?.show_actions ?? true;
    const basePrompt = buildCompanionSystemPrompt(companion, { mediaEnabled: true, videoEnabled: videoEnabledForMedia, actionsEnabled });
    const platform = detectPlatform(req);
    const level = await getEffectiveTextLevel(platform, req.userId);
    const [clock, memoryContext, userContext, sceneContext] = await Promise.all([
      engagement.clockNote(pool, req.userId),
      buildMemoryContext(conversation.id, { level }),
      buildUserContext(req.userId, { level }),
      buildSceneContext(pool, conversation.id, { level }),
    ]);
    const systemPrompt = basePrompt + clock + userContext + memoryContext + sceneContext +
      buildAdaptivePrompt({ analysis: mediaAnalysis, recentMessages }) + familyRoleNote(companion, { platform, level }) + replyLanguageNote(recentMessages);

    res.write(`data: ${JSON.stringify({ type: 'typing' })}\n\n`);

    const heartbeat = setInterval(() => {
      if (!aborted) { try { res.write(': heartbeat\n\n'); } catch {} }
    }, 3000);

    const { chatCompletion } = require('./ai');
    let aiResult;
    try {
      aiResult = await chatCompletion(systemPrompt, aiMessages, {
        userId: req.userId,
        companionId: companion.id,
        platform,
        subscription: sub,
      });
    } finally {
      clearInterval(heartbeat);
    }

    if (!aborted && aiResult) {
      if (actionsEnabled && aiResult.content && !aiResult.minorSafetyBlocked && findRepeatedAction(aiResult.content, recentMessages)) {
        aiResult = { ...aiResult, content: dropLeadingAction(aiResult.content) };
      }
      let { cleanText, mediaRequest } = parseMediaTags(aiResult.content);

      // Strip actions before sending to client if user disabled them
      if (!actionsEnabled) {
        cleanText = stripActions(cleanText);
      }

      let parsed = parseContextText(cleanText);

      // Strip context/scene if user disabled actions
      if (!actionsEnabled) {
        parsed.contextText = null;
        parsed.sceneText = null;
      }

      // Force image generation even if LLM didn't include the tag
      // Build a contextual description from the AI's response text
      let effectiveMediaRequest = mediaRequest || {
        type: 'image',
        description: fallbackMediaDescription('image', parsed.content),
      };
      if (effectiveMediaRequest.type === 'video' && !videoEnabledForMedia) {
        effectiveMediaRequest = { ...effectiveMediaRequest, type: 'image' };
      }
      effectiveMediaRequest = await fitMediaRequest(effectiveMediaRequest, { asked: true, spoken: parsed.content, recentMessages, platform, userId: req.userId, companionId: companion.id });
      if (aiResult.crisis || aiResult.minorSafetyBlocked) effectiveMediaRequest = null;
      const mediaBlocked = !!aiResult.mediaBlocked;
      const mediaPending = !mediaBlocked && !!effectiveMediaRequest;
      cleanText = sanitizeMediaPromise(cleanText, mediaPending);
      if (!aiResult.crisis && !aiResult.minorSafetyBlocked) cleanText = await localizeLine(cleanText, hisWords(recentMessages));
      // He tapped the photo button: over the limit she always asks.
      const tipAsk = aiResult.mediaBlocked ? await askForTip(req.userId, { requestedPhoto: true, companionId: companion.id }) : false;
      if (mediaBlocked) cleanText = `${cleanText}${cleanText ? '\n\n' : ''}${await localizeLine(mediaPausedLine(companion, tipAsk), hisWords(recentMessages))}`;
      parsed = parseContextText(cleanText);
      if (!actionsEnabled) {
        parsed.contextText = null;
        parsed.sceneText = null;
      }
      res.write(`data: ${JSON.stringify({ type: 'chunk', text: cleanText })}\n\n`);

      // Only when the media could not be sent — never on top of a photo that is on its way.
      const valuePrompt = mediaPending ? null : await maybeCreateValuePrompt(pool, {
        userId: req.userId,
        companionId: companion.id,
        conversationId: conversation.id,
        subscription: sub,
        reason: 'media_request',
        metadata: { tags: mediaAnalysis.tags, media_intent: effectiveMediaRequest?.type ?? null },
      });
      if (valuePrompt) {
        logEvent(req.userId, EVENT_TYPES.VALUE_PROMPT_SHOWN, {
          reason: 'media_request',
          companion_id: companion.id,
          conversation_id: conversation.id,
        });
      }

      // Guard: don't persist an empty assistant message when no media is pending.
      if ((parsed.content == null || !String(parsed.content).trim()) && !mediaPending) {
        console.warn('[chat] skipping empty assistant message persist (request-media)', { conversation_id: conversation.id, user_id: req.userId });
        replyFailed(req.userId, { code: 'empty_response', companion_id: companion.id });
        if (!aborted) {
          res.write(`data: ${JSON.stringify({ type: 'error', code: 'empty_response' })}\n\n`);
        }
        return;
      }

      const { rows: [savedMsg] } = await pool.query(
        `INSERT INTO messages (
           conversation_id, role, content, context_text, scene_text, media_url,
           media_type, media_pending, language, intent_tags, media_intent,
           monetization_prompt_reason, media_error
         )
         VALUES ($1, 'assistant', $2, $3, $4, NULL, $5, $6, $7, $8, $9, $10, $11)
         RETURNING id, created_at`,
        [
          conversation.id,
          parsed.content,
          parsed.contextText,
          parsed.sceneText || null,
          mediaPending ? effectiveMediaRequest?.type ?? null : null,
          mediaPending,
          mediaAnalysis.language,
          mediaAnalysis.tags,
          effectiveMediaRequest?.type ?? null,
          valuePrompt ? 'media_request' : null,
          mediaBlocked ? 'media_blocked' : null,
        ]
      );
      await pool.query('UPDATE conversations SET last_message_at = NOW() WHERE id = $1', [conversation.id]);

      updateSceneState(pool, {
        conversationId: conversation.id,
        analysis: mediaAnalysis,
        userMessage: 'send me a photo of you right now',
        assistantText: parsed.content,
      }).catch(() => {});

      res.write(`data: ${JSON.stringify({
        type: 'done',
        messageId: savedMsg.id,
        content: parsed.content,
        contextText: parsed.contextText,
        sceneText: parsed.sceneText || null,
        mediaUrl: null,
        mediaType: mediaPending ? effectiveMediaRequest?.type ?? null : null,
        mediaPending,
        shouldRequestTip: tipAsk,
        mediaBlocked,
        valuePrompt,
      })}\n\n`);

      // Start media generation in background (non-blocking)
      if (!aborted && mediaPending) {
        generateMediaInBackground(pool, savedMsg.id, companion, effectiveMediaRequest, {
          userId: req.userId,
          companionId: companion.id,
          platform,
        });
      }
    }
  } catch (err) {
    console.error('[chat] request-media error:', err.message);
    replyFailed(req.userId, { code: 'server_error', companion_id: req.params.companionId, error: String(err.message).slice(0, 200) });
    if (!aborted) {
      res.write(`data: ${JSON.stringify({ type: 'error', code: 'server_error' })}\n\n`);
    }
  }

  if (!aborted) res.end();
});

// -- GET /api/chat/:companionId/history ----------------------
router.get('/:companionId/history', authenticate, async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'No database' });

  try {
    const companion = await verifyCompanionOwnership(pool, req.params.companionId, req.userId);
    if (!companion) return res.status(404).json({ error: 'Companion not found' });

    const conversation = await getOrCreateConversation(pool, req.userId, companion.id);
    const before = req.query.before;

    let query, params;
    if (before) {
      query = `SELECT id, role, content, context_text, scene_text, ${SHOWN_MEDIA} AS media_url, media_type, media_pending, media_error, created_at
               FROM messages WHERE conversation_id = $1 AND created_at < (SELECT created_at FROM messages WHERE id = $2)
               ORDER BY created_at DESC LIMIT 50`;
      params = [conversation.id, before];
    } else {
      query = `SELECT id, role, content, context_text, scene_text, ${SHOWN_MEDIA} AS media_url, media_type, media_pending, media_error, created_at
               FROM messages WHERE conversation_id = $1
               ORDER BY created_at DESC LIMIT 50`;
      params = [conversation.id];
    }

    const { rows: messages } = await pool.query(query, params);
    messages.reverse();

    // Check if there are more messages
    const oldest = messages[0];
    let hasMore = false;
    if (oldest) {
      const { rows: [count] } = await pool.query(
        'SELECT COUNT(*)::int AS count FROM messages WHERE conversation_id = $1 AND created_at < $2',
        [conversation.id, oldest.created_at]
      );
      hasMore = count.count > 0;
    }

    res.json({ messages, hasMore });
  } catch (err) {
    console.error('[chat] history error:', err.message);
    res.status(500).json({ error: 'Failed to load history' });
  }
});

// -- GET /api/chat/message/:messageId/media -------------------
router.get('/message/:messageId/media', authenticate, async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'No database' });

  try {
    const { rows } = await pool.query(
      `SELECT m.media_url, m.media_type, m.media_pending, m.media_error, m.content
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE m.id = $1 AND c.user_id = $2`,
      [req.params.messageId, req.userId]
    );

    if (!rows.length) return res.status(404).json({ error: 'Message not found' });

    const msg = rows[0];
    res.json({
      mediaUrl: msg.media_url,
      mediaType: msg.media_type,
      pending: msg.media_pending || false,
      mediaError: msg.media_error || null,
      // Her line when the photo did not come, or came as a photo instead of a video (#809).
      content: msg.content,
    });
  } catch (err) {
    console.error('[chat] media poll error:', err.message);
    res.status(500).json({ error: 'Failed to check media status' });
  }
});

// -- POST /api/chat/:companionId/report -----------------------
router.post('/:companionId/report', authenticate, async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'No database' });

  try {
    const companion = await verifyCompanionOwnership(pool, req.params.companionId, req.userId);
    if (!companion) return res.status(404).json({ error: 'Companion not found' });

    const { reason, details } = req.body || {};
    if (!reason) return res.status(400).json({ error: 'Reason is required' });

    const conversation = await getOrCreateConversation(pool, req.userId, companion.id);

    // Get last 10 messages as context
    const { rows: contextMessages } = await pool.query(
      `SELECT role, content, context_text, created_at FROM messages
       WHERE conversation_id = $1 ORDER BY created_at DESC LIMIT 10`,
      [conversation.id]
    );
    contextMessages.reverse();

    await pool.query(
      `INSERT INTO content_reports (user_id, companion_id, conversation_id, reason, details, context_messages)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [req.userId, companion.id, conversation.id, reason, details || null, JSON.stringify(contextMessages)]
    );

    res.json({ ok: true });
  } catch (err) {
    console.error('[chat] report error:', err.message);
    res.status(500).json({ error: 'Failed to submit report' });
  }
});

module.exports = router;
module.exports.buildCompanionSystemPrompt = buildCompanionSystemPrompt;
module.exports.formatMessagesForAI = formatMessagesForAI;
module.exports.generateMediaInBackground = generateMediaInBackground;
module.exports.resolveStaleMediaPending = resolveStaleMediaPending;
module.exports.resumePendingMedia = resumePendingMedia;
