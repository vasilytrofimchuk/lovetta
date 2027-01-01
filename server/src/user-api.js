/**
 * User API — preferences management + push subscription.
 */

const { Router } = require('express');
const { getPool } = require('./db');
const { authenticate } = require('./auth-middleware');
const { requestPlatform, getTextLevel, getPlatformPhotoLimit } = require('./content-levels');
const { getVapidPublicKey } = require('./push');
const { sendEmail, ADMIN_EMAIL } = require('./email');
const { emailDomainExists, EMAIL_DOMAIN_ERROR } = require('./email-domain');
const { isSchoolEmail, SCHOOL_EMAIL_ERROR } = require('./school-email');
const { logEvent, EVENT_TYPES, CLIENT_STEPS } = require('./events');
const { hasConsent, setConsent } = require('./ai-consent');
const { detectPlatform } = require('./content-levels');
const { validTimezone } = require('./engagement');
const { reportPayerTrouble } = require('./payer-trouble');

const router = Router();

// Whitelist of client-emittable events. Anything else is rejected so
// untrusted client code can't pollute the funnel.
const CLIENT_EMITTABLE_EVENTS = new Set([
  EVENT_TYPES.PAYWALL_CLOSED_WITHOUT_SUBSCRIBE,
  // Paywall funnel (#809): shown → CTA tap → store sheet opened → failed / cancelled / paid.
  EVENT_TYPES.PAYWALL_SHOWN,
  EVENT_TYPES.PAYWALL_CTA_TAP,
  EVENT_TYPES.PURCHASE_STARTED,
  EVENT_TYPES.PURCHASE_FAILED,
  EVENT_TYPES.PURCHASE_CANCELLED,
  EVENT_TYPES.PURCHASE_SUCCEEDED,
  EVENT_TYPES.RESTORE_TAPPED,
  EVENT_TYPES.PAYWALL_VOICE_PLAYED,
  EVENT_TYPES.CANCEL_SCREEN_SHOWN,
  EVENT_TYPES.CANCEL_REASON,
  EVENT_TYPES.CANCEL_SCREEN_KEPT,
  EVENT_TYPES.CANCEL_SCREEN_CONTINUED,
  EVENT_TYPES.RESTORE_RESULT,
  // Every step on the screens (#1863) — batched by web/src/lib/track.js.
  ...CLIENT_STEPS,
]);

const MAX_EVENTS_PER_CALL = 50;

/** Cap each string field to 256 chars, 20 keys at most; nested values are dropped. */
function trimMetadata(metadata) {
  const trimmed = {};
  if (!metadata || typeof metadata !== 'object') return trimmed;
  for (const [k, v] of Object.entries(metadata).slice(0, 20)) {
    if (typeof v === 'string') trimmed[k.slice(0, 64)] = v.slice(0, 256);
    else if (v === null || ['number', 'boolean'].includes(typeof v)) trimmed[k.slice(0, 64)] = v;
  }
  return trimmed;
}

// -- POST /api/user/events --------------------------------
// Client-side event hook: one `{type, metadata}`, or a batch
// `{events: [{type, metadata, agoMs}]}` from the step journal. Whitelisted types
// only — the user has no business writing arbitrary funnel rows. In a batch an
// unknown type is skipped, so an old server never loses the rest of the steps.
router.post('/events', authenticate, async (req, res) => {
  const batch = Array.isArray(req.body?.events) ? req.body.events.slice(0, MAX_EVENTS_PER_CALL) : null;
  if (!batch && !CLIENT_EMITTABLE_EVENTS.has(req.body?.type)) {
    return res.status(400).json({ error: 'event type not allowed' });
  }
  // Where it happened is decided here, not by the client: app_store / play_store / web.
  const detected = detectPlatform(req);
  const platform = detected === 'appstore' ? 'ios' : detected === 'playstore' ? 'android' : 'web';
  const accepted = (batch || [req.body]).filter((e) => e && CLIENT_EMITTABLE_EVENTS.has(e.type));
  const now = Date.now();
  const failed = [];
  for (const e of accepted) {
    // The phone's own clock is not trusted, only how long ago the step was.
    const ago = Number(e.agoMs);
    const at = Number.isFinite(ago) && ago > 0 ? new Date(now - Math.min(ago, 24 * 3600 * 1000)) : null;
    const metadata = { ...trimMetadata(e.metadata), platform };
    await logEvent(req.userId, e.type, metadata, at);
    if (['media_load_failed', 'video_failed', 'voice_failed', 'girl_create_failed'].includes(e.type)) failed.push({ type: e.type, metadata });
  }
  res.json({ ok: true, accepted: accepted.length });
  for (const f of failed) reportPayerTrouble(req.userId, f.type, f.metadata).catch(() => {});
});

// -- AI data sharing consent (#1482) ----------------------
router.get('/ai-consent', authenticate, async (req, res) => {
  try {
    res.json({ granted: await hasConsent(req.userId) });
  } catch (err) {
    console.error('[user] ai-consent error:', err.message);
    res.status(500).json({ error: 'Failed to load consent' });
  }
});

router.put('/ai-consent', authenticate, async (req, res) => {
  if (typeof req.body?.granted !== 'boolean') return res.status(400).json({ error: 'granted must be true or false' });
  try {
    await setConsent(req.userId, req.body.granted);
    res.json({ granted: req.body.granted });
  } catch (err) {
    console.error('[user] ai-consent error:', err.message);
    res.status(500).json({ error: 'Failed to save consent' });
  }
});

// -- GET /api/user/vapid-key (no auth — needed before login for SW) --
router.get('/vapid-key', (_req, res) => {
  const key = getVapidPublicKey();
  if (!key) return res.status(404).json({ error: 'Push not configured' });
  res.json({ publicKey: key });
});

// -- PUT /api/user/timezone -----------------------------------
// Mornings and calendar days are his own; the sign-up guess by address is often wrong or empty.
router.put('/timezone', authenticate, async (req, res) => {
  const { timezone } = req.body || {};
  if (!validTimezone(timezone)) return res.status(400).json({ error: 'Unknown timezone' });
  try {
    await getPool().query('UPDATE users SET timezone = $2 WHERE id = $1', [req.userId, timezone]);
    res.json({ ok: true });
  } catch (err) {
    console.error('[user] timezone error:', err.message);
    res.status(500).json({ error: 'Failed to save timezone' });
  }
});

// -- GET /api/user/preferences --------------------------------
router.get('/preferences', authenticate, async (req, res) => {
  try {
    const pool = getPool();
    const { rows } = await pool.query(
      'SELECT notify_new_messages, explicit_content, proactive_messages, proactive_frequency, show_actions, auto_audio FROM user_preferences WHERE user_id = $1',
      [req.userId]
    );

    // Untouched means on: he gets the platform's own level and may lower it himself (#1802).
    // Where the platform allows only the mildest level (Google Play) the switch has nothing to do.
    const platform = await requestPlatform(req, req.userId);
    const matureAvailable = (await getTextLevel(platform)) > 0 || (await getPlatformPhotoLimit(platform)).level > 0;

    res.json({
      notify_new_messages: rows[0]?.notify_new_messages ?? true,
      explicit_content: rows[0]?.explicit_content ?? true,
      mature_available: matureAvailable,
      proactive_messages: rows[0]?.proactive_messages ?? true,
      proactive_frequency: rows[0]?.proactive_frequency ?? 'normal',
      show_actions: rows[0]?.show_actions ?? true,
      auto_audio: rows[0]?.auto_audio ?? false,
    });
  } catch (err) {
    console.error('[user] preferences error:', err.message);
    res.status(500).json({ error: 'Failed to load preferences' });
  }
});

// -- PUT /api/user/preferences --------------------------------
router.put('/preferences', authenticate, async (req, res) => {
  try {
    const { notify_new_messages, explicit_content, proactive_messages, proactive_frequency, show_actions, auto_audio } = req.body || {};
    const pool = getPool();

    // Build dynamic SET clause — only update fields that are provided
    const updates = {};
    if (notify_new_messages !== undefined) updates.notify_new_messages = Boolean(notify_new_messages);
    if (explicit_content !== undefined) updates.explicit_content = Boolean(explicit_content);
    if (proactive_messages !== undefined) updates.proactive_messages = Boolean(proactive_messages);
    if (proactive_frequency !== undefined && ['low', 'normal', 'high'].includes(proactive_frequency)) {
      updates.proactive_frequency = proactive_frequency;
    }
    if (show_actions !== undefined) updates.show_actions = Boolean(show_actions);
    if (auto_audio !== undefined) updates.auto_audio = Boolean(auto_audio);

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: 'No preferences to update' });
    }

    const cols = Object.keys(updates);
    const vals = Object.values(updates);
    const insertCols = ['user_id', ...cols, 'updated_at'].join(', ');
    const insertVals = ['$1', ...cols.map((_, i) => `$${i + 2}`), 'NOW()'].join(', ');
    const updateSet = cols.map((c, i) => `${c} = $${i + 2}`).join(', ') + ', updated_at = NOW()';

    await pool.query(
      `INSERT INTO user_preferences (${insertCols}) VALUES (${insertVals})
       ON CONFLICT (user_id) DO UPDATE SET ${updateSet}`,
      [req.userId, ...vals]
    );

    res.json(updates);
  } catch (err) {
    console.error('[user] update preferences error:', err.message);
    res.status(500).json({ error: 'Failed to update preferences' });
  }
});

// -- POST /api/user/push/subscribe ----------------------------
router.post('/push/subscribe', authenticate, async (req, res) => {
  try {
    const { endpoint, keys } = req.body || {};
    if (!endpoint || !keys?.p256dh || !keys?.auth) {
      return res.status(400).json({ error: 'Missing push subscription data' });
    }

    const pool = getPool();
    await pool.query(
      `INSERT INTO push_subscriptions (user_id, endpoint, keys_p256dh, keys_auth)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (endpoint) DO UPDATE SET user_id = $1, keys_p256dh = $3, keys_auth = $4`,
      [req.userId, endpoint, keys.p256dh, keys.auth]
    );

    res.json({ ok: true });
  } catch (err) {
    console.error('[user] push subscribe error:', err.message);
    res.status(500).json({ error: 'Failed to save push subscription' });
  }
});

// -- DELETE /api/user/push/unsubscribe ------------------------
router.delete('/push/unsubscribe', authenticate, async (req, res) => {
  try {
    const { endpoint } = req.body || {};
    if (!endpoint) {
      return res.status(400).json({ error: 'Missing endpoint' });
    }

    const pool = getPool();
    await pool.query(
      'DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2',
      [req.userId, endpoint]
    );

    res.json({ ok: true });
  } catch (err) {
    console.error('[user] push unsubscribe error:', err.message);
    res.status(500).json({ error: 'Failed to remove push subscription' });
  }
});

// -- POST /api/user/push/subscribe-apns (iOS native push) ----
router.post('/push/subscribe-apns', authenticate, async (req, res) => {
  try {
    const { token } = req.body || {};
    if (!token || typeof token !== 'string') {
      return res.status(400).json({ error: 'Missing device token' });
    }

    const pool = getPool();
    await pool.query(
      `INSERT INTO apns_subscriptions (user_id, device_token)
       VALUES ($1, $2)
       ON CONFLICT (device_token) DO UPDATE SET user_id = $1`,
      [req.userId, token]
    );

    res.json({ ok: true });
  } catch (err) {
    console.error('[user] apns subscribe error:', err.message);
    res.status(500).json({ error: 'Failed to save device token' });
  }
});

// -- Android push (Firebase) ----------------------------------
router.post('/push/subscribe-fcm', authenticate, async (req, res) => {
  const { token } = req.body || {};
  if (!token || typeof token !== 'string' || token.length > 4096) return res.status(400).json({ error: 'Missing device token' });
  try {
    await getPool().query(
      `INSERT INTO fcm_subscriptions (device_token, user_id) VALUES ($1, $2)
       ON CONFLICT (device_token) DO UPDATE SET user_id = $2`, [token, req.userId]);
    res.json({ ok: true });
  } catch (err) {
    console.error('[user] fcm subscribe error:', err.message);
    res.status(500).json({ error: 'Failed to save device token' });
  }
});

router.delete('/push/unsubscribe-fcm', authenticate, async (req, res) => {
  try {
    await getPool().query('DELETE FROM fcm_subscriptions WHERE user_id = $1', [req.userId]);
    res.json({ ok: true });
  } catch (err) {
    console.error('[user] fcm unsubscribe error:', err.message);
    res.status(500).json({ error: 'Failed to remove device token' });
  }
});

// -- DELETE /api/user/push/unsubscribe-apns -------------------
router.delete('/push/unsubscribe-apns', authenticate, async (req, res) => {
  try {
    const pool = getPool();
    await pool.query(
      'DELETE FROM apns_subscriptions WHERE user_id = $1',
      [req.userId]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('[user] apns unsubscribe error:', err.message);
    res.status(500).json({ error: 'Failed to remove device token' });
  }
});

// -- PUT /api/user/real-email — store user's real email (for relay/synthetic users) --
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

router.put('/real-email', authenticate, async (req, res) => {
  try {
    const { email } = req.body || {};
    if (!email || typeof email !== 'string' || !EMAIL_RE.test(email.trim())) {
      return res.status(400).json({ error: 'Valid email is required' });
    }

    const normalizedEmail = email.trim().toLowerCase();
    if (!(await emailDomainExists(normalizedEmail))) {
      return res.status(400).json({ error: EMAIL_DOMAIN_ERROR });
    }
    if (isSchoolEmail(normalizedEmail)) return res.status(400).json({ error: SCHOOL_EMAIL_ERROR });
    const pool = getPool();

    // Check if email is already taken by another user
    const { rows: existing } = await pool.query(
      'SELECT id FROM users WHERE LOWER(email) = $1 AND id != $2',
      [normalizedEmail, req.userId]
    );
    if (existing.length > 0) {
      return res.status(409).json({ error: 'This email is already in use' });
    }

    await pool.query(
      'UPDATE users SET real_email = $1 WHERE id = $2',
      [normalizedEmail, req.userId]
    );

    res.json({ ok: true, real_email: normalizedEmail });
  } catch (err) {
    console.error('[user] real-email error:', err.message);
    res.status(500).json({ error: 'Failed to save email' });
  }
});

// -- POST /api/user/app-feedback (in-app rating + optional comment) --
router.post('/app-feedback', authenticate, async (req, res) => {
  try {
    const pool = getPool();
    if (!pool) return res.status(503).json({ error: 'Database not configured' });

    const { rating, feedback } = req.body || {};
    const numRating = parseInt(rating, 10);
    if (!numRating || numRating < 1 || numRating > 5) {
      return res.status(400).json({ error: 'Rating must be 1-5' });
    }

    const trimmed = (feedback || '').trim().slice(0, 2000) || null;

    await pool.query(
      'INSERT INTO app_feedback (user_id, rating, feedback) VALUES ($1, $2, $3)',
      [req.userId, numRating, trimmed]
    );

    if (numRating <= 3 && trimmed) {
      sendEmail({
        to: ADMIN_EMAIL,
        subject: `[Lovetta] App feedback: ${numRating}/5 stars`,
        html: `<p><strong>Rating:</strong> ${numRating}/5</p>
               <p><strong>User:</strong> ${req.userId}</p>
               <p><strong>Feedback:</strong></p>
               <pre>${trimmed}</pre>`,
      }).catch(() => {});
    }

    res.json({ ok: true });
  } catch (err) {
    console.error('[user] app-feedback error:', err.message);
    res.status(500).json({ error: 'Failed to save feedback' });
  }
});

module.exports = router;
