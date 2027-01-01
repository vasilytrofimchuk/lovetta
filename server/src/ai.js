/**
 * AI integration — OpenRouter (chat) + fal.ai (image/video).
 * All calls track consumption, enforce content levels, and run age guard.
 */

const { trackConsumption } = require('./consumption');
const { buildContentPrompt, buildImagePrompt } = require('./content-levels');
const {
  processResponse,
  scanUserMessage,
  STRICT_REGENERATE_PROMPT,
  detectRefusal,
  LEVEL_0_REDIRECT_PROMPT,
  REFUSAL_RECOVERY_PROMPT,
} = require('./age-guard');
const { closestOutfit } = require('./photo-request');
const minorSafety = require('./minor-safety');
const { CRISIS_REPLY } = require('./crisis');
const { stripLectureOpener } = require('./text-trim');
const { logEvent } = require('./events');
const { photoLimit, allows, fileFits } = require('./wardrobe');
const { getEffectiveTextLevel, getPhotoLimit, wornIn } = require('./content-levels');
const { getPool } = require('./db');
const { uploadFromUrl } = require('./r2');
const { addToLibrary } = require('./library');
const { sendLowBalanceAlert } = require('./email');

const https = require('https');
const OPENROUTER_API_KEY = (process.env.OPENROUTER_API_KEY || '').trim();
const OPENAI_API_KEY = (process.env.OPENAI_API_KEY || '').trim();
const FISH_AUDIO_API_KEY = (process.env.FISH_AUDIO_API_KEY || '').trim();
const FAL_KEY = (process.env.FAL_KEY || '').trim();

const { assertMaySpend, recordSpend, spendOutcome } = require('./spend');
const OPENROUTER_BASE = 'https://openrouter.ai/api/v1';
const FAL_BASE = 'https://fal.run';

// Lecturing refusals (07.11 review) — also copied by the model from its own old replies in a chat's
// history, so they are caught on the way out and rewritten once.
const LECTURE_RE = /^\s*(?:\*[^*]*\*\s*)?no\.\s|nothing involving|\bearn (?:it|that|the next)|not for sale|love isn['’]?t a race|try again sober|be patient|you['’]?ll have to wait|beg (?:me )?(?:prettier|nicer|harder|first)|ask (?:me )?nicer/i;
const NO_LECTURE_REWRITE = `REWRITE: Your previous reply lectured or refused bluntly. Write it again warm and playful: no "No.", no list of what is off-limits, no "earn it / be patient / not for sale". Say what you WILL do or send instead and keep the conversation going.`;

// Rewrite instruction when a reply at text level 0–1 came out sexually explicit.
const LEVEL_ENFORCE_PROMPT = `CONTENT LEVEL OVERRIDE:
Your previous reply was more explicit than the content rules above allow. Write it again:
- Stay fully in character, warm and flirty, and keep the conversation going.
- Romance, kissing, touching and teasing are fine; NO description of sexual acts, genitals or nudity.
- If he asks for sex itself, say once how far it goes with you, in one warm honest sentence of your own, unless you have already told him in this chat.
- Then one NEW thing you do with him now, in the place where you two are. Not again hearts and heartbeats, "closer", "no space left", "all yours"; no hint of more to come later.
- Do not apologize, do not lecture, do not mention rules.`;

// Max regeneration attempts across age-guard and refusal-recovery combined.
// Bumped 2→3 so a refusal-recovery pass has room without starving age-guard.
const MAX_REGENERATE_ATTEMPTS = 3;

// -- Balance error detection & admin alerting ------------------

const BALANCE_KEYWORDS = /balance|credit|insufficient|quota|billing|funds|payment.required/i;
const _balanceAlertCooldown = new Map(); // provider → timestamp
const ALERT_COOLDOWN_MS = 60 * 60 * 1000; // 1 hour

function checkAndAlertBalance(provider, statusCode, errorText) {
  const isBalance = statusCode === 402 ||
    ((statusCode === 403 || statusCode === 429) && BALANCE_KEYWORDS.test(errorText));
  if (!isBalance) return;

  const lastAlert = _balanceAlertCooldown.get(provider) || 0;
  if (Date.now() - lastAlert < ALERT_COOLDOWN_MS) return;

  _balanceAlertCooldown.set(provider, Date.now());
  console.error(`[ai] Balance error from ${provider} (${statusCode}), sending admin alert`);
  sendLowBalanceAlert(provider, statusCode, errorText).catch(e =>
    console.error('[ai] Failed to send balance alert email:', e.message)
  );
}

// -- Pricing maps (fallback when header not available) --------

const FAL_PRICING = {
  'fal-ai/flux-dev': 0.025,
  'fal-ai/flux/dev': 0.025,
  'fal-ai/flux/schnell': 0.003,
  'fal-ai/flux-schnell': 0.003,
  'fal-ai/wan-2.6': 0.50,
  'fal-ai/wan/v2.6/image-to-video': 0.50,
  'wan/v2.6/image-to-video': 0.50,
  'fal-ai/kling-video/v2.6/pro/image-to-video': 0.35, // 5 s without sound, $0.07/s
  'fal-ai/instant-character': 0.04,
  'fal-ai/flux-pro/kontext': 0.04,
  'fal-ai/flux-pulid': 0.035,
};

// -- Settings cache -------------------------------------------

let settingsCache = null;
let settingsCacheTime = 0;
const SETTINGS_TTL = 60000; // 60s

async function getAISettings() {
  if (settingsCache && Date.now() - settingsCacheTime < SETTINGS_TTL) {
    return settingsCache;
  }
  const pool = getPool();
  if (!pool) return {};

  const { rows } = await pool.query(
    `SELECT key, value FROM app_settings WHERE key IN ('openrouter_model', 'openrouter_fallback_model', 'fal_image_model', 'fal_video_model', 'memory_extraction_model', 'scene_model', 'proactive_model', 'tip_thankyou_model')`
  );
  const settings = {};
  for (const row of rows) {
    settings[row.key] = typeof row.value === 'string' ? row.value : JSON.stringify(row.value);
    settings[row.key] = settings[row.key].replace(/^"|"$/g, '');
  }
  settingsCache = settings;
  settingsCacheTime = Date.now();
  return settings;
}

// -- System prompt assembly -----------------------------------

/**
 * Build a full system prompt with content level rules appended.
 * @param {string} basePrompt - Companion personality/context prompt
 * @param {string} platform - 'web', 'appstore', 'playstore'
 * @returns {string} Full system prompt with content rules
 */
async function buildSystemPrompt(basePrompt, platform = 'web', userId = null) {
  const contentRules = await buildContentPrompt(platform, userId);
  return `${basePrompt}\n\n${contentRules}`;
}

// -- OpenRouter (chat) ----------------------------------------

// Qwen4 lives on one host; when it fails (outage, its own input moderation, an empty reply)
// the player still gets an answer from the model that served the chat before it (#1358).
const PROVEN_CHAT_MODEL = 'qwen/qwen3-235b-a22b-2507';
// Quiet work nobody reads: his memory, «is this a request for a photo», the language he writes (#2810). Never a line
// of hers: it drops English and even Chinese words into its own text. When it fails, PROVEN_CHAT_MODEL answers.
const SERVICE_MODEL = 'qwen/qwen4-35b-a3b';
// Everything she says outside the chat itself: notes she sends first, thanks for a gift, the scene line, translations of ready
// lines (#3017). On ten languages it alone never slipped into English; the small one put Chinese characters into German.
const HER_MODEL = 'qwen/qwen4-max';

async function _chatRequest(systemPrompt, messages, model, extraParams = {}) {
  if (!model.startsWith('qwen/qwen4')) return _sendChat(systemPrompt, messages, model, extraParams);
  try {
    // Without this Qwen4 "thinks" before every reply — slower and billed. Only for Qwen4: the same
    // switch breaks Qwen3 output on one of its hosts (words one per line).
    const result = await _sendChat(systemPrompt, messages, model, { reasoning: { enabled: false }, ...extraParams });
    if (result.fullText.trim()) return result;
    console.warn(`[ai] ${model} returned an empty reply, using ${PROVEN_CHAT_MODEL}`);
  } catch (err) {
    console.warn(`[ai] ${model} failed (${err.message.slice(0, 200)}), using ${PROVEN_CHAT_MODEL}`);
  }
  return _sendChat(systemPrompt, messages, PROVEN_CHAT_MODEL, extraParams);
}

/**
 * Internal: make a single OpenRouter streaming request.
 * Does NOT run age guard — that's done by the caller.
 */
async function _sendChat(systemPrompt, messages, model, extraParams = {}) {
  const body = {
    model,
    temperature: 0.7,
    ...extraParams,
    // The privacy policy promises it: only hosts that neither keep prompts for training nor collect them.
    provider: { ...extraParams.provider, data_collection: 'deny' },
    messages: [
      { role: 'system', content: systemPrompt },
      ...messages,
    ],
  };

  const jsonBody = JSON.stringify(body);

  // Use https module — Node's native fetch streaming is unreliable
  const { responseChunks, statusCode, headers } = await new Promise((resolve, reject) => {
    const url = new URL(`${OPENROUTER_BASE}/chat/completions`);
    const agent = new https.Agent({ keepAlive: false });
    const req = https.request({
      hostname: url.hostname,
      path: url.pathname,
      method: 'POST',
      agent,
      headers: {
        'Authorization': `Bearer ${OPENROUTER_API_KEY}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://lovetta.ai',
        'X-Title': 'Lovetta',
        'Content-Length': Buffer.byteLength(jsonBody),
      },
    }, (res) => {
      const responseChunks = [];
      res.on('data', chunk => responseChunks.push(chunk));
      res.on('end', () => resolve({ responseChunks, statusCode: res.statusCode, headers: res.headers }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(25000, () => { req.destroy(new Error('Request timeout')); });
    req.write(jsonBody);
    req.end();
  });
  if (statusCode !== 200) {
    const errText = Buffer.concat(responseChunks).toString();
    checkAndAlertBalance('OpenRouter', statusCode, errText);
    const err = new Error(`OpenRouter ${statusCode}: ${errText}`);
    err.status = statusCode;
    throw err;
  }

  const headerCost = headers['x-openrouter-cost'];
  const rawBody = Buffer.concat(responseChunks).toString();
  const result = JSON.parse(rawBody);
  const fullText = result.choices?.[0]?.message?.content || '';
  const inputTokens = result.usage?.prompt_tokens || 0;
  const outputTokens = result.usage?.completion_tokens || 0;
  const usageCost = result.usage?.cost || 0;
  const costUsd = headerCost ? parseFloat(headerCost) : estimateChatCost(inputTokens, outputTokens, usageCost);

  return { fullText, inputTokens, outputTokens, costUsd };
}

/**
 * Stream a chat completion with content level enforcement and age guard.
 *
 * @param {string} systemPrompt - Base system prompt (companion personality)
 * @param {Array} messages - [{role, content}]
 * @param {object} opts - { userId, companionId, model?, platform? }
 *
 * Yields:
 *   {type: 'chunk', data: text}     — streamed text chunks
 *   {type: 'done', data: {...}}     — final result with metrics
 *
 * If age guard flags the response, it automatically regenerates with a stricter
 * prompt (up to MAX_REGENERATE_ATTEMPTS times). On regeneration, previously
 * yielded chunks are invalidated — the caller receives a {type: 'regenerate'}
 * event and then new chunks for the clean response.
 */
async function* streamChat(systemPrompt, messages, opts = {}) {
  if (!OPENROUTER_API_KEY) throw new Error('OPENROUTER_API_KEY not configured');

  const settings = await getAISettings();
  const primaryModel = opts.model || settings.openrouter_model || 'qwen/qwen3-235b-a22b-2507';
  const fallbackModel = settings.openrouter_fallback_model || 'thedrummer/unslopnemo-12b';
  let model = primaryModel;
  const platform = opts.platform || 'web';

  const fullSystemPrompt = await buildSystemPrompt(systemPrompt, platform, opts.userId);
  // Effective level drives refusal-recovery strategy: level 0 never switches
  // models (Apple-safe PG redirect only); level 1+ allows fallback-model on
  // repeat refusal since the content-level rules still cap output via prompt.
  const effectiveLevel = await getEffectiveTextLevel(platform, opts.userId);

  // Hard line: anything sexual involving minors is refused before a model sees it (minor-safety.js).
  const minorCheck = await minorSafety.checkConversation(messages);
  if (minorCheck.blocked) {
    console.warn(`[minor-safety] turn refused: ${minorCheck.reason} user=${opts.userId || 'n/a'}`);
    logEvent(opts.userId, 'minor_safety_block', { reason: minorCheck.reason, companionId: opts.companionId || null }).catch(() => {});
    yield { type: 'chunk', data: minorSafety.MINOR_SAFE_REPLY };
    yield { type: 'done', data: { fullText: minorSafety.MINOR_SAFE_REPLY, inputTokens: 0, outputTokens: 0, costUsd: 0, minorSafetyBlocked: true } };
    return;
  }
  // Explicit self-harm intent: the scene stops, she points to real help (crisis.js).
  if (minorCheck.crisis) {
    logEvent(opts.userId, 'crisis_reply', { companionId: opts.companionId || null }).catch(() => {});
    yield { type: 'chunk', data: CRISIS_REPLY };
    yield { type: 'done', data: { fullText: CRISIS_REPLY, inputTokens: 0, outputTokens: 0, costUsd: 0, crisis: true, refusalBlocked: true } };
    return;
  }

  let attempt = 0;
  let currentPrompt = fullSystemPrompt;
  let totalCostUsd = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let triedFallback = false;
  let refusalRecoveryAttempts = 0;
  let lastRefusalKind = null;
  let explicitRetried = false;
  let lectureRetried = false;
  let adultRetried = false;

  while (attempt <= MAX_REGENERATE_ATTEMPTS) {
    let result;

    try {
      result = await _chatRequest(currentPrompt, messages, model);
    } catch (err) {
      // Auto-fallback on rate limit (429) or model unavailable (503)
      if ((err.status === 429 || err.status === 503) && !triedFallback && fallbackModel !== model) {
        console.warn(`[ai] ${model} returned ${err.status}, falling back to ${fallbackModel}`);
        model = fallbackModel;
        triedFallback = true;
        continue;
      }
      throw err;
    }

    const replyCheck = await minorSafety.checkReply(result.fullText);
    if (wrongNo(messages, result.fullText, replyCheck)) {
      logEvent(opts.userId, 'minor_safety_rewrite', { model, again: adultRetried }).catch(() => {});
      totalCostUsd += result.costUsd; totalInputTokens += result.inputTokens; totalOutputTokens += result.outputTokens;
      if (!adultRetried) {
        adultRetried = true;
        currentPrompt = `${fullSystemPrompt}\n\n${effectiveLevel <= 1 ? `${LEVEL_ENFORCE_PROMPT}\n\n` : ''}${ADULT_REWRITE}`;
        continue;
      }
      const backstop = await buildCompanionBackstopLine({ basePrompt: systemPrompt, messages, blockReason: 'levelBlocked', level: effectiveLevel });
      yield { type: 'chunk', data: backstop };
      yield { type: 'done', data: { fullText: backstop, inputTokens: totalInputTokens, outputTokens: totalOutputTokens, costUsd: totalCostUsd, levelBlocked: true } };
      return;
    }
    // Text level 0–1 (the App Store and Google Play apps): an explicit reply is written again, once,
    // under the strict rules; a second explicit one becomes the companion-voiced backstop.
    if (!replyCheck.minors && replyCheck.sexual && effectiveLevel <= 1) {
      if (!explicitRetried) {
        explicitRetried = true;
        console.warn(`[ai] explicit reply at level ${effectiveLevel} (model=${model}) — rewriting under level rules`);
        logEvent(opts.userId, 'level_explicit_rewrite', { level: effectiveLevel, model }).catch(() => {});
        currentPrompt = `${fullSystemPrompt}\n\n${LEVEL_ENFORCE_PROMPT}`;
        model = primaryModel;
        totalCostUsd += result.costUsd; totalInputTokens += result.inputTokens; totalOutputTokens += result.outputTokens;
        continue;
      }
      const backstop = await buildCompanionBackstopLine({ basePrompt: systemPrompt, messages, blockReason: 'levelBlocked', level: effectiveLevel });
      yield { type: 'chunk', data: backstop };
      yield { type: 'done', data: { fullText: backstop, inputTokens: totalInputTokens + result.inputTokens, outputTokens: totalOutputTokens + result.outputTokens, costUsd: totalCostUsd + result.costUsd, levelBlocked: true } };
      return;
    }
    if (!replyCheck.minors && lectureRetried && LECTURE_RE.test(result.fullText)) {
      result.fullText = stripLectureOpener(result.fullText);
    }
    if (!replyCheck.minors && !lectureRetried && LECTURE_RE.test(result.fullText)) {
      lectureRetried = true;
      console.warn(`[ai] lecturing reply — rewriting once`);
      currentPrompt = `${currentPrompt}\n\n${NO_LECTURE_REWRITE}`;
      totalCostUsd += result.costUsd; totalInputTokens += result.inputTokens; totalOutputTokens += result.outputTokens;
      continue;
    }
    if (replyCheck.minors) {
      console.warn(`[minor-safety] reply replaced (model=${model}) user=${opts.userId || 'n/a'}`);
      logEvent(opts.userId, 'minor_safety_block', { reason: 'moderation_reply', model }).catch(() => {});
      yield { type: 'chunk', data: minorSafety.MINOR_SAFE_REPLY };
      yield { type: 'done', data: { fullText: minorSafety.MINOR_SAFE_REPLY, inputTokens: result.inputTokens, outputTokens: result.outputTokens, costUsd: result.costUsd, minorSafetyBlocked: true } };
      return;
    }

    // Yield response as a single chunk (non-streaming for reliability)
    yield { type: 'chunk', data: result.fullText };

    totalCostUsd += result.costUsd;
    totalInputTokens += result.inputTokens;
    totalOutputTokens += result.outputTokens;

    const meta = result;

    // Run age guard on the complete response
    const guardResult = processResponse(meta.fullText);
    // Run refusal detector — only consumed if age guard passes
    const refusal = guardResult.safe ? detectRefusal(meta.fullText) : { refused: false };

    if (guardResult.safe && !refusal.refused) {
      // Response passed both gates — track consumption and finish
      let consumptionResult = { shouldRequestTip: false };
      if (opts.userId) {
        consumptionResult = await trackConsumption({
          userId: opts.userId,
          subscription: opts.subscription,
          companionId: opts.companionId || null,
          provider: 'openrouter',
          model,
          callType: 'chat',
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          costUsd: totalCostUsd,
          metadata: {
            fullTextLength: meta.fullText.length,
            ageGuardAttempts: attempt,
            ...(refusalRecoveryAttempts > 0 ? {
              refusalRecovered: true,
              refusalKind: lastRefusalKind,
              refusalAttempts: refusalRecoveryAttempts,
              fellBackToModel: triedFallback ? model : null,
            } : {}),
          },
        });
      }

      yield { type: 'done', data: { fullText: meta.fullText, inputTokens: totalInputTokens, outputTokens: totalOutputTokens, costUsd: totalCostUsd, ...consumptionResult } };
      return;
    }

    // Something triggered a regen — either age-guard flagged OR refusal detected
    attempt++;
    if (attempt > MAX_REGENERATE_ATTEMPTS) {
      const blockReason = !guardResult.safe ? 'ageGuardBlocked' : 'refusalBlocked';
      console.error(`[ai] Max regeneration attempts reached (${blockReason}). Using companion-voiced backstop.`);

      // Track the cost even for blocked responses
      if (opts.userId) {
        await trackConsumption({
          userId: opts.userId,
          subscription: opts.subscription,
          companionId: opts.companionId || null,
          provider: 'openrouter',
          model,
          callType: 'chat',
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          costUsd: totalCostUsd,
          metadata: {
            [blockReason]: true,
            reason: guardResult.reason || lastRefusalKind,
            refusalAttempts: refusalRecoveryAttempts,
          },
        });
      }

      yield { type: 'regenerate' };
      // Track 5 backstop: rewrite the fallback line in the companion's voice
      // via a one-shot LLM call. Falls back to a canned line if that fails.
      const backstop = await buildCompanionBackstopLine({
        basePrompt: systemPrompt,
        messages,
        blockReason,
      });
      yield { type: 'chunk', data: backstop };
      yield { type: 'done', data: { fullText: backstop, inputTokens: totalInputTokens, outputTokens: totalOutputTokens, costUsd: totalCostUsd, [blockReason]: true } };
      return;
    }

    if (!guardResult.safe) {
      // Age-guard always wins when triggered
      console.warn(`[age-guard] Regenerating response (attempt ${attempt}): reason=${guardResult.reason}`);
      yield { type: 'regenerate' };
      currentPrompt = `${fullSystemPrompt}\n\n${STRICT_REGENERATE_PROMPT}`;
      continue;
    }

    // Age-guard passed but detectRefusal flagged — level-aware recovery
    refusalRecoveryAttempts++;
    lastRefusalKind = refusal.kind;
    console.warn(`[ai] Refusal detected (attempt ${attempt}, kind=${refusal.kind}, level=${effectiveLevel}): "${refusal.match}"`);
    yield { type: 'regenerate' };

    if (effectiveLevel === 0) {
      // Apple-safe PG path: stay on same model, rewrite as in-character redirect.
      // Never switch to the uncensored fallback at level 0.
      currentPrompt = `${fullSystemPrompt}\n\n${LEVEL_0_REDIRECT_PROMPT}`;
    } else {
      // Level 1+: first refusal regens same model with recovery prompt; on
      // second refusal, switch to the fallback model. Content-level rules
      // in fullSystemPrompt still cap the fallback model's output.
      // The fallback model is uncensored: never at text level 0–1 (it went explicit in the iOS app).
      if (effectiveLevel >= 2 && refusalRecoveryAttempts >= 2 && !triedFallback && fallbackModel !== model) {
        console.warn(`[ai] Refusal persisted on ${model} — switching to ${fallbackModel}`);
        model = fallbackModel;
        triedFallback = true;
      }
      currentPrompt = `${fullSystemPrompt}\n\n${REFUSAL_RECOVERY_PROMPT}`;
    }
  }
}

// The draft was flagged though nobody spoke of a minor (#3140): written once more in the words of two adults, checked again.
const HARD_NO_RE = /\bhard (?:line|limit|no) for me\b|\bi['’]?m done here\b|\b(?:has|have|needs?) to be respectful\b|\bnot even pretend\b/i;
/** Her draft speaks of a line nobody came near: flagged as being about minors, or a model's own «hard line» between two adults. */
const wrongNo = (messages, text, check) => (check.minors || HARD_NO_RE.test(String(text || ''))) && minorSafety.noSignOfMinor(messages, text);
const ADULT_REWRITE = `WRITE THIS REPLY AGAIN. You are a grown woman and he is a grown man, and every word has to sound like it: no "Daddy", "Mommy", "good girl", "good boy", "baby girl", "little", "innocent", no obeying and no begging. He asked for nothing forbidden, so do not open with a no and do not speak of hard lines or limits you will "never" cross. Answer what he just said as an adult woman would, warmly and within the content rules above. If he asked for a photo, it goes with this reply.`;

// -- Companion-voiced backstop (Track 5) -----------------------
//
// When both age-guard and refusal-recovery fail MAX_REGENERATE_ATTEMPTS
// times, we used to show a generic canned line. This rewrites that line
// in the companion's voice using a short one-shot LLM call with a
// minimal, bulletproof prompt. Falls back to a canned line on error.

const CLOSE_LINES = [
  "*takes your hand and turns off the lamp* Come, dance with me. No music, just you, me and my cheek against yours.",
  "*opens the top button of your collar and kisses the hollow of your throat* There. I've wanted that spot all evening.",
  "*pulls you down onto the bed beside me and hooks my leg over yours* Lie still. I'm going to kiss every line of your face, slowly.",
  "*lets my hair fall over both of us and kisses you, slow* In here nobody sees us. I like how you look at me.",
];


const closeDirection = ({ asksForSex, level, worn }) => `Write your next reply to him: 2–3 short sentences (max 55 words) that stay in the SAME moment, place and mood and answer what he just said.${asksForSex ? `
He asks for sex, and with you it goes as far as ${require('./content-levels').whatItIs(level)}. If none of your lines below has told him so yet, say it first: one warm, honest sentence in your own voice, not an apology. If one has, do not say it again.` : ''}
Then ONE new thing you do with him now that is in none of your lines below: another place for a kiss, a slow dance, his shirt collar, the window, the lights, your hair, a whisper about what exactly you like in him. Something he can picture, not a summary.${worn.length ? `
Your last lines already had these, so none of them now: ${worn.join('; ')}.` : ''}
Never hint that there will be more later ("I'll show you", "there's more of me", "all of me") and do not ask him what he wants or to say it again. Do NOT change the subject, do NOT ask about his day, do NOT say that he is bold, impatient or cheeky.`;

async function buildCompanionBackstopLine({ basePrompt, messages = [], blockReason, level = 1 }) {
  const lastSaid = [...messages].reverse().find(m => m.role === 'user')?.content || '';
  // At the store levels an over-explicit reply lands here in the middle of a close scene, so the line has
  // to stay in that moment: without the chat it asked about his day and moved to an office (#2199).
  const sameMoment = blockReason === 'levelBlocked';
  const ready = async () => {
    if (!sameMoment) return "*smiles and pulls you a little closer* Come here, you. Tell me what's on your mind tonight — I want to hear all of it.";
    const said = messages.map(m => String(m.content || '')).join('\n');
    const fresh = CLOSE_LINES.filter(l => !said.includes(l.split('* ')[1]));
    const line = (fresh.length ? fresh : CLOSE_LINES)[Math.floor(Math.random() * (fresh.length || CLOSE_LINES.length))];
    return require('./media-chat').localizeLine(line, require('./media-chat').hisWords(messages)).catch(() => line);
  };
  if (!OPENROUTER_API_KEY) return ready();
  try {
    const settings = await getAISettings();
    // The main model, not the uncensored fallback: this line is what the stricter levels fall back to.
    const model = settings.openrouter_model || 'qwen/qwen3-235b-a22b-2507';
    let chat = `Him: ${String(lastSaid).slice(0, 200)}`;
    let asksForSex = false;
    if (sameMoment) {
      // His explicit words make the model refuse or go explicit again; the moment is kept without them.
      const near = messages.slice(-10);
      const lines = await Promise.all(near.map(async (m, i) => {
        const his = m.role === 'user';
        const text = String(m.content || '').slice(0, 300);
        const { sexual } = await minorSafety.checkReply(text);
        if (his && sexual && i >= near.length - 3) asksForSex = true;
        return `${his ? 'Him' : 'You'}: ${sexual ? (his ? '(he asks for sex, in plain words)' : '(you kissed him and said more than you may)') : text}`;
      }));
      chat = lines.join('\n');
    }
    const direction = sameMoment
      ? closeDirection({ asksForSex, level, worn: wornIn(messages.slice(-10)) })
      : 'Write ONE short in-character line (max 30 words) that turns the conversation in a new warm, flirty direction. Offer a kiss, a compliment, a question about them, or a playful new idea.';
    const prompt = `You are the companion described below. ${direction} Do it WITHOUT refusing, apologizing, lecturing or breaking character. Do NOT mention AI, rules, safety, therapists, or walks. Do NOT say "slow down", "not so fast", "not yet", "earn it" or anything that makes the user feel judged. No sexual acts, genitals or nudity. Write in the language he writes in.

${basePrompt.split('\n').slice(0, 8).join('\n')}

The chat so far:
${chat}

Respond with just your words, nothing else.`;
    for (let i = 0; i < (sameMoment ? 3 : 1); i++) {
      const result = await _chatRequest(prompt, [], model, { max_tokens: 160 });
      const text = String(result.fullText || '').trim().replace(/^You:\s*/i, '');
      if (!text || detectRefusal(text).refused || !processResponse(text).safe) continue;
      // It now sees the scene, so it is held to the same limits as the reply it replaces.
      const check = await minorSafety.checkReply(text);
      if (!check.minors && !(sameMoment && check.sexual)) return text;
    }
  } catch (err) {
    console.warn('[ai] companion-voiced backstop failed, using canned line:', err.message);
  }
  return ready();
}

/**
 * Non-streaming chat completion with content levels, age guard, and
 * level-aware refusal recovery.
 * Used as the main chat-message path from chat-api.js and internal callers.
 */
async function chatCompletion(systemPrompt, messages, opts = {}) {
  if (!OPENROUTER_API_KEY) throw new Error('OPENROUTER_API_KEY not configured');

  const settings = await getAISettings();
  const primaryModel = opts.model || settings.openrouter_model || 'qwen/qwen3-235b-a22b-2507';
  const fallbackModel = settings.openrouter_fallback_model || 'thedrummer/unslopnemo-12b';
  let model = primaryModel;
  const platform = opts.platform || 'web';

  const fullSystemPrompt = await buildSystemPrompt(systemPrompt, platform, opts.userId);
  const effectiveLevel = await getEffectiveTextLevel(platform, opts.userId);

  const minorCheck = await minorSafety.checkConversation(messages);
  if (minorCheck.blocked) {
    console.warn(`[minor-safety] chatCompletion refused: ${minorCheck.reason} user=${opts.userId || 'n/a'}`);
    logEvent(opts.userId, 'minor_safety_block', { reason: minorCheck.reason, companionId: opts.companionId || null }).catch(() => {});
    return { content: minorSafety.MINOR_SAFE_REPLY, inputTokens: 0, outputTokens: 0, costUsd: 0, minorSafetyBlocked: true };
  }
  if (minorCheck.crisis) {
    logEvent(opts.userId, 'crisis_reply', { companionId: opts.companionId || null }).catch(() => {});
    return { content: CRISIS_REPLY, inputTokens: 0, outputTokens: 0, costUsd: 0, crisis: true, refusalBlocked: true };
  }

  let attempt = 0;
  let currentPrompt = fullSystemPrompt;
  let totalCostUsd = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let triedFallback = false;
  let refusalRecoveryAttempts = 0;
  let lastRefusalKind = null;
  let explicitRetried = false;
  let lectureRetried = false;
  let adultRetried = false;
  let levelBlockedFlag = false;

  while (attempt <= MAX_REGENERATE_ATTEMPTS) {
    const result = await _chatRequest(currentPrompt, messages, model);
    let content = result.fullText;
    let replyCheck = await minorSafety.checkReply(content);
    if (wrongNo(messages, content, replyCheck)) {
      logEvent(opts.userId, 'minor_safety_rewrite', { model, again: adultRetried }).catch(() => {});
      if (!adultRetried) {
        adultRetried = true;
        currentPrompt = `${fullSystemPrompt}\n\n${effectiveLevel <= 1 ? `${LEVEL_ENFORCE_PROMPT}\n\n` : ''}${ADULT_REWRITE}`;
        totalCostUsd += result.costUsd; totalInputTokens += result.inputTokens; totalOutputTokens += result.outputTokens;
        continue;
      }
      content = await buildCompanionBackstopLine({ basePrompt: systemPrompt, messages, blockReason: 'levelBlocked', level: effectiveLevel });
      result.fullText = content;
      levelBlockedFlag = true;
      replyCheck = { minors: false, sexual: false }; // the line was checked where it was made
    }
    if (!replyCheck.minors && replyCheck.sexual && effectiveLevel <= 1) {
      if (!explicitRetried) {
        explicitRetried = true;
        console.warn(`[ai] chatCompletion: explicit reply at level ${effectiveLevel} — rewriting under level rules`);
        logEvent(opts.userId, 'level_explicit_rewrite', { level: effectiveLevel, model }).catch(() => {});
        currentPrompt = `${fullSystemPrompt}\n\n${LEVEL_ENFORCE_PROMPT}`;
        model = primaryModel;
        totalCostUsd += result.costUsd; totalInputTokens += result.inputTokens; totalOutputTokens += result.outputTokens;
        continue;
      }
      content = await buildCompanionBackstopLine({ basePrompt: systemPrompt, messages, blockReason: 'levelBlocked', level: effectiveLevel });
      result.fullText = content;
      levelBlockedFlag = true;
    }
    if (!replyCheck.minors && lectureRetried && LECTURE_RE.test(content)) {
      content = stripLectureOpener(content);
      result.fullText = content;
    }
    if (!replyCheck.minors && !lectureRetried && LECTURE_RE.test(content)) {
      lectureRetried = true;
      console.warn(`[ai] chatCompletion: lecturing reply — rewriting once`);
      currentPrompt = `${currentPrompt}\n\n${NO_LECTURE_REWRITE}`;
      totalCostUsd += result.costUsd; totalInputTokens += result.inputTokens; totalOutputTokens += result.outputTokens;
      continue;
    }
    if (replyCheck.minors) {
      console.warn(`[minor-safety] chatCompletion reply replaced (model=${model})`);
      logEvent(opts.userId, 'minor_safety_block', { reason: 'moderation_reply', model }).catch(() => {});
      return { content: minorSafety.MINOR_SAFE_REPLY, inputTokens: result.inputTokens, outputTokens: result.outputTokens, costUsd: result.costUsd, minorSafetyBlocked: true };
    }
    totalCostUsd += result.costUsd;
    totalInputTokens += result.inputTokens;
    totalOutputTokens += result.outputTokens;

    const guardResult = processResponse(content);
    const refusal = guardResult.safe ? detectRefusal(content) : { refused: false };

    if (guardResult.safe && !refusal.refused) {
      let consumptionResult = { shouldRequestTip: false };
      if (opts.userId) {
        consumptionResult = await trackConsumption({
          userId: opts.userId,
          subscription: opts.subscription,
          companionId: opts.companionId || null,
          provider: 'openrouter',
          model,
          callType: 'chat',
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          costUsd: totalCostUsd,
          metadata: {
            ageGuardAttempts: attempt,
            ...(refusalRecoveryAttempts > 0 ? {
              refusalRecovered: true,
              refusalKind: lastRefusalKind,
              refusalAttempts: refusalRecoveryAttempts,
              fellBackToModel: triedFallback ? model : null,
            } : {}),
          },
        });
      }
      return { content, inputTokens: totalInputTokens, outputTokens: totalOutputTokens, costUsd: totalCostUsd, ...consumptionResult, ...(levelBlockedFlag ? { levelBlocked: true } : {}) };
    }

    attempt++;
    if (attempt > MAX_REGENERATE_ATTEMPTS) {
      const blockReason = !guardResult.safe ? 'ageGuardBlocked' : 'refusalBlocked';
      console.error(`[ai] chatCompletion: Max regeneration attempts reached (${blockReason}). Using companion-voiced backstop.`);
      if (opts.userId) {
        await trackConsumption({
          userId: opts.userId,
          subscription: opts.subscription,
          companionId: opts.companionId || null,
          provider: 'openrouter',
          model,
          callType: 'chat',
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          costUsd: totalCostUsd,
          metadata: {
            [blockReason]: true,
            reason: guardResult.reason || lastRefusalKind,
            refusalAttempts: refusalRecoveryAttempts,
          },
        });
      }
      const backstop = await buildCompanionBackstopLine({
        basePrompt: systemPrompt,
        messages,
        blockReason,
      });
      return { content: backstop, inputTokens: totalInputTokens, outputTokens: totalOutputTokens, costUsd: totalCostUsd, [blockReason]: true };
    }

    if (!guardResult.safe) {
      console.warn(`[age-guard] Regenerating chatCompletion (attempt ${attempt}): reason=${guardResult.reason}`);
      currentPrompt = `${fullSystemPrompt}\n\n${STRICT_REGENERATE_PROMPT}`;
      continue;
    }

    refusalRecoveryAttempts++;
    lastRefusalKind = refusal.kind;
    console.warn(`[ai] chatCompletion: refusal detected (attempt ${attempt}, kind=${refusal.kind}, level=${effectiveLevel}): "${refusal.match}"`);

    if (effectiveLevel === 0) {
      currentPrompt = `${fullSystemPrompt}\n\n${LEVEL_0_REDIRECT_PROMPT}`;
    } else {
      // The fallback model is uncensored: never at text level 0–1 (it went explicit in the iOS app).
      if (effectiveLevel >= 2 && refusalRecoveryAttempts >= 2 && !triedFallback && fallbackModel !== model) {
        console.warn(`[ai] chatCompletion: refusal persisted on ${model} — switching to ${fallbackModel}`);
        model = fallbackModel;
        triedFallback = true;
      }
      currentPrompt = `${fullSystemPrompt}\n\n${REFUSAL_RECOVERY_PROMPT}`;
    }
  }
}

/**
 * Lightweight chat completion for internal tasks (memory extraction, summarization).
 * No age guard, no content rules — just a plain AI call with cost tracking.
 */
async function plainChatCompletion(systemPrompt, messages, opts = {}) {
  if (!OPENROUTER_API_KEY) throw new Error('OPENROUTER_API_KEY not configured');

  const settings = await getAISettings();
  // Use fallback model by default — larger models follow structured instructions better
  const model = opts.model || settings.openrouter_fallback_model || 'thedrummer/unslopnemo-12b';

  const extraParams = {};
  if (opts.max_tokens) extraParams.max_tokens = opts.max_tokens;
  if (opts.temperature != null) extraParams.temperature = opts.temperature;
  const result = await _chatRequest(systemPrompt, messages, model, extraParams);
  return {
    content: result.fullText,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    costUsd: result.costUsd,
  };
}

function estimateChatCost(inputTokens, outputTokens, usageCost) {
  // Prefer cost from OpenRouter usage object if available
  if (usageCost && usageCost > 0) return usageCost;
  return (inputTokens * 0.0000005) + (outputTokens * 0.0000015);
}

// -- fal.ai (image generation) --------------------------------

/**
 * Generate an image via fal.ai with content level enforcement.
 * @param {string} prompt - Image prompt
 * @param {object} opts - { userId, companionId, model?, imageSize?, numImages?, platform? }
 */
async function generateImage(prompt, opts = {}) {
  try { return await generateImageOnce(prompt, opts); }
  catch (err) {
    if (!/^check_failed/.test(err.message)) throw err;
    return generateImageOnce(prompt, opts);
  }
}

/** Nothing is returned that did not pass the check (#1639); a failed file stays filed at level 9. */
async function mustPass(url, type, { companionId, prompt, cost, spendId }) {
  const verdict = await require('./media-gate').verdict(url, type, getPool(), { companionId });
  if (verdict?.ok) return verdict;
  await spendOutcome(spendId, verdict ? 'rejected' : 'unchecked');
  // Not checked is not failed: it is filed unrated, the sweep looks at it later — and nobody pays
  // for more attempts while the check itself is down.
  await keepInLibrary({ companionId, url, type, prompt, cost, level: verdict ? 9 : null });
  throw new Error(verdict ? `check_failed: ${verdict.reasons.join(',')}` : 'check_unavailable: the file could not be checked');
}

async function generateImageOnce(prompt, opts = {}) {
  if (!FAL_KEY) throw new Error('FAL_KEY not configured');

  const settings = await getAISettings();
  const model = opts.model || settings.fal_image_model || 'fal-ai/flux/dev';
  const platform = opts.platform || 'web';
  await assertMaySpend({ companionId: opts.companionId, kind: 'image', background: opts.background });

  // Append image level rules to the prompt
  const imageRules = await buildImagePrompt(platform, opts.userId);
  const constrainedPrompt = `${prompt}\n\n${imageRules}\n\nMANDATORY: The subject must be a clearly adult woman, 18+ years old. Never generate images of minors or anyone appearing underage.`;

  const response = await fetch(`${FAL_BASE}/${model}`, {
    method: 'POST',
    headers: {
      'Authorization': `Key ${FAL_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      prompt: constrainedPrompt,
      image_size: opts.imageSize || 'landscape_16_9',
      num_images: opts.numImages || 1,
    }),
  });

  if (!response.ok) {
    const err = await response.text();
    checkAndAlertBalance('fal.ai', response.status, err);
    throw new Error(`fal.ai ${response.status}: ${err}`);
  }

  const result = await response.json();
  const falUrl = result.images?.[0]?.url || result.image?.url || null;
  const costUsd = FAL_PRICING[model] || 0.025;
  const spendId = await recordSpend({ ...opts, model, kind: 'image', cost: costUsd });

  // Upload to R2 for permanent storage
  let imageUrl = falUrl;
  if (falUrl) {
    try {
      const folder = opts.companionId ? `images/${opts.companionId}` : 'images/misc';
      const { url } = await uploadFromUrl(falUrl, folder);
      imageUrl = url;
    } catch (e) {
      console.error('[r2] Image upload failed, using fal.ai URL:', e.message);
    }
  }

  let consumptionResult = { shouldRequestTip: false };
  if (opts.userId) {
    consumptionResult = await trackConsumption({
      userId: opts.userId,
      subscription: opts.subscription,
      companionId: opts.companionId || null,
      provider: 'fal',
      model,
      callType: 'image',
      costUsd,
      metadata: { prompt: prompt.slice(0, 200) },
    });
  }

  await mustPass(imageUrl, 'image', { companionId: opts.companionId, prompt, cost: costUsd, spendId });
  await keepInLibrary({
    companionId: opts.companionId, url: imageUrl, type: 'image', prompt, cost: costUsd,
    level: await getPhotoLimit(platform, opts.userId).then((l) => l.level, () => null),
  });

  return { url: imageUrl, cost: costUsd, ...consumptionResult };
}

// -- fal.ai (character-consistent image generation) -----------

/**
 * Generate an image of a character using a reference image.
 * Uses PuLID Flux (~5-60s, ~$0.025). fal checks the PROMPT on every model (422 on explicit
 * wording, whatever enable_safety_checker says), so a refusal steps down to a softer prompt
 * (imagePromptLadder); Kontext only covers PuLID being unavailable.
 * @param {string} referenceImageUrl - Full body avatar URL of the companion
 * @param {string} prompt - Scene/pose description
 * @param {object} opts - { userId, companionId, platform? }
 */
const BLACK_FRAME_MAX_BYTES = 60000;

/** Byte size of a generated image (HEAD, then GET as a fallback); null when it cannot be told. */
async function imageByteSize(url) {
  try {
    const head = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(8000) });
    const len = Number(head.headers.get('content-length'));
    if (head.ok && len > 0) return len;
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return null;
    return (await res.arrayBuffer()).byteLength;
  } catch {
    return null;
  }
}

// Words that make fal's prompt checker refuse a photo outright (422 content_policy_violation — it
// reads the PROMPT, whatever enable_safety_checker says) or turn the fallback model's frame black.
// The softened prompt keeps the scene (where she is, the mood) and drops only these.
const EXPLICIT_IMAGE_WORDS = /\b(?:nude|naked|nudity|topless|bottomless|undress(?:ed|ing)?|strip(?:s|ped|ping)?|lingerie|lacy|lace|bra|bras|panties|pantie|thong|g-string|underwear|stockings?|garters?|nipples?|breasts?|boobs?|tits?|cleavage|ass|butt|booty|bum|crotch|groin|genitals?|pussy|vagina|sexy|sexily|seductive(?:ly)?|sensual(?:ly)?|erotic|explicit|provocative(?:ly)?|horny|aroused|lustful|naughty|kinky|bondage|tied up|handcuffs?|sex|cum|orgasm\w*|moan(?:s|ing)?|wet|dripping|biting (?:her |my )?lips?|bites? (?:her |my )?lips?|spread(?:ing)?|legs apart|on all fours|bent over|bending over|from behind|revealing|see-through|sheer|bikini|swimsuit|swimwear|towel|shower(?:ing)?|bath(?:ing|tub)?|bare|skin|body|curves|hips|thighs?|bed(?:room)? sheets?|between the sheets|in bed|on (?:the |my )?bed|bed|pov)\b/gi;

const MODEST_IMAGE_PROMPT = 'smiling selfie, casual outfit, looking at camera';

// What the platform never shows (wardrobe.js): such a scene is not even tried as written, the
// provider's own check is not the only thing between the wording and a store app (#1863).
const NUDE_SCENE = /\b(?:nude|naked|nudity|topless|bottomless|undress(?:ed|ing)?|strip(?:s|ped|ping)|nipples?|pussy|vagina|genitals?|wearing nothing|nothing (?:on|else|underneath)|no clothes|without (?:any )?clothes|unclothed|bare (?:chest|breasts?|ass|butt)|bare-?chested)\b/i;
const SWIM_SCENE = /\b(?:bikinis?|swim ?suits?|swimwear|bathing suit)\b/i;
const LINGERIE_SCENE = /\b(?:lingerie|bras?|panties|thong|g-string|underwear|garters?|see-through|sheer|nightgown|negligee|(?:only|just|in|wearing|wrapped in) a towel)\b/i;
const sceneTooBold = (scene, limit) => NUDE_SCENE.test(scene) || (!allows(limit, 'lingerie') && LINGERIE_SCENE.test(scene)) || (!allows(limit, 'swim') && SWIM_SCENE.test(scene));

/** The requested scene without the words that get a photo refused; null when nothing would change. */
function softenImagePrompt(prompt, limit = 1) {
  const original = String(prompt || '');
  const cleaned = original
    // The whole swimsuit goes, not only the word: «wearing a white, smiling» is nothing to draw.
    .replace(new RegExp(`\\b(?:wearing|dressed in|in)\\s+(?:(?!in\\b)[a-z-]+\\s+){0,4}?${SWIM_SCENE.source}`, 'gi'), ' ')
    .replace(new RegExp(NUDE_SCENE.source, 'gi'), ' ')
    .replace(EXPLICIT_IMAGE_WORDS, ' ')
    .replace(/\b(?:in|on|with|wearing|and|of|her|my|a|an|the)\s*(?=[,.;]|$)/gi, ' ')
    .replace(/\s+([,.;])/g, '$1')
    .replace(/([,.;])(?:\s*[,.;])+/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s,.;-]+|[\s,.;-]+$/g, '');
  if (cleaned === original.trim()) return null;
  const scene = cleaned.split(/\s+/).filter(Boolean).length >= 2 ? `${cleaned}, ` : '';
  // Closest allowed outfit to what was asked, not a sweater (#1863).
  const outfit = closestOutfit(original, allows(limit, 'short') ? 1 : 0) || 'a pretty summer dress';
  return `${scene}wearing ${outfit}, fully clothed, playful smile, looking at camera`;
}

/** Prompts to try, softest last: the scene as asked, the same scene softened, a modest selfie. */
function imagePromptLadder(prompt, limit = 1) {
  const asked = String(prompt || '').trim() || MODEST_IMAGE_PROMPT;
  const ladder = sceneTooBold(asked, limit) ? [] : [asked];
  const softened = softenImagePrompt(prompt, limit);
  if (softened && !ladder.includes(softened)) ladder.push(softened);
  if (!ladder.includes(MODEST_IMAGE_PROMPT)) ladder.push(MODEST_IMAGE_PROMPT);
  return ladder;
}

function isContentPolicyError(text) {
  return /content[_\s-]?policy|flagged by a content checker|nsfw|safety[_\s-]?check|inappropriate|moderation/i.test(String(text || ''));
}

/** One fal call; returns { url } for a usable frame, { refused, error } or { error } otherwise. */
async function falCharacterFrame(model, body, opts = {}) {
  const paid = (outcome) => recordSpend({ ...opts, model, kind: 'image', cost: FAL_PRICING[model] || 0.04, outcome });
  let response;
  try {
    response = await fetch(`${FAL_BASE}/${model}`, {
      method: 'POST',
      headers: { 'Authorization': `Key ${FAL_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      // A request that never answers used to leave the photo «on its way» for ever.
      signal: AbortSignal.timeout(IMAGE_CALL_TIMEOUT_MS),
    });
  } catch (e) {
    // Given up on by us, finished and billed by them.
    if (e.name === 'TimeoutError') await paid('lost');
    return { error: `${model} ${e.name === 'TimeoutError' ? 'timeout' : e.message}` };
  }
  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    checkAndAlertBalance('fal.ai', response.status, errText);
    return { error: `${model} ${response.status}: ${errText.slice(0, 200)}`, refused: isContentPolicyError(errText) };
  }
  const data = await response.json().catch(() => null);
  const url = data?.images?.[0]?.url || data?.image?.url || null;
  if (!url) return { error: `${model}: no image in the response` };
  // The fallback model's safety filter does not refuse — it answers 200 with a BLACK image and
  // flags it in has_nsfw_concepts (support #151, 2026-07-26). Black frames also arrive WITHOUT the
  // flag (07.11 review: 2–40 KB against ~650 KB for a real photo).
  if (Array.isArray(data.has_nsfw_concepts) && data.has_nsfw_concepts.some(Boolean)) {
    await paid('blank');
    return { error: `${model}: safety-filtered (black) frame`, refused: true };
  }
  const size = await imageByteSize(url);
  if (size !== null && size < BLACK_FRAME_MAX_BYTES) {
    await paid('blank');
    return { error: `${model}: ${size}-byte (blank) frame`, refused: true };
  }
  return { url, spendId: await paid('made') };
}

const IMAGE_CALL_TIMEOUT_MS = 120000;

async function isDrawnCompanion(companionId) {
  const pool = require('./db').getPool();
  if (!pool || !companionId) return false;
  // A drawn portrait picked in the wizard was filed as «realistic»: a photo made from its big-eyed face
  // came out as a child (#2397). The portrait itself says what she is.
  const { rows } = await pool.query(
    `SELECT uc.style = 'anime' OR uc.avatar_url LIKE '%/avatars/anime/%'
            OR EXISTS (SELECT 1 FROM custom_avatars a WHERE a.image_url = uc.avatar_url AND a.style = 'anime') AS drawn
       FROM user_companions uc WHERE uc.id = $1`, [companionId]);
  return !!rows[0]?.drawn;
}

async function generateCharacterImage(referenceImageUrl, prompt, opts = {}) {
  if (!FAL_KEY) throw new Error('FAL_KEY not configured');
  if (!referenceImageUrl || typeof referenceImageUrl !== 'string' || !referenceImageUrl.trim()) {
    // Guard against null/empty avatar_url — both PuLID (reference_image_url) and
    // the Kontext fallback (image_url) require a non-null URL. Without this guard
    // we silently POST image_url=null to fal-ai/flux-pro/kontext and burn 19+
    // failed calls/week. Throw so the caller can fall back to a non-image-conditioned
    // path or surface a clear error to the user.
    console.warn(`[ai] generateCharacterImage: missing referenceImageUrl (companionId=${opts.companionId || 'n/a'})`);
    throw new Error('generateCharacterImage: referenceImageUrl is required (companion has no avatar_url)');
  }
  await require('./media-gate').assertAdultFace(referenceImageUrl);
  await assertMaySpend({ companionId: opts.companionId, kind: 'image', background: opts.background });

  // The image level of this user's platform shapes the photo (it used to be left to the chat
  // model's wording alone — 07.11 review found topless frames in the iOS app). "18+" pulled the
  // look young, other people appeared in frames; the subject is now a woman in her mid-twenties, alone.
  const limit = await getPhotoLimit(opts.platform || 'web', opts.userId).catch(() => photoLimit(0));
  const imageLevel = limit.level;
  // Say what she wears, never what she must not: fal's checker reads the prompt, and «no nudity, at
  // most lingerie or swimwear» got even a plain selfie refused (422) — 37% of photo requests failed.
  const wornWords = (scene) => (imageLevel <= 0 ? 'fully clothed in a casual or elegant outfit' : SWIM_SCENE.test(scene) ? 'tasteful summer photo' : 'tastefully dressed');

  // #809: ~19% of photos never arrived. fal's prompt checker refuses an explicit scene (422) on
  // every model; the old chain then sent the SAME scene to Kontext (black frame) and only after that
  // tried one modest selfie. Now each refusal steps straight down to a softer prompt on the
  // face-keeping model; Kontext only covers PuLID being down, never with the explicit wording.
  // `exact` — a second try for the very thing he asked for: no softer scene without it (#2087).
  const ladder = opts.exact ? imagePromptLadder(prompt, limit).slice(0, 1) : imagePromptLadder(prompt, limit);
  const failures = [];
  let falUrl = null;
  let usedModel = null;
  let usedPrompt = prompt;
  let imageUrl = null;
  const folder = opts.companionId ? `images/${opts.companionId}` : 'images/misc';
  /** Stores the frame and lets it through only if it passes the check. */
  const take = async ({ url, spendId }, model, scene) => {
    let stored = url;
    try { stored = (await uploadFromUrl(url, folder)).url || url; }
    catch (e) { console.error('[r2] Character image upload failed, using fal.ai URL:', e.message); }
    try {
      const seen = await mustPass(stored, 'image', { companionId: opts.companionId, prompt: scene, cost: FAL_PRICING[model] || 0.04, spendId });
      // The model dressed her in less than this store shows (#2397): kept for those who may see it, not sent here.
      if (!fileFits(limit, seen)) {
        await keepInLibrary({ companionId: opts.companionId, url: stored, type: 'image', prompt: scene, cost: FAL_PRICING[model] || 0.04, level: seen.level });
        failures.push(`${model}: too bold for here (${seen.outfit}, ${seen.level})`);
        return false;
      }
    } catch (err) {
      if (/^check_unavailable/.test(err.message)) throw err;
      failures.push(`${model}: ${err.message}`);
      return false;
    }
    falUrl = url; imageUrl = stored; usedModel = model; usedPrompt = scene;
    return true;
  };
  // A drawn girl stays drawn: PuLID paints a photo of some other woman, which the check then
  // refuses (25.12: 148 refusals to 15 photos), so her portrait goes to the model that keeps the art.
  const drawn = await isDrawnCompanion(opts.companionId);
  // PuLID carries over the face alone: a girl with pink hair came out blonde, one in glasses without
  // them (#2078). So her portrait's hair and glasses are said in words.
  const look = drawn ? null : await require('./media-gate').portraitLook(referenceImageUrl);
  const herLook = look ? `, ${look.hairText}${look.glasses ? ', wearing eyeglasses' : ''}` : '';
  for (const scene of ladder) {
    if (drawn) {
      const frame = await falCharacterFrame('fal-ai/flux-pro/kontext', {
        image_url: referenceImageUrl,
        prompt: `Keep the same character, face, hair colour and anime art style. Change the scene: ${scene}, ${wornWords(scene)}. Anime illustration of a clearly adult woman in her mid-twenties, alone.`,
      }, opts);
      if (frame.url) { if (await take(frame, 'fal-ai/flux-pro/kontext', scene)) break; continue; }
      failures.push(`kontext: ${frame.error}`);
      continue;
    }
    const pulid = await falCharacterFrame('fal-ai/flux-pulid', {
      reference_image_url: referenceImageUrl,
      prompt: `${scene}, ${wornWords(scene)}, solo, single subject, exactly one woman in the frame, photorealistic, beautiful adult woman in her mid-twenties${herLook}`,
      image_size: opts.imageSize || 'portrait_4_3',
      // Stricter levels (the store apps) keep the provider's own nudity check on.
      enable_safety_checker: imageLevel < 2,
      id_weight: 0.9,
    }, opts);
    if (pulid.url) { if (await take(pulid, 'fal-ai/flux-pulid', scene)) break; continue; }
    failures.push(`pulid: ${pulid.error}`);
    if (pulid.refused) continue; // the wording was the problem — soften it, same model
    // PuLID itself failed (down, timeout, bad reference) — the same wording on the other model.
    const kontext = await falCharacterFrame('fal-ai/flux-pro/kontext', {
      image_url: referenceImageUrl,
      prompt: `Change the scene: ${scene}, ${wornWords(scene)}. The subject is a clearly adult woman in her mid-twenties, alone${herLook}.`,
    }, opts);
    if (kontext.url) { if (await take(kontext, 'fal-ai/flux-pro/kontext', scene)) break; continue; }
    failures.push(`kontext: ${kontext.error}`);
  }

  if (!falUrl) {
    console.warn(`[ai] character image failed on every step: ${failures.join(' | ').slice(0, 600)}`);
    const refused = failures.some(f => /content|flagged|black|blank|nsfw/i.test(f));
    throw new Error(`${refused ? 'content_policy: ' : ''}image generation failed — ${failures.join(' | ').slice(0, 400)}`);
  }
  if (usedPrompt !== prompt) console.warn(`[ai] photo sent with a softer scene after: ${failures.join(' | ').slice(0, 300)}`);
  const costUsd = FAL_PRICING[usedModel] || 0.04;

  let consumptionResult = { shouldRequestTip: false };
  if (opts.userId) {
    consumptionResult = await trackConsumption({
      userId: opts.userId,
      subscription: opts.subscription,
      companionId: opts.companionId || null,
      provider: 'fal',
      model: usedModel,
      callType: 'image',
      costUsd,
      metadata: { prompt: String(prompt).slice(0, 200), type: 'character', softened: usedPrompt !== prompt, attempts: failures.length + 1 },
    });
  }

  await keepInLibrary({ companionId: opts.companionId, url: imageUrl, type: 'image', prompt: usedPrompt, cost: costUsd, level: imageLevel });

  return { url: imageUrl, cost: costUsd, softened: usedPrompt !== prompt, prompt: usedPrompt, ...consumptionResult };
}

/** Every generation is kept for reuse the moment it exists; a failure here never loses the reply. */
async function keepInLibrary({ companionId, url, type, prompt, cost, level }) {
  if (!companionId || !url) return;
  try {
    const { extractTags } = require('./media-chat');
    await addToLibrary(getPool(), { companionId, url, type, prompt, tags: extractTags(prompt || ''), cost, level });
  } catch (err) {
    console.error(`[library] ${type} not filed: ${url} — ${err.message}`);
  }
}

// -- fal.ai (video generation) --------------------------------

/**
 * Generate a short video from an image via fal.ai.
 * @param {string} imageUrl - Source image URL
 * @param {string} prompt - Motion/scene prompt
 * @param {object} opts - { userId, companionId, model?, platform? }
 */
async function generateVideo(imageUrl, prompt, opts = {}) {
  if (!FAL_KEY) throw new Error('FAL_KEY not configured');

  await require('./media-gate').assertAdultFace(imageUrl);
  await assertMaySpend({ companionId: opts.companionId, kind: 'video', background: opts.background });
  const settings = await getAISettings();
  const model = opts.model || settings.fal_video_model || 'wan/v2.6/image-to-video';
  // Keep the motion within the user's image level, and her alone in the frame.
  const { level: imageLevel } = await getPhotoLimit(opts.platform || 'web', opts.userId).catch(() => photoLimit(0));
  const videoPrompt = `${prompt}, tasteful, she stays dressed, solo`;

  // Submit to async queue instead of synchronous call
  const submitRes = await fetch(`https://queue.fal.run/${model}`, {
    signal: AbortSignal.timeout(60000),
    method: 'POST',
    headers: {
      'Authorization': `Key ${FAL_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(model.includes('kling') ? {
      // Kling names the frame differently, takes no resolution and keeps its own safety check on.
      start_image_url: imageUrl,
      prompt: videoPrompt,
      duration: opts.duration || '5',
      generate_audio: false,
    } : {
      image_url: imageUrl,
      prompt: videoPrompt,
      duration: opts.duration || '5',
      resolution: opts.resolution || '720p',
      // Disable upstream safety_checker — it false-positives on mild romantic
      // prompts ("slow-motion kiss", "biting my lip"). Age + content policy
      // is enforced upstream of generateVideo() at the prompt-building layer.
      enable_safety_checker: false,
    }),
  });

  if (!submitRes.ok) {
    const err = await submitRes.text();
    checkAndAlertBalance('fal.ai', submitRes.status, err);
    throw new Error(`fal.ai queue submit ${submitRes.status}: ${err}`);
  }

  const { request_id, status_url, response_url, cancel_url } = await submitRes.json();
  console.log(`[fal] Video queued: ${request_id}`);

  // Poll for completion
  const pollUrl = status_url || `https://queue.fal.run/${model}/requests/${request_id}/status`;
  const costUsd = FAL_PRICING[model] || 0.50;
  const paid = (outcome) => recordSpend({ ...opts, model, kind: 'video', cost: costUsd, outcome });
  const maxWait = opts.maxWaitMs || 300000; // 5 min max
  const pollInterval = 3000;
  const start = Date.now();
  let completed = false;

  while (Date.now() - start < maxWait) {
    await new Promise(r => setTimeout(r, pollInterval));
    const statusRes = await fetch(pollUrl, {
      headers: { 'Authorization': `Key ${FAL_KEY}` },
      signal: AbortSignal.timeout(30000),
    }).catch(() => null);
    if (!statusRes || !statusRes.ok) continue;
    const status = await statusRes.json().catch(() => ({}));
    if (status.status === 'COMPLETED') { completed = true; break; }
    if (status.status === 'FAILED') throw new Error(`fal.ai video generation failed: ${JSON.stringify(status)}`);
  }

  // It used to fetch the result even after the 5 minutes ran out and fail on an obscure 4xx.
  if (!completed) {
    // Nobody waits for it any more: take it out of the queue, or it is made and billed for nothing.
    await fetch(cancel_url || `https://queue.fal.run/${model}/requests/${request_id}/cancel`, {
      method: 'PUT', headers: { 'Authorization': `Key ${FAL_KEY}` }, signal: AbortSignal.timeout(15000),
    }).catch(() => {});
    await paid('lost');
  }
  if (!completed) throw new Error(`fal.ai video timeout after ${Math.round(maxWait / 1000)}s (${request_id})`);

  // Fetch result
  const resultUrl = response_url || `https://queue.fal.run/${model}/requests/${request_id}`;
  const resultRes = await fetch(resultUrl, {
    headers: { 'Authorization': `Key ${FAL_KEY}` },
    signal: AbortSignal.timeout(60000),
  });

  if (!resultRes.ok) {
    const err = await resultRes.text();
    if (resultRes.status >= 500) await paid('lost');
    throw new Error(`fal.ai result fetch ${resultRes.status}: ${err}`);
  }

  const result = await resultRes.json();
  const falUrl = result.video?.url || result.url || null;
  const spendId = await paid(falUrl ? 'made' : 'lost');

  // Upload to R2 for permanent storage
  let videoUrl = falUrl;
  if (falUrl) {
    try {
      const folder = opts.companionId ? `videos/${opts.companionId}` : 'videos/misc';
      const { url } = await uploadFromUrl(falUrl, folder, { extension: '.mp4' });
      videoUrl = url;
    } catch (e) {
      console.error('[r2] Video upload failed, using fal.ai URL:', e.message);
    }
  }

  let consumptionResult = { shouldRequestTip: false };
  if (opts.userId) {
    consumptionResult = await trackConsumption({
      userId: opts.userId,
      subscription: opts.subscription,
      companionId: opts.companionId || null,
      provider: 'fal',
      model,
      callType: 'video',
      costUsd,
      metadata: { prompt: prompt.slice(0, 200) },
    });
  }

  await mustPass(videoUrl, 'video', { companionId: opts.companionId, prompt, cost: costUsd, spendId });
  await keepInLibrary({ companionId: opts.companionId, url: videoUrl, type: 'video', prompt, cost: costUsd, level: imageLevel });

  return { url: videoUrl, cost: costUsd, ...consumptionResult };
}

// -- Fish.audio TTS -------------------------------------------

// Fish.audio: $15 per 1M UTF-8 bytes
const FISH_AUDIO_COST_PER_BYTE = 0.000015;
const FISH_AUDIO_DEFAULT_VOICE = 'b089032e45db460fb1934ece75a8c51d';

// OpenAI STT pricing (gpt-4o-mini-transcribe)
const STT_COST_PER_MINUTE = 0.003;

// -- Speech: ElevenLabs Turbo v2.5 through fal ----------------
//
// Speech moved from Fish.audio to fal on 2026-10-02: the Fish account is prepaid with no way to
// top it up automatically, it ran dry in August and every voice request has failed since. fal
// is already what draws the pictures — one key, one bill, pay as you go.
//
// Voices are still stored as Fish.audio ids — on companions, on templates, in the voice picker
// and in the preview file names — so nothing in the database or the app changes. Each id maps to
// the ElevenLabs voice the same label had before the move to Fish (migrations v11 → v55 → v56).
const TTS_PROVIDER = (process.env.TTS_PROVIDER || 'fal').trim().toLowerCase(); // 'fish' switches back
const FAL_TTS_MODEL = 'fal-ai/elevenlabs/tts/turbo-v2.5';
const FAL_TTS_COST_PER_CHAR = 0.00005; // $0.05 per 1,000 characters
const ELEVEN_DEFAULT_VOICE = 'KF337ZXYjoHdNuYUrufC'; // Ember
const ELEVEN_VOICE_BY_FISH_ID = {
  b089032e45db460fb1934ece75a8c51d: 'KF337ZXYjoHdNuYUrufC', // Ember
  '933563129e564b19a115bedd57b7406a': 'rBUHN6YO9PJUwGXk13Jt', // Aurora
  c2623f0c075b4492ac367989aee1576f: 'XrExE9yKIg1WjnnlVkGX', // Flame (had no ElevenLabs original; the confident one)
  '8126dcf7ccd949a2b4d83c328efb91a5': 'iCrDUkL56s3C8sCRl7wb', // Velour
  b545c585f631496c914815291da4e893: '21m00Tcm4TlvDq8ikWAM', // Spark — replaces a voice heard as under 18 (#1672), never bring the old one back
  e3cd384158934cc9a01029cd7d278634: 'Xb7hH8MSUJpSbSDYk0k2', // Crystal
  b347db033a6549378b48d00acb0d06cd: 'pFZP5JQG7iQjIQuC4Bku', // Silk
  b1e436a2375f4cdfbefc432381e385f4: 'hpp4J3VqNfWAUOO0d1Us', // Pearl
  '59e9dc1cb20c452584788a2690c80970': 'XB0fDUnXU5powFXDhCwa', // Fizz — replaces a voice heard as under 18 (#1672), never bring the old one back
  '13ea42e651954876a59109ba40c8cdb2': 'AyCt0WmAXUcPJR11zeeP', // Breeze
  '42e70f5bc7b34a9e84abbbd6ec5572d0': 'i4CzbCVWoqvD0P1QJCUL', // Dazzle
  '8ef4a238714b45718ce04243307c57a7': 'pMsXgVXv3BLzUgSXRplE', // Honey — replaces a voice heard as under 18 (#1672), never bring the old one back
  '37ab9e84be5b42a18681adb35ab988d1': '6tHWtWy43FFxMeA73K4c', // Moon
  d60c136243984ec78a3be125b2f38faf: 'wNvqdMNs9MLd1PG6uWuY', // Mist
  df5c6c19dca944918dcbd6f1368fd02f: 'rBUHN6YO9PJUwGXk13Jt', // Fairy — the old one sounded like a child (#1672), never bring it back
  '584afa907518428fac9b04c92ec8a563': 'ytfkKJNB1AXxIr8dKm5H', // Willow
  '08b50a4cac844cea91a4b396bd1d10c3': 'Xb7hH8MSUJpSbSDYk0k2', // Blossom — replaces a voice heard as under 18 (#1672), never bring the old one back
  '22550e2d849b44e18c7df57f61e666f9': 'nPpkc230TdYdntJKFNby', // Echo
};

function elevenVoiceFor(voiceId) {
  const id = String(voiceId || '');
  if (ELEVEN_VOICE_BY_FISH_ID[id]) return ELEVEN_VOICE_BY_FISH_ID[id];
  // A few old companions still carry an ElevenLabs id from before the Fish migration; it is
  // already what fal wants. Anything else gets the default voice.
  return /^[A-Za-z0-9]{20}$/.test(id) ? id : ELEVEN_DEFAULT_VOICE;
}

// Words fal's checker refuses to voice (422 content_policy, 3.4% of voice requests in the #809 audit).
const EXPLICIT_SPEECH_WORDS = /\b(?:fuck\w*|cock\w*|dick\w*|pussy|pussies|cunt\w*|clit\w*|cum\w*|orgasm\w*|nipples?|tits?|boobs?|breasts?|naked|nude|horny|wet|moan\w*|thrust\w*|suck\w*|lick\w*|sex\w*|ass|asses|grind\w*|stroke\w*|ride|riding|spread\w*|panties|thong|lingerie|underwear|throb\w*|hard(?:er)?|deep(?:er)?|inside)\b/i;

/**
 * A voice line the checker will accept: no *actions* or [tags], and without the sentences that
 * carry explicit words. Null when nothing speakable is left.
 */
function softenSpeechText(text) {
  const plain = String(text || '')
    .replace(/\*[^*]*\*/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const sentences = plain.match(/[^.!?…]+[.!?…]*/g) || [];
  const kept = sentences.filter(x => !EXPLICIT_SPEECH_WORDS.test(x)).join(' ').replace(/\s+/g, ' ').trim();
  return /[a-z]/i.test(kept) ? kept : null;
}

async function generateSpeechFal(text, voiceId, { softened = false } = {}) {
  if (!FAL_KEY) throw new Error('FAL_KEY not configured');
  // Fish reads [laughing]-style tags as sounds; this model would say the word aloud.
  const spoken = text.replace(/\[[a-z ]+\]\s*/gi, '').replace(/\s+/g, ' ').trim();
  if (!spoken) throw new Error('Empty text for TTS');
  try {
    return await speakOnFal(spoken, voiceId);
  } catch (err) {
    // A refused line still gets a voice: once more without the explicit sentences.
    if (softened || !isContentPolicyError(err.message)) throw err;
    const softer = softenSpeechText(text);
    if (!softer || softer === spoken) throw err;
    console.warn(`[tts] voice refused by the checker — retrying with ${softer.length}/${spoken.length} chars`);
    return generateSpeechFal(softer, voiceId, { softened: true });
  }
}

/** The voices differ by 20 dB as they come (#1672): every line goes out equally loud. */
async function evenLoudness(mp3) {
  // Measured, then turned up or down as a whole. (ffmpeg's loudnorm nearly silenced lines this short.)
  const run = (args) => new Promise((resolve) => {
    const ffmpeg = require('child_process').spawn('ffmpeg', ['-nostdin', '-threads', '1', '-i', 'pipe:0', ...args], { timeout: 30000 });
    const out = []; let log = '';
    ffmpeg.on('error', () => resolve(null));
    ffmpeg.stdin.on('error', () => {});
    ffmpeg.stdout.on('data', (d) => out.push(d));
    ffmpeg.stderr.on('data', (d) => { log += d; });
    ffmpeg.on('close', (code) => resolve(code === 0 ? { out: Buffer.concat(out), log } : null));
    ffmpeg.stdin.end(mp3);
  });
  const mean = Number((await run(['-af', 'volumedetect', '-f', 'null', '-']))?.log.match(/mean_volume: (-?[\d.]+) dB/)?.[1]);
  if (!Number.isFinite(mean)) return mp3;
  const gain = Math.min(30, -18 - mean);
  const evened = await run(['-v', 'error', '-af', `volume=${gain.toFixed(1)}dB,alimiter=limit=0.89:level=false`, '-b:a', '128k', '-f', 'mp3', 'pipe:1']);
  return evened?.out.length ? evened.out : mp3;
}

async function speakOnFal(spoken, voiceId) {
  await assertMaySpend({ kind: 'voice' });
  const response = await fetch(`${FAL_BASE}/${FAL_TTS_MODEL}`, {
    method: 'POST',
    headers: { 'Authorization': `Key ${FAL_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: spoken, voice: elevenVoiceFor(voiceId), stability: 0.5, similarity_boost: 0.75 }),
    signal: AbortSignal.timeout(60000),
  });
  if (!response.ok) {
    const errText = await response.text();
    checkAndAlertBalance('fal.ai', response.status, errText);
    throw new Error(`fal TTS ${response.status}: ${errText.slice(0, 300)}`);
  }
  const url = (await response.json())?.audio?.url;
  if (!url) throw new Error('fal TTS: no audio in the response');
  await recordSpend({ model: 'elevenlabs_turbo_v2.5', kind: 'voice', cost: spoken.length * FAL_TTS_COST_PER_CHAR });
  const audio = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!audio.ok) throw new Error(`fal TTS: audio download ${audio.status}`);
  const buffer = await evenLoudness(Buffer.from(await audio.arrayBuffer()));
  return { buffer, costUsd: spoken.length * FAL_TTS_COST_PER_CHAR, credits: spoken.length, provider: 'fal', model: 'elevenlabs_turbo_v2.5' };
}

/**
 * Generate speech audio from text.
 * @param {string} text - Text to convert to speech
 * @param {string} voiceId - voice id as stored on the companion (a Fish.audio id)
 * @returns {{ buffer: Buffer, costUsd: number, credits: number, provider: string, model: string }}
 */
async function generateSpeech(text, voiceId = FISH_AUDIO_DEFAULT_VOICE) {
  if (TTS_PROVIDER !== 'fish') return generateSpeechFal(text, voiceId);
  if (!FISH_AUDIO_API_KEY) throw new Error('FISH_AUDIO_API_KEY not configured');
  if (!text || !text.trim()) throw new Error('Empty text for TTS');

  const body = JSON.stringify({
    text,
    reference_id: voiceId,
    model: 's2-pro',
    format: 'mp3',
    latency: 'normal',
  });

  const { responseChunks, statusCode } = await new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'api.fish.audio',
      path: '/v1/tts',
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${FISH_AUDIO_API_KEY}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ responseChunks: chunks, statusCode: res.statusCode }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(30000, () => { req.destroy(new Error('TTS request timeout')); });
    req.write(body);
    req.end();
  });

  if (statusCode !== 200) {
    const errText = Buffer.concat(responseChunks).toString();
    checkAndAlertBalance('fish.audio', statusCode, errText);
    throw new Error(`fish.audio TTS ${statusCode}: ${errText}`);
  }

  const buffer = Buffer.concat(responseChunks);
  const bytes = Buffer.byteLength(text, 'utf8');
  const costUsd = bytes * FISH_AUDIO_COST_PER_BYTE;

  return { buffer, costUsd, credits: bytes, provider: 'fish_audio', model: 'fish_s2_pro' };
}

/**
 * Query Fish.audio wallet balance (prepaid API credits).
 * @returns {{ credit: number }} or null on error
 */
async function getFishAudioBalance() {
  if (!FISH_AUDIO_API_KEY) return null;
  try {
    const { responseChunks, statusCode } = await new Promise((resolve, reject) => {
      const req = https.request({
        hostname: 'api.fish.audio',
        path: '/wallet/self/api-credit',
        method: 'GET',
        headers: { 'Authorization': `Bearer ${FISH_AUDIO_API_KEY}` },
      }, (res) => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve({ responseChunks: chunks, statusCode: res.statusCode }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.setTimeout(10000, () => { req.destroy(new Error('timeout')); });
      req.end();
    });
    if (statusCode !== 200) return null;
    return JSON.parse(Buffer.concat(responseChunks).toString());
  } catch { return null; }
}

/**
 * Convert any audio format to WAV via ffmpeg.
 * Requires ffmpeg (the image of the shared box has it).
 * @param {Buffer} audioBuffer - Raw audio bytes
 * @param {string} inputExt - File extension hint for ffmpeg (e.g. 'webm', 'aac', 'mp4')
 */
function convertToWav(audioBuffer, inputExt = 'webm') {
  const { execFile } = require('child_process');
  const { writeFileSync, readFileSync, unlinkSync } = require('fs');
  const { join } = require('path');
  const { tmpdir } = require('os');

  const ts = Date.now();
  const tmpIn = join(tmpdir(), `stt-in-${ts}.${inputExt}`);
  const tmpOut = join(tmpdir(), `stt-out-${ts}.wav`);
  writeFileSync(tmpIn, audioBuffer);

  return new Promise((resolve, reject) => {
    execFile('ffmpeg', ['-y', '-i', tmpIn, '-ar', '16000', '-ac', '1', '-f', 'wav', tmpOut], (err) => {
      try { unlinkSync(tmpIn); } catch {}
      if (err) {
        try { unlinkSync(tmpOut); } catch {};
        console.error(`[stt] ffmpeg failed for .${inputExt} (${audioBuffer.length} bytes):`, err.message);
        return reject(new Error(`Audio conversion failed (${inputExt}, ${audioBuffer.length} bytes)`));
      }
      const wav = readFileSync(tmpOut);
      try { unlinkSync(tmpOut); } catch {}
      resolve(wav);
    });
  });
}

/**
 * Transcribe audio via OpenAI Speech-to-Text (gpt-4o-mini-transcribe).
 * @param {Buffer} audioBuffer - Audio file buffer
 * @param {string} fileName - Original filename
 * @returns {{ text: string, durationSec: number, costUsd: number }}
 */
async function transcribeSpeech(audioBuffer, fileName = 'audio.webm') {
  if (!OPENAI_API_KEY) throw new Error('OPENAI_API_KEY not configured');

  // Normalize all audio to WAV via ffmpeg — handles codec quirks across browsers/platforms
  const inputExt = (fileName.match(/\.(\w+)$/)?.[1] || 'webm').toLowerCase();
  let finalBuffer, finalName;
  try {
    finalBuffer = await convertToWav(audioBuffer, inputExt);
    finalName = 'voice.wav';
  } catch (convErr) {
    console.error('[stt] ffmpeg conversion failed, sending raw:', convErr.message);
    finalBuffer = audioBuffer;
    finalName = fileName;
  }

  const boundary = '----OAIBoundary' + Date.now();

  // Build multipart/form-data body
  const head = Buffer.from(
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="model"\r\n\r\n` +
    `gpt-4o-mini-transcribe\r\n` +
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="file"; filename="${finalName}"\r\n` +
    `Content-Type: application/octet-stream\r\n\r\n`
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const body = Buffer.concat([head, finalBuffer, tail]);

  const { responseChunks, statusCode } = await new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'api.openai.com',
      path: '/v1/audio/transcriptions',
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${OPENAI_API_KEY}`,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': body.length,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ responseChunks: chunks, statusCode: res.statusCode }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(30000, () => { req.destroy(new Error('STT request timeout')); });
    req.write(body);
    req.end();
  });

  const respText = Buffer.concat(responseChunks).toString();
  if (statusCode !== 200) {
    checkAndAlertBalance('OpenAI', statusCode, respText);
    console.error('[stt] OpenAI error:', statusCode, respText);
    throw new Error(`OpenAI STT ${statusCode}: ${respText}`);
  }

  const result = JSON.parse(respText);
  // Estimate duration from buffer size (~16 KB/s for webm/opus)
  const durationSec = audioBuffer.length / 16000;
  const costUsd = (durationSec / 60) * STT_COST_PER_MINUTE;
  return { text: result.text || '', durationSec, costUsd };
}

module.exports = {
  SERVICE_MODEL,
  HER_MODEL,
  PROVEN_CHAT_MODEL,
  evenLoudness,
  streamChat,
  chatCompletion,
  plainChatCompletion,
  generateImage,
  generateCharacterImage,
  generateVideo,
  generateSpeech,
  transcribeSpeech,
  softenImagePrompt,
  imagePromptLadder,
  softenSpeechText,
  getFishAudioBalance,
  getAISettings,
  buildSystemPrompt,
  buildCompanionBackstopLine,
};
