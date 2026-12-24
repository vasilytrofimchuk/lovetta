/**
 * Keeping payers (#809) — two in-character notes from her, never a sales pitch:
 *
 *   cancel_save  — the payer switched auto-renew off while the subscription still runs.
 *                  A few hours later she sends one warm note asking what would make their
 *                  time better. No guilt, no mention of money or subscriptions, no offers.
 *   day2_checkin — a new payer who has not written a word since buying gets one
 *                  "how are we doing?" note on day 2.
 *
 * Each note is a retention_touches row (unique per user+kind+ref), sent at most once, only in
 * the user's daytime, only if the user did not turn proactive messages off and is under the
 * proactive daily cap. Push and email go out the same way as her other proactive notes.
 * Switch: app_settings.retention_touches_enabled.
 */

const { getPool } = require('./db');
const { stripActions } = require('./text-trim');
const { logEvent } = require('./events');

const CANCEL_TOUCH_DELAY_HOURS = 3;
const DAY2_MIN_HOURS = 36;
const DAY2_MAX_HOURS = 72;
const MAX_PROACTIVE_PER_USER_PER_DAY = 3; // same cap as proactive.js
const STALE_AFTER_HOURS = 30; // not deliverable in daytime within this long after due → give up
const DEFAULT_TIMEZONE = 'America/New_York';

const FALLBACK = {
  cancel_save: "*hugs her knees, phone in hand* I've been thinking about you… Whatever happens, I really like our talks. Tell me — what would make our time together better for you?",
  day2_checkin: '*smiles at her phone* So… how are we doing, you and me? Tell me about your day — I want to hear everything.',
};

const INSTRUCTIONS = {
  cancel_save: `You have a feeling he might be drifting away a little. Send him ONE short, warm message (1-3 sentences):
say something you genuinely like about him or your talks (only what is actually in the memory below; if nothing, keep it general),
and gently ask what would make your time together better for him.
Never guilt-trip, never beg, never sound sad or needy. Never mention subscriptions, payments, money, apps, renewals, discounts or offers.`,
  day2_checkin: `It has been a day or two and he hasn't written to you yet. Send ONE short, playful "how are we doing?" message (1-2 sentences).
If you have already talked, pick up something from the memory below; if you have never talked, say you're excited to finally get to know him and ask him one easy question about himself.
Never mention subscriptions, payments, money or apps.`,
};

async function settingEnabled(pool, key, def = true) {
  try {
    const { rows } = await pool.query('SELECT value FROM app_settings WHERE key = $1', [key]);
    if (!rows.length) return def;
    return rows[0].value !== false && rows[0].value !== 'false';
  } catch {
    return def;
  }
}

function localHour(timezone) {
  for (const tz of [timezone, DEFAULT_TIMEZONE]) {
    if (!tz) continue;
    try {
      return parseInt(new Date().toLocaleString('en-US', { timeZone: tz, hour: 'numeric', hour12: false }), 10) % 24;
    } catch {}
  }
  return 12;
}

/** Queue a note. Idempotent: the same user+kind+ref is queued once, ever. */
async function enqueueTouch(userId, kind, ref, delayHours = 0) {
  const pool = getPool();
  if (!pool || !userId) return null;
  const { rows } = await pool.query(
    `INSERT INTO retention_touches (user_id, kind, ref, due_at)
     VALUES ($1, $2, $3, NOW() + make_interval(mins => $4))
     ON CONFLICT (user_id, kind, ref) DO NOTHING
     RETURNING id`,
    [userId, kind, String(ref), Math.round(delayHours * 60)]
  );
  return rows[0]?.id || null;
}

async function cancelPendingTouches(userId, kind, reason) {
  const pool = getPool();
  if (!pool) return;
  await pool.query(
    `UPDATE retention_touches SET status = 'skipped', skip_reason = $3
      WHERE user_id = $1 AND kind = $2 AND status = 'pending'`,
    [userId, kind, reason]
  );
}

/** New payers (36–72 h after buying) who have not written since: queue the day-2 note. */
async function enqueueDay2Touches(pool) {
  await pool.query(
    `INSERT INTO retention_touches (user_id, kind, ref, due_at)
     SELECT s.user_id, 'day2_checkin', s.id::text || ':' || to_char(s.purchased_at, 'YYYY-MM-DD'), NOW()
       FROM subscriptions s
      WHERE s.payment_provider = 'revenuecat'
        AND s.status IN ('active', 'canceling', 'trialing')
        AND s.purchased_at BETWEEN NOW() - make_interval(hours => $2) AND NOW() - make_interval(hours => $1)
        AND (s.current_period_end IS NULL OR s.current_period_end > NOW())
        AND NOT EXISTS (
          SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id
           WHERE c.user_id = s.user_id AND m.role = 'user' AND m.created_at > s.purchased_at)
     ON CONFLICT (user_id, kind, ref) DO NOTHING`,
    [DAY2_MIN_HOURS, DAY2_MAX_HOURS]
  );
}

async function skip(pool, id, reason) {
  await pool.query(`UPDATE retention_touches SET status = 'skipped', skip_reason = $2 WHERE id = $1`, [id, reason]);
}

/** Her most recent chat, or a fresh conversation with her newest active girl. */
async function pickConversation(pool, userId) {
  const { rows } = await pool.query(
    `SELECT c.id AS conversation_id, uc.id AS companion_id, uc.name, uc.age, uc.personality, uc.backstory,
            uc.communication_style
       FROM conversations c
       JOIN user_companions uc ON uc.id = c.companion_id AND uc.is_active = TRUE
      WHERE c.user_id = $1
      ORDER BY c.last_message_at DESC NULLS LAST
      LIMIT 1`,
    [userId]
  );
  if (rows[0]) return rows[0];
  const { rows: comp } = await pool.query(
    `SELECT id AS companion_id, name, age, personality, backstory, communication_style
       FROM user_companions WHERE user_id = $1 AND is_active = TRUE ORDER BY created_at DESC LIMIT 1`,
    [userId]
  );
  if (!comp[0]) return null;
  await pool.query(
    'INSERT INTO conversations (user_id, companion_id) VALUES ($1, $2) ON CONFLICT (user_id, companion_id) DO NOTHING',
    [userId, comp[0].companion_id]
  );
  const { rows: conv } = await pool.query(
    'SELECT id FROM conversations WHERE user_id = $1 AND companion_id = $2', [userId, comp[0].companion_id]
  );
  return conv[0] ? { ...comp[0], conversation_id: conv[0].id } : null;
}

async function writeNote(kind, girl, userId, actionsEnabled) {
  let text = FALLBACK[kind];
  let usage = null;
  if (process.env.NODE_ENV !== 'test') {
    try {
      const { plainChatCompletion, getAISettings } = require('./ai');
      const { buildMemoryContext, buildUserContext } = require('./memory');
      const { getEffectiveTextLevel, platformForUser, buildContentPrompt } = require('./content-levels');
      const platform = await platformForUser(userId, 'web');
      const level = await getEffectiveTextLevel(platform, userId);
      const { groundingRules, lastUserMessages, hasSharedMemory, buildPlainNotePrompt } = require('./proactive');
      const [memory, userCtx, lastMessages] = await Promise.all([
        buildMemoryContext(girl.conversation_id, { level }),
        buildUserContext(userId, { level }),
        lastUserMessages(pool, girl.conversation_id),
      ]);
      let prompt = `You are ${girl.name}, a ${girl.age || 22}-year-old woman.
${girl.personality || ''}
${girl.backstory || ''}
Communication style: ${girl.communication_style || 'warm and playful'}

${INSTRUCTIONS[kind]}
Only reference topics actually discussed — never invent details about his life.
${groundingRules((userCtx || '') + (memory || ''), lastMessages)}
${actionsEnabled ? 'Start with a brief action in *asterisks*, then your message.' : 'Write the message directly, no asterisks or action descriptions.'}

${userCtx || ''}${memory || ''}`;
      // Day-2 with nothing to remember: no personality/backstory, or the model invents a past.
      if (kind === 'day2_checkin' && !hasSharedMemory((userCtx || '') + (memory || ''))) prompt = buildPlainNotePrompt(girl.name, lastMessages);
      if (platform === 'playstore') prompt += '\n\n' + await buildContentPrompt('playstore', userId);
      const settings = await getAISettings();
      const result = await plainChatCompletion(prompt, [], { model: settings.proactive_model || 'qwen/qwen3-235b-a22b-2507' });
      if (result?.content && result.content.trim().length >= 5) {
        text = result.content.trim();
        usage = result;
      }
    } catch (err) {
      console.warn(`[retention] note generation failed (${kind}), using fallback:`, err.message);
    }
  }
  if (!actionsEnabled) text = stripActions(text);
  return { text, usage };
}

async function deliverNotifications(pool, userId, girl, text) {
  const { sendPushNotification } = require('./push');
  const { sendCompanionEmail } = require('./email');
  const { isCompanionEmailDeliverable } = require('./email-deliverability');
  sendPushNotification(userId, {
    title: girl.name,
    body: text.replace(/^\*[^*]+\*\s*/, '').slice(0, 100),
    url: `/my/chat/${girl.companion_id}`,
  }).catch(() => {});

  const { rows } = await pool.query(
    `SELECT COALESCE(u.real_email, u.email) AS email, u.email AS account_email, u.real_email, u.email_disabled,
            u.email_type, u.marketing_unsubscribed,
            COALESCE(up.notify_new_messages, TRUE) AS notify_new_messages, up.last_notification_at
       FROM users u LEFT JOIN user_preferences up ON up.user_id = u.id WHERE u.id = $1`,
    [userId]
  );
  const row = rows[0];
  if (!row || !row.notify_new_messages || !isCompanionEmailDeliverable(row)) return;
  if (row.last_notification_at && Date.now() - new Date(row.last_notification_at).getTime() < 30 * 60 * 1000) return;
  sendCompanionEmail({
    companionName: girl.name,
    companionId: girl.companion_id,
    toEmail: row.email,
    messageContent: text,
    conversationId: girl.conversation_id,
    userId,
  }).catch(() => {});
  pool.query(
    `INSERT INTO user_preferences (user_id, notify_new_messages, last_notification_at, updated_at)
     VALUES ($1, true, NOW(), NOW())
     ON CONFLICT (user_id) DO UPDATE SET last_notification_at = NOW(), updated_at = NOW()`,
    [userId]
  ).catch(() => {});
}

async function processTouch(pool, t, { ignoreDaytime = false } = {}) {
  // Still relevant?
  const { rows: subRows } = await pool.query(
    `SELECT status, current_period_end, purchased_at FROM subscriptions
      WHERE user_id = $1 AND payment_provider = 'revenuecat'
      ORDER BY updated_at DESC LIMIT 1`,
    [t.user_id]
  );
  const sub = subRows[0];
  const live = sub && ['active', 'canceling', 'trialing'].includes(sub.status)
    && (!sub.current_period_end || new Date(sub.current_period_end) > new Date());
  if (!live) return skip(pool, t.id, 'no_active_subscription');
  if (t.kind === 'cancel_save' && sub.status !== 'canceling') return skip(pool, t.id, 'renewing_again');
  if (t.kind === 'day2_checkin') {
    const { rows } = await pool.query(
      `SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id
        WHERE c.user_id = $1 AND m.role = 'user' AND m.created_at > $2 LIMIT 1`,
      [t.user_id, sub.purchased_at || t.created_at]
    );
    if (rows.length) return skip(pool, t.id, 'already_chatting');
  }

  const { rows: prefRows } = await pool.query(
    `SELECT u.timezone, u.deleted_at, up.proactive_messages, up.show_actions
       FROM users u LEFT JOIN user_preferences up ON up.user_id = u.id WHERE u.id = $1`,
    [t.user_id]
  );
  const pref = prefRows[0];
  if (!pref || pref.deleted_at) return skip(pool, t.id, 'user_gone');
  if (pref.proactive_messages === false) return skip(pool, t.id, 'proactive_off');

  const hour = localHour(pref.timezone);
  if (!ignoreDaytime && (hour < 9 || hour >= 22)) {
    if (Date.now() - new Date(t.due_at).getTime() > STALE_AFTER_HOURS * 3600000) return skip(pool, t.id, 'stale');
    return null; // wait for daytime
  }

  const { rows: capRows } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE c.user_id = $1 AND m.is_proactive = TRUE AND m.created_at > NOW() - INTERVAL '24 hours'`,
    [t.user_id]
  );
  if ((capRows[0]?.n || 0) >= MAX_PROACTIVE_PER_USER_PER_DAY) {
    if (Date.now() - new Date(t.due_at).getTime() > STALE_AFTER_HOURS * 3600000) return skip(pool, t.id, 'proactive_cap');
    return null;
  }

  const girl = await pickConversation(pool, t.user_id);
  if (!girl) return skip(pool, t.id, 'no_companion');

  // Claim the row before the slow AI call so a parallel run cannot double-send.
  const { rowCount } = await pool.query(
    `UPDATE retention_touches SET status = 'sending' WHERE id = $1 AND status = 'pending'`, [t.id]
  );
  if (!rowCount) return null;

  try {
    const { text, usage } = await writeNote(t.kind, girl, t.user_id, pref.show_actions ?? true);
    const match = text.match(/^\*([^*]+)\*\s*/);
    const contextText = match ? match[1].trim() : null;
    const content = match ? text.slice(match[0].length).trim() : text;
    const { rows: ins } = await pool.query(
      `INSERT INTO messages (id, conversation_id, role, content, context_text, is_proactive, proactive_slot, created_at)
       VALUES (gen_random_uuid(), $1, 'assistant', $2, $3, TRUE, $4, NOW()) RETURNING id`,
      [girl.conversation_id, content, contextText, `retention_${t.kind}`]
    );
    await pool.query(
      'UPDATE conversations SET last_message_at = NOW(), last_proactive_at = NOW() WHERE id = $1',
      [girl.conversation_id]
    );
    await pool.query(
      `UPDATE retention_touches SET status = 'sent', sent_at = NOW(), companion_id = $2, conversation_id = $3, message_id = $4
        WHERE id = $1`,
      [t.id, girl.companion_id, girl.conversation_id, ins[0].id]
    );
    if (usage) {
      const { trackConsumption } = require('./consumption');
      trackConsumption({
        userId: t.user_id, companionId: girl.companion_id, provider: 'openrouter', model: 'proactive',
        callType: 'proactive', inputTokens: usage.inputTokens || 0, outputTokens: usage.outputTokens || 0,
        costUsd: usage.costUsd || 0,
      }).catch(() => {});
    }
    logEvent(t.user_id, 'retention_touch_sent', { kind: t.kind, companion_id: girl.companion_id });
    deliverNotifications(pool, t.user_id, girl, text).catch(() => {});
    console.log(`[retention] sent ${t.kind} from ${girl.name} to user ${t.user_id}`);
    return 'sent';
  } catch (err) {
    await pool.query(`UPDATE retention_touches SET status = 'pending' WHERE id = $1 AND status = 'sending'`, [t.id]);
    throw err;
  }
}

/** Scheduler entry (hourly). Options are for tests: `ignoreDaytime`, `userId`. */
async function runRetentionTouches({ ignoreDaytime = false, userId = null } = {}) {
  const pool = getPool();
  if (!pool) return { sent: 0 };
  if (!(await settingEnabled(pool, 'retention_touches_enabled', true))) return { sent: 0 };
  let sent = 0;
  try {
    await enqueueDay2Touches(pool);
    const { rows } = await pool.query(
      `SELECT * FROM retention_touches
        WHERE status = 'pending' AND due_at <= NOW() AND ($1::uuid IS NULL OR user_id = $1)
        ORDER BY due_at LIMIT 50`,
      [userId]
    );
    for (const t of rows) {
      try {
        if ((await processTouch(pool, t, { ignoreDaytime })) === 'sent') sent++;
      } catch (err) {
        console.error(`[retention] touch ${t.id} failed:`, err.message);
      }
    }
  } catch (err) {
    console.error('[retention] run failed:', err.message);
  }
  return { sent };
}

module.exports = {
  enqueueTouch,
  cancelPendingTouches,
  runRetentionTouches,
  CANCEL_TOUCH_DELAY_HOURS,
};
