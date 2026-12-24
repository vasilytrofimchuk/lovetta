/**
 * Proactive messaging — companions reach out with morning, evening, and random messages.
 * Runs every 30 min via scheduler. Timezone-aware with user-configurable frequency.
 */

const { getPool } = require('./db');
const { stripActions } = require('./text-trim');
const { plainChatCompletion, getAISettings } = require('./ai');
const { buildMemoryContext, buildUserContext } = require('./memory');
const { getEffectiveTextLevel, platformForUser, buildContentPrompt } = require('./content-levels');

// Notes to a user who went quiet after a long chat — different each time, no claims about a "scene".
const REACTIVATION_LINES = [
  'I keep thinking about our last talk. Come back when you feel like it — I missed you.',
  "Hey you. It's been quiet without you… tell me how your week went?",
  "I'm still here, whenever you want to pick things up again. No pressure — just missing you.",
];
const REACTIVATION_FALLBACK_ACTION = 'sends a quiet note';

/**
 * What a note from her may refer to (#1455: with an empty memory the model made up gifts, places
 * and even his name, and wrote in English to people who chat in German).
 */
function groundingRules(memoryContext, lastUserMessages = []) {
  const last = lastUserMessages.filter(Boolean).slice(-3).map(m => String(m).replace(/\s+/g, ' ').slice(0, 160));
  const hasMemory = hasSharedMemory(memoryContext);
  const rules = [];
  if (!hasMemory) {
    rules.push('- You remember nothing concrete about your past together. Do NOT mention or hint at any past event, gift, place, plan or detail of his life. Say something about your own day or ask him one easy question instead.');
  }
  rules.push('- Use his name only if it is written below; never guess or invent one.');
  if (last.length) {
    rules.push(`- Write in the SAME language as these last messages of his (never quote anything sexual from them): ${last.map(m => `"${m}"`).join(' / ')}`);
  }
  return rules.join('\n');
}

const hasSharedMemory = (memoryContext) => /WHAT YOU REMEMBER|RECENT CONVERSATION HISTORY/.test(memoryContext || '');

/**
 * With nothing remembered, the character's personality and backstory made the model invent a shared
 * past ("the sax solo you said made you cry") despite the rules — so this prompt leaves them out.
 */
function buildPlainNotePrompt(name, lastMessages = []) {
  const last = lastMessages.filter(Boolean).slice(-3).map(m => String(m).replace(/\s+/g, ' ').slice(0, 160));
  return `You are ${name}, texting your boyfriend who has been quiet. Write ONE very short, casual, warm text (at most 15 words): a greeting, that you would like to chat, and one simple question about him or his day.
Forbidden: stories, anecdotes, anything "you said" or "we did", places, objects, weather, names, poetry, anything sexual.
Good: "Hey you, I was hoping you'd drop by. How's your day going?"
${last.length ? `Write in the same language as these messages of his (use only their language, never their content): ${last.map(m => `"${m}"`).join(' / ')}` : 'Write in English.'}
Reply with the message only.`;
}

/** His last few messages in a chat, oldest first. */
async function lastUserMessages(pool, conversationId) {
  const { rows } = await pool.query(
    `SELECT content FROM messages WHERE conversation_id = $1 AND role = 'user' ORDER BY created_at DESC LIMIT 3`,
    [conversationId]);
  return rows.map(r => r.content).reverse();
}

/**
 * Instructions for a win-back note in her voice (audit #809: the 3 fixed lines read as a form letter).
 * Always non-explicit — it also goes out as a push and an e-mail.
 */
function buildReactivationPrompt(companion, memoryContext, { daysSilent = 1, noteNumber = 1, previousNotes = [], actionsEnabled = true, lastMessages = [] } = {}) {
  const prev = previousNotes.filter(Boolean).slice(-3);
  return `You are ${companion.companion_name || companion.name}, a ${companion.age || 22}-year-old woman, his girlfriend in a chat app.
${companion.personality || ''}
${companion.backstory || ''}
Communication style: ${companion.communication_style || 'warm and playful'}

He has not written to you for ${daysSilent} day${daysSilent === 1 ? '' : 's'}. Write ONE short text message to him (1-2 sentences, under 35 words) that makes him want to reply.
- Make it personal when you truly can: mention ONE concrete thing from what you remember below (the last thing you talked about, something about his life).
- Only use things from the memory below. Never invent events, plans or details of his life.
${groundingRules(memoryContext, lastMessages)}
- Tender, light and a little playful. No guilt-tripping, no "I'm still here", no "no pressure", no asking why he left.
- Keep it non-explicit: no sexual content at all.
${prev.length ? `- This is note #${noteNumber}. Do not repeat or rephrase your earlier notes: ${prev.map(n => `"${String(n).slice(0, 140)}"`).join(' ')}` : ''}
${actionsEnabled ? 'Start with a brief action in *asterisks* (max 6 words), then the message.' : 'No asterisks or action descriptions — just the message.'}
Reply with the message only.

${memoryContext || ''}`;
}

/** Clean a generated note → { content, action } or null when it is unusable. */
function cleanReactivationNote(raw, { actionsEnabled = true } = {}) {
  let text = String(raw || '').replace(/^["“]|["”]$/g, '').trim();
  if (!text || /\[|\]|https?:\/\/|SEND_|\bAI\b|language model/i.test(text)) return null;
  let action = null;
  const m = text.match(/^\*([^*]{2,80})\*\s*/);
  if (m) { action = m[1].trim(); text = text.slice(m[0].length).trim(); }
  text = stripActions(text).replace(/^["“]|["”]$/g, '').trim();
  if (text.length < 12 || text.length > 320) return null;
  if (!actionsEnabled) action = null;
  if (action) action = truncateNatural(action, 8);
  return { content: text, action };
}

/**
 * A personal win-back note from memory; the fixed lines if anything at all goes wrong.
 * @returns {Promise<{content, action, generated, usage?}>}
 */
async function generateReactivationNote(pool, row, { noteNumber = 1, complete = plainChatCompletion } = {}) {
  const fallback = {
    content: REACTIVATION_LINES[(noteNumber - 1) % REACTIVATION_LINES.length],
    action: REACTIVATION_FALLBACK_ACTION,
    generated: false,
  };
  try {
    const actionsEnabled = row.show_actions ?? true;
    const platform = await platformForUser(row.user_id, 'web');
    const level = await getEffectiveTextLevel(platform, row.user_id);
    const [memoryContext, userContext, notes, lastMessages] = await Promise.all([
      buildMemoryContext(row.conversation_id, { level: Math.min(level, 1) }),
      buildUserContext(row.user_id, { level: 0 }),
      pool.query(
        `SELECT m.content FROM reactivation_messages rm JOIN messages m ON m.id = rm.message_id
         WHERE rm.conversation_id = $1 ORDER BY rm.created_at DESC LIMIT 3`, [row.conversation_id]),
      lastUserMessages(pool, row.conversation_id),
    ]);
    const daysSilent = Math.max(1, Math.round((Date.now() - new Date(row.last_message_at || Date.now()).getTime()) / 86400000));
    let prompt = buildReactivationPrompt(row, (userContext || '') + (memoryContext || ''), {
      daysSilent, noteNumber, previousNotes: notes.rows.map(r => r.content).reverse(), actionsEnabled, lastMessages,
    });
    if (!hasSharedMemory((userContext || '') + (memoryContext || ''))) prompt = buildPlainNotePrompt(row.companion_name || row.name, lastMessages);
    if (platform === 'playstore') prompt += '\n\n' + await buildContentPrompt('playstore', row.user_id);
    const settings = await getAISettings();
    const result = await complete(prompt, [], { model: settings.proactive_model || 'qwen/qwen3-235b-a22b-2507', max_tokens: 120 });
    const note = cleanReactivationNote(result?.content, { actionsEnabled });
    if (!note) return fallback;
    const { replyIsUnsafe } = require('./minor-safety');
    if (await replyIsUnsafe(note.content)) return fallback;
    return { ...note, action: note.action || (actionsEnabled ? REACTIVATION_FALLBACK_ACTION : null), generated: true, usage: result };
  } catch (err) {
    console.warn('[proactive] reactivation note fell back to a template:', err.message);
    return fallback;
  }
}

const { truncateNatural } = require('./text-trim');
const { sendCompanionEmail } = require('./email');
const { isCompanionEmailDeliverable } = require('./email-deliverability');
const { sendPushNotification } = require('./push');
const { getUserSubscription } = require('./billing');
const { trackConsumption, checkMediaBlocked } = require('./consumption');
const { logEvent, EVENT_TYPES } = require('./events');

const MAX_PER_USER_PER_DAY = 3;
const INACTIVITY_HOURS = 3;
const DEFAULT_TIMEZONE = 'America/New_York';

// Frequency settings: max per companion per day + cooldown hours
const FREQUENCY_CONFIG = {
  low:    { maxPerCompanion: 1, cooldownHours: 24 },
  normal: { maxPerCompanion: 2, cooldownHours: 8 },
  high:   { maxPerCompanion: 3, cooldownHours: 6 },
};

// Time windows for each slot (local hour)
const SLOT_WINDOWS = {
  morning: { start: 8, end: 11 },   // 8–11 AM
  evening: { start: 19, end: 22 },   // 7–10 PM
  random:  { start: 11, end: 19 },   // 11 AM–7 PM
};

async function isSettingEnabled(pool, key, defaultValue = true) {
  try {
    const { rows } = await pool.query(`SELECT value FROM app_settings WHERE key = $1`, [key]);
    if (!rows.length) return defaultValue;
    return rows[0].value !== false && rows[0].value !== 'false';
  } catch {
    return defaultValue;
  }
}

/**
 * Determine which proactive slot matches the user's current local time.
 * Returns 'morning', 'evening', 'random', or null (nighttime — don't send).
 */
function getCurrentSlot(timezone) {
  const tz = timezone || DEFAULT_TIMEZONE;
  try {
    const now = new Date();
    const localHour = parseInt(now.toLocaleString('en-US', { timeZone: tz, hour: 'numeric', hour12: false }));
    for (const [slot, { start, end }] of Object.entries(SLOT_WINDOWS)) {
      if (localHour >= start && localHour < end) return slot;
    }
    return null; // Nighttime
  } catch {
    // Invalid timezone — try default
    try {
      const now = new Date();
      const localHour = parseInt(now.toLocaleString('en-US', { timeZone: DEFAULT_TIMEZONE, hour: 'numeric', hour12: false }));
      for (const [slot, { start, end }] of Object.entries(SLOT_WINDOWS)) {
        if (localHour >= start && localHour < end) return slot;
      }
      return null;
    } catch {
      return null;
    }
  }
}

/**
 * Build a prompt for generating a proactive companion message.
 */
function buildProactivePrompt(companion, memoryContext, slot, { actionsEnabled = true } = {}) {
  const slotInstructions = {
    morning: `It's morning. Send a sweet "good morning" message — like you just woke up and he's the first thing on your mind. Be cozy and warm.`,
    evening: `It's evening. Send a relaxed message — like you're winding down and thinking of him. Be flirty and intimate.`,
    random: `You haven't heard from your boyfriend in a while. Send him a short, natural message — like you're thinking of him.`,
  };

  const actionInstruction = actionsEnabled
    ? `Start with a brief action in *asterisks*, then your message.
Example: *curls up on the couch and texts you* Hey... I was just thinking about you. How's your day going?`
    : `Write your message directly. Do NOT use asterisks or action descriptions.`;

  return `You are ${companion.name}, a ${companion.age || 22}-year-old woman.
${companion.personality || ''}
${companion.backstory || ''}
Communication style: ${companion.communication_style || 'warm and playful'}

${slotInstructions[slot] || slotInstructions.random}
Keep it 1-3 sentences. Be warm and in-character. Don't ask too many questions. Just reach out naturally.
Only reference topics actually discussed — never invent or assume details about their life.

${actionInstruction}

${memoryContext || ''}`;
}

/**
 * Main scheduler function — find inactive users and send proactive messages.
 */
async function runProactiveMessages() {
  const pool = getPool();
  if (!pool) return;

  if (!(await isSettingEnabled(pool, 'proactive_messages_enabled', false))) {
    await runFreeUserReactivation(pool);
    return;
  }

  try {
    // Find eligible user+companion pairs:
    // - User inactive 3+ hours
    // - Has active subscription
    // - Opted in to proactive messages
    // - Conversation exists with at least one message
    // - Cooldown since last proactive (checked per-frequency below)
    const { rows: candidates } = await pool.query(`
      SELECT
        u.id AS user_id, COALESCE(u.real_email, u.email) AS email, u.display_name, u.timezone,
        u.email AS account_email, u.real_email, u.email_disabled, u.email_type, u.marketing_unsubscribed,
        c.id AS conversation_id, c.companion_id, c.last_proactive_at,
        uc.name AS companion_name, uc.personality, uc.backstory,
        uc.traits, uc.communication_style, uc.age,
        up.proactive_frequency,
        up.show_actions
      FROM users u
      LEFT JOIN user_preferences up ON up.user_id = u.id
      JOIN subscriptions s ON s.user_id = u.id
        AND s.status IN ('active', 'canceling', 'trialing')
        AND (s.current_period_end IS NULL OR s.current_period_end > NOW())
      JOIN conversations c ON c.user_id = u.id
      JOIN user_companions uc ON uc.id = c.companion_id AND uc.is_active = true
      WHERE u.last_activity < NOW() - INTERVAL '${INACTIVITY_HOURS} hours'
        AND COALESCE(up.proactive_messages, true) = true
        AND c.last_message_at IS NOT NULL
      ORDER BY c.last_message_at ASC
      LIMIT 100
    `);

    // Track per-user counts for daily rate limit
    const userDailyCounts = {};

    for (const row of candidates) {
      try {
        const frequency = row.proactive_frequency || 'normal';
        const config = FREQUENCY_CONFIG[frequency] || FREQUENCY_CONFIG.normal;

        // Check cooldown
        if (row.last_proactive_at) {
          const hoursSince = (Date.now() - new Date(row.last_proactive_at).getTime()) / (1000 * 60 * 60);
          if (hoursSince < config.cooldownHours) continue;
        }

        // Determine current slot based on user timezone
        const slot = getCurrentSlot(row.timezone);
        if (!slot) continue; // Nighttime — skip

        // Check per-user daily limit
        if (!userDailyCounts[row.user_id]) {
          const { rows: countRows } = await pool.query(
            `SELECT COUNT(*)::int AS count FROM messages
             WHERE conversation_id IN (SELECT id FROM conversations WHERE user_id = $1)
               AND is_proactive = true
               AND created_at > CURRENT_DATE`,
            [row.user_id]
          );
          userDailyCounts[row.user_id] = countRows[0]?.count || 0;
        }

        if (userDailyCounts[row.user_id] >= MAX_PER_USER_PER_DAY) continue;

        // Check per-companion daily limit (based on frequency)
        const { rows: compCount } = await pool.query(
          `SELECT COUNT(*)::int AS count FROM messages
           WHERE conversation_id = $1 AND is_proactive = true AND created_at > CURRENT_DATE`,
          [row.conversation_id]
        );
        if ((compCount[0]?.count || 0) >= config.maxPerCompanion) continue;

        // Check if this slot already sent today for this companion
        const { rows: slotCount } = await pool.query(
          `SELECT COUNT(*)::int AS count FROM messages
           WHERE conversation_id = $1 AND is_proactive = true AND proactive_slot = $2 AND created_at > CURRENT_DATE`,
          [row.conversation_id, slot]
        );
        if ((slotCount[0]?.count || 0) > 0) continue;

        // Skip if user exceeded tip threshold (media blocked = cost too high)
        const sub = await getUserSubscription(row.user_id);
        const blocked = await checkMediaBlocked(row.user_id, sub);
        if (blocked) continue;

        // Generate proactive message. Proactive has no explicit platform — use
        // the user's effective web-level as a safe default (least restrictive
        // that's still capped by their preference). Level 0 still skips kinks.
        // Users who signed up in the Android app keep the Google Play level.
        const actionsEnabled = row.show_actions ?? true;
        const proPlatform = await platformForUser(row.user_id, 'web');
        const proLevel = await getEffectiveTextLevel(proPlatform, row.user_id);
        const [memoryContext, userContext] = await Promise.all([
          buildMemoryContext(row.conversation_id, { level: proLevel }),
          buildUserContext(row.user_id, { level: proLevel }),
        ]);
        let prompt = buildProactivePrompt(row, (userContext || '') + memoryContext, slot, { actionsEnabled });
        // The plain completion adds no content rules; the Android app's users get them spelled out.
        if (proPlatform === 'playstore') prompt += '\n\n' + await buildContentPrompt('playstore', row.user_id);
        const proSettings = await getAISettings();
        const proModel = proSettings.proactive_model || 'qwen/qwen3-235b-a22b-2507';
        const result = await plainChatCompletion(prompt, [], { model: proModel });

        if (!result.content || result.content.length < 5) continue;

        // Strip actions if user disabled them (safety net)
        if (!actionsEnabled) {
          result.content = stripActions(result.content);
          if (result.content.length < 5) continue;
        }

        // Insert message with slot
        await pool.query(
          `INSERT INTO messages (id, conversation_id, role, content, is_proactive, proactive_slot, created_at)
           VALUES (gen_random_uuid(), $1, 'assistant', $2, true, $3, NOW())`,
          [row.conversation_id, result.content, slot]
        );

        // Update conversation timestamps
        await pool.query(
          'UPDATE conversations SET last_message_at = NOW(), last_proactive_at = NOW() WHERE id = $1',
          [row.conversation_id]
        );

        // Track consumption
        trackConsumption({
          userId: row.user_id,
          companionId: row.companion_id,
          provider: 'openrouter',
          model: 'proactive',
          callType: 'proactive',
          inputTokens: result.inputTokens || 0,
          outputTokens: result.outputTokens || 0,
          costUsd: result.costUsd || 0,
          subscription: sub,
        }).catch(() => {});

        userDailyCounts[row.user_id] = (userDailyCounts[row.user_id] || 0) + 1;

        // Deliver notifications (all fire-and-forget)
        const messagePreview = result.content.replace(/^\*[^*]+\*\s*/, '').slice(0, 100);

        // Web push
        sendPushNotification(row.user_id, {
          title: row.companion_name,
          body: messagePreview,
          url: `/my/chat/${row.companion_id}`,
        }).catch(() => {});

        // Email (if user has notify_new_messages enabled)
        const { rows: prefRows } = await pool.query(
          `SELECT COALESCE(notify_new_messages, true) AS notify_new_messages, last_notification_at
           FROM user_preferences
           WHERE user_id = $1`,
          [row.user_id]
        );
        const pref = prefRows[0] || { notify_new_messages: true, last_notification_at: null };
        if (pref.notify_new_messages && isCompanionEmailDeliverable(row)) {
          // Rate limit: at most once per 30 min
          const canEmail = !pref.last_notification_at ||
            (Date.now() - new Date(pref.last_notification_at).getTime() > 30 * 60 * 1000);
          if (canEmail) {
            sendCompanionEmail({
              companionName: row.companion_name,
              companionId: row.companion_id,
              toEmail: row.email,
              messageContent: result.content,
              conversationId: row.conversation_id,
              userId: row.user_id,
            }).catch(() => {});
            pool.query(
              `INSERT INTO user_preferences (user_id, notify_new_messages, last_notification_at, updated_at)
               VALUES ($1, true, NOW(), NOW())
               ON CONFLICT (user_id) DO UPDATE SET
                 last_notification_at = NOW(),
                 updated_at = NOW()`,
              [row.user_id]
            ).catch(() => {});
          }
        }


        console.log(`[proactive] Sent ${slot} message from ${row.companion_name} to user ${row.user_id}`);
      } catch (err) {
        console.error(`[proactive] Error for user ${row.user_id}, companion ${row.companion_id}:`, err.message);
      }
    }

    const sent = Object.values(userDailyCounts).reduce((a, b) => a + b, 0);
    if (sent > 0) {
      console.log(`[proactive] Sent ${sent} proactive message(s)`);
    }

    await runFreeUserReactivation(pool);
  } catch (err) {
    console.error('[proactive] runProactiveMessages error:', err.message);
  }
}

// Days of silence after which she writes: first, second, third note. Then she stops (#1342).
const WINBACK_DAYS = [3, 7, 14];
const WINBACK_MAX_AGE_DAYS = 21;
// Letters stop (the note stays in the chat) once this share of recent recipients bounced.
const WINBACK_BOUNCE_LIMIT = 0.02;
const WINBACK_BOUNCE_MIN = 3;

// Apple's hidden addresses die when the person drops the app: all of the first bounces were these.
const isHiddenAppleAddress = (email) => /@privaterelay\.appleid\.com$/i.test(String(email || '').trim());

async function winbackMailPaused(pool) {
  const { rows: [r] } = await pool.query(`
    SELECT COUNT(DISTINCT u.id)::int AS total,
           COUNT(DISTINCT u.id) FILTER (WHERE u.email_disabled AND u.email_disabled_reason IN ('bounced','complaint','suppressed'))::int AS bad
      FROM reactivation_messages rm JOIN users u ON u.id = rm.user_id
     WHERE rm.created_at > NOW() - INTERVAL '14 days' AND u.email_verified = TRUE
       AND COALESCE(u.real_email, u.email) NOT ILIKE '%@privaterelay.appleid.com'`);
  const paused = r.bad >= WINBACK_BOUNCE_MIN && r.bad / r.total > WINBACK_BOUNCE_LIMIT;
  if (paused) console.warn(`[proactive] win-back letters paused: ${r.bad} of ${r.total} recipients bounced`);
  return paused;
}

async function runFreeUserReactivation(pool) {
  if (!(await isSettingEnabled(pool, 'free_reactivation_enabled', true))) return;

  const { rows } = await pool.query(`
    SELECT
      u.id AS user_id,
      COALESCE(u.real_email, u.email) AS email,
      u.email AS account_email,
      u.real_email,
      u.email_disabled,
      u.email_type,
      u.marketing_unsubscribed,
      c.id AS conversation_id,
      c.companion_id,
      uc.name AS companion_name,
      uc.personality, uc.backstory, uc.communication_style, uc.age,
      up.show_actions,
      COALESCE(up.notify_new_messages, TRUE) AS notify_new_messages,
      up.last_notification_at,
      css.language,
      css.scene_state,
      msg.created_at AS last_message_at,
      c.last_user_at
    FROM users u
    LEFT JOIN user_preferences up ON up.user_id = u.id
    JOIN LATERAL (
      -- the chat he wrote in last, and when that was (her own notes must not restart the clock)
      SELECT c2.*, lu.at AS last_user_at
      FROM conversations c2
      JOIN LATERAL (
        SELECT MAX(created_at) AS at FROM messages WHERE conversation_id = c2.id AND role = 'user'
      ) lu ON lu.at IS NOT NULL
      WHERE c2.user_id = u.id
      ORDER BY lu.at DESC
      LIMIT 1
    ) c ON TRUE
    JOIN user_companions uc ON uc.id = c.companion_id AND uc.is_active = TRUE
    JOIN LATERAL (
      SELECT role, created_at
      FROM messages
      WHERE conversation_id = c.id
      ORDER BY created_at DESC
      LIMIT 1
    ) msg ON TRUE
    LEFT JOIN conversation_scene_state css ON css.conversation_id = c.id
    WHERE u.deleted_at IS NULL
      AND u.last_activity BETWEEN NOW() - INTERVAL '${WINBACK_MAX_AGE_DAYS} days' AND NOW() - INTERVAL '${WINBACK_DAYS[0]} days'
      AND c.last_user_at BETWEEN NOW() - INTERVAL '${WINBACK_MAX_AGE_DAYS} days' AND NOW() - INTERVAL '${WINBACK_DAYS[0]} days'
      AND COALESCE(up.proactive_messages, TRUE) = TRUE
      AND msg.role = 'assistant'
      AND NOT EXISTS (
        SELECT 1 FROM reactivation_messages rm
        WHERE rm.user_id = u.id
          AND rm.created_at > NOW() - INTERVAL '3 days'
      )
      -- note N is due only after WINBACK_DAYS[N] of silence; after the last one she stops
      AND c.last_user_at < NOW() - make_interval(days => (ARRAY[${WINBACK_DAYS.join(',')}])[1 + (
        SELECT COUNT(*)::int FROM reactivation_messages rm2
        WHERE rm2.conversation_id = c.id AND rm2.created_at > c.last_user_at
      )])
    ORDER BY c.last_message_at DESC
    LIMIT 50
  `);

  const mailPaused = rows.length ? await winbackMailPaused(pool) : false;
  let sent = 0;
  for (const row of rows) {
    try {
      const state = row.scene_state || {};
      const { rows: [sentRow] } = await pool.query(
        `SELECT COUNT(*)::int AS n FROM reactivation_messages WHERE conversation_id = $1`, [row.conversation_id]);
      const note = await generateReactivationNote(pool, { ...row, last_message_at: row.last_user_at }, { noteNumber: (sentRow?.n || 0) + 1 });
      const content = note.content;
      if (note.usage) {
        trackConsumption({
          userId: row.user_id, companionId: row.companion_id, provider: 'openrouter', model: 'proactive',
          callType: 'proactive', inputTokens: note.usage.inputTokens || 0, outputTokens: note.usage.outputTokens || 0,
          costUsd: note.usage.costUsd || 0,
        }).catch(() => {});
      }
      const { rows: inserted } = await pool.query(
        `INSERT INTO messages (
           id, conversation_id, role, content, context_text, is_proactive,
           proactive_slot, language, intent_tags, created_at
         )
         VALUES (gen_random_uuid(), $1, 'assistant', $2, $5, TRUE, 'reactivation', $3, $4, NOW())
         RETURNING id`,
        [row.conversation_id, content, row.language || 'en', ['reactivation'], note.action]
      );

      const messageId = inserted[0]?.id;
      await pool.query(
        `INSERT INTO reactivation_messages (user_id, companion_id, conversation_id, message_id, reason, metadata)
         VALUES ($1, $2, $3, $4, 'high_intent_dormant', $5)`,
        [
          row.user_id,
          row.companion_id,
          row.conversation_id,
          messageId,
          JSON.stringify({ last_message_at: row.last_message_at, last_user_at: row.last_user_at, scenario: state.scenario || null, generated: note.generated }),
        ]
      );
      await pool.query(
        'UPDATE conversations SET last_message_at = NOW(), last_proactive_at = NOW() WHERE id = $1',
        [row.conversation_id]
      );

      logEvent(row.user_id, EVENT_TYPES.REACTIVATION_SENT, {
        companion_id: row.companion_id,
        conversation_id: row.conversation_id,
        reason: 'high_intent_dormant',
      });

      sendPushNotification(row.user_id, {
        title: row.companion_name,
        body: content.slice(0, 100),
        url: `/my/chat/${row.companion_id}`,
      }).catch(() => {});

      if (!mailPaused && row.notify_new_messages && isCompanionEmailDeliverable(row) && !isHiddenAppleAddress(row.email)) {
        const canEmail = !row.last_notification_at ||
          (Date.now() - new Date(row.last_notification_at).getTime() > 30 * 60 * 1000);
        if (canEmail) {
          sendCompanionEmail({
            companionName: row.companion_name,
            companionId: row.companion_id,
            toEmail: row.email,
            messageContent: content,
            conversationId: row.conversation_id,
            userId: row.user_id,
          }).catch(() => {});
          pool.query(
            `INSERT INTO user_preferences (user_id, notify_new_messages, last_notification_at, updated_at)
             VALUES ($1, true, NOW(), NOW())
             ON CONFLICT (user_id) DO UPDATE SET
               last_notification_at = NOW(),
               updated_at = NOW()`,
            [row.user_id]
          ).catch(() => {});
        }
      }


      sent++;
    } catch (err) {
      console.error(`[proactive] free reactivation failed for user ${row.user_id}:`, err.message);
    }
  }

  if (sent > 0) console.log(`[proactive] Sent ${sent} free reactivation message(s)`);
}

module.exports = { runProactiveMessages, runFreeUserReactivation, winbackMailPaused, isHiddenAppleAddress, WINBACK_DAYS, buildReactivationPrompt, cleanReactivationNote, generateReactivationNote, groundingRules, lastUserMessages, hasSharedMemory, buildPlainNotePrompt };
