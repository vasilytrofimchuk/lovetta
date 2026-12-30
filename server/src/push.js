/**
 * Web Push notifications — sends browser push via VAPID/web-push.
 * Graceful no-op if VAPID keys not configured.
 */

const webpush = require('web-push');
const { getPool } = require('./db');

const VAPID_PUBLIC_KEY = (process.env.VAPID_PUBLIC_KEY || '').trim();
const VAPID_PRIVATE_KEY = (process.env.VAPID_PRIVATE_KEY || '').trim();
const VAPID_EMAIL = (process.env.VAPID_EMAIL || 'mailto:hello@lovetta.ai').trim();

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(VAPID_EMAIL, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  console.log('[push] VAPID configured');
} else {
  console.warn('[push] VAPID keys not configured — push notifications disabled');
}

/**
 * A message shortened for a notification: whole words, then «…» (tracker #2510). Text without spaces
 * (Japanese) or with one endless word is cut by length, never through an emoji.
 */
function brief(text, max = 100) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  const space = s.lastIndexOf(' ', max);
  let cut = '';
  if (space >= max * 0.6) cut = s.slice(0, space);
  else for (const { segment } of new Intl.Segmenter().segment(s)) {
    if (cut.length + segment.length > max) break;
    cut += segment;
  }
  return `${cut.replace(/[\s,;:(–—-]+$/, '')}…`;
}

/**
 * Send push notification to all subscriptions for a user.
 * Sends both web push (VAPID) and native iOS push (APNs).
 * Removes expired/invalid subscriptions automatically.
 */
async function sendPushNotification(userId, { title, body, url, image }) {
  const pool = getPool();
  if (!pool) return;

  // Web push via VAPID
  if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
    const { rows: subs } = await pool.query(
      'SELECT id, endpoint, keys_p256dh, keys_auth FROM push_subscriptions WHERE user_id = $1',
      [userId]
    );

    const payload = JSON.stringify({ title, body, url });

    for (const sub of subs) {
      const subscription = {
        endpoint: sub.endpoint,
        keys: { p256dh: sub.keys_p256dh, auth: sub.keys_auth },
      };

      try {
        await webpush.sendNotification(subscription, payload);
      } catch (err) {
        if (err.statusCode === 410 || err.statusCode === 404) {
          await pool.query('DELETE FROM push_subscriptions WHERE id = $1', [sub.id]);
          console.log(`[push] Removed expired subscription ${sub.id}`);
        } else {
          console.warn(`[push] Failed to send to subscription ${sub.id}:`, err.message);
        }
      }
    }
  }

  // Android app (Firebase)
  try {
    const { sendFcmPushToUser } = require('./push-fcm');
    await sendFcmPushToUser(userId, { title, body, url, image });
  } catch (err) {
    console.warn(`[push] FCM error for user ${userId}:`, err.message);
  }

  // Native iOS push via APNs
  try {
    const { sendApnsPushToUser } = require('./push-apns');
    await sendApnsPushToUser(userId, { title, body, data: { url, ...(image ? { image } : {}) } });
  } catch (err) {
    // APNs not configured or failed — non-fatal
    if (!err.message?.includes('not configured')) {
      console.warn(`[push] APNs error for user ${userId}:`, err.message);
    }
  }
}

function getVapidPublicKey() {
  return VAPID_PUBLIC_KEY || null;
}

module.exports = { sendPushNotification, brief, getVapidPublicKey };
