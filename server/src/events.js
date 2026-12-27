/**
 * Funnel event log — writes discrete user events to the `user_events` table.
 *
 * Used to answer "where do users drop off" without re-deriving from messages
 * and api_consumption. Fire-and-forget: errors are logged but never thrown,
 * so instrumentation can never break a request path.
 */

const { getPool } = require('./db');

/** `at` — when it happened, for steps the app sends a moment later; now by default. */
async function logEvent(userId, eventType, metadata = {}, at = null) {
  if (!userId || !eventType) return;
  const pool = getPool();
  if (!pool) return;
  try {
    await pool.query(
      `INSERT INTO user_events (user_id, event_type, metadata, created_at) VALUES ($1, $2, $3, COALESCE($4, NOW()))`,
      [userId, eventType, JSON.stringify(metadata), at]
    );
  } catch (err) {
    console.warn('[events] logEvent failed:', err.message);
  }
}

/**
 * Returns true at most once per user — used so the first message ever
 * sent emits `first_message_sent` exactly once.
 */
async function hasEvent(userId, eventType) {
  const pool = getPool();
  if (!pool) return true;
  try {
    const { rows } = await pool.query(
      `SELECT 1 FROM user_events WHERE user_id = $1 AND event_type = $2 LIMIT 1`,
      [userId, eventType]
    );
    return rows.length > 0;
  } catch {
    return true;
  }
}

const EVENT_TYPES = {
  SIGNUP: 'signup',
  COMPANION_CREATED: 'companion_created',
  FIRST_MESSAGE_SENT: 'first_message_sent',
  PAYWALL_BLOCKED: 'paywall_blocked',
  TIP_REQUESTED: 'tip_requested',
  VALUE_PROMPT_SHOWN: 'value_prompt_shown',
  REACTIVATION_SENT: 'reactivation_sent',
  REACTIVATION_RETURNED: 'reactivation_returned',
  TABOO_POLICY_HIT: 'taboo_policy_hit',
  // Sentinels added 2026-05-30 to make "did the client return after signup"
  // observable independent of the 5s `last_activity` debounce. Combined,
  // these decisively isolate "client never came back" from "client came
  // back but bounced off Pricing."
  SIGNUP_RESPONSE_SENT: 'signup_response_sent',
  FIRST_AUTHENTICATED_REQUEST: 'first_authenticated_request',
  PAYWALL_CLOSED_WITHOUT_SUBSCRIBE: 'paywall_closed_without_subscribe',
  // Paywall + purchase funnel, client-side (#809)
  PAYWALL_SHOWN: 'paywall_shown',
  PAYWALL_CTA_TAP: 'paywall_cta_tap',
  PURCHASE_STARTED: 'purchase_started',
  PURCHASE_FAILED: 'purchase_failed',
  PURCHASE_CANCELLED: 'purchase_cancelled',
  PURCHASE_SUCCEEDED: 'purchase_succeeded',
  RESTORE_TAPPED: 'restore_tapped',
  PAYWALL_VOICE_PLAYED: 'paywall_voice_played',
  // The screen before the store's subscription page (#1478)
  CANCEL_SCREEN_SHOWN: 'cancel_screen_shown',
  CANCEL_REASON: 'cancel_reason',
  CANCEL_SCREEN_KEPT: 'cancel_screen_kept',
  CANCEL_SCREEN_CONTINUED: 'cancel_screen_continued',
  // Server-side, from the store webhook / retention scheduler
  SUBSCRIPTION_CANCELLED: 'subscription_cancelled',
  SUBSCRIPTION_UNCANCELLED: 'subscription_uncancelled',
  RETENTION_TOUCH_SENT: 'retention_touch_sent',
  // Every step of his way (#1863): what she sent and what went wrong, written by the server…
  MEDIA_READY: 'media_ready',
  MEDIA_FAILED: 'media_failed',
  REPLY_FAILED: 'reply_failed',
  RESTORE_RESULT: 'restore_result',
};

/** …and by the app itself (web/src/lib/track.js). Never the text of a message. */
const CLIENT_STEPS = [
  'screen_view', 'app_opened', 'app_left', 'app_returned',
  'message_sent', 'message_failed', 'photo_button_tapped',
  'media_shown', 'media_load_failed', 'media_opened', 'video_played', 'video_failed',
  'voice_tapped', 'voice_played', 'voice_failed',
  'girl_picker_step', 'girl_picked', 'girl_look_picked', 'girl_filter', 'girl_create_failed',
  'button_tapped', 'api_error', 'client_error',
];

module.exports = { logEvent, hasEvent, EVENT_TYPES, CLIENT_STEPS };
