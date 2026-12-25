/**
 * Android push through Firebase Cloud Messaging (HTTP v1).
 * The sending key is the service account JSON, base64, in FCM_SERVICE_ACCOUNT_B64 (server secrets only).
 * Without it nothing is sent and the Android app is not asked for permission.
 */

const jwt = require('jsonwebtoken');
const { getPool } = require('./db');

function serviceAccount() {
  const raw = (process.env.FCM_SERVICE_ACCOUNT_B64 || '').trim();
  if (!raw) return null;
  try {
    const sa = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
    return sa.client_email && sa.private_key && sa.project_id ? sa : null;
  } catch {
    return null;
  }
}

const fcmConfigured = () => !!serviceAccount();

let cached = { token: null, expires: 0 };

async function accessToken(sa, request = fetch) {
  if (cached.token && Date.now() < cached.expires) return cached.token;
  const uri = sa.token_uri || 'https://oauth2.googleapis.com/token';
  const assertion = jwt.sign(
    { scope: 'https://www.googleapis.com/auth/firebase.messaging' },
    sa.private_key,
    { algorithm: 'RS256', issuer: sa.client_email, audience: uri, expiresIn: '1h' }
  );
  const res = await request(uri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json();
  if (!data.access_token) throw new Error(`FCM token refused: ${res.status} ${data.error || ''}`);
  cached = { token: data.access_token, expires: Date.now() + (Number(data.expires_in || 3600) - 120) * 1000 };
  return cached.token;
}

/** Send to every Android device of the user; a token Firebase no longer knows is dropped. */
async function sendFcmPushToUser(userId, { title, body, url, image }, { request = fetch } = {}) {
  const sa = serviceAccount();
  const pool = getPool();
  if (!sa || !pool) return 0;
  const { rows } = await pool.query('SELECT device_token FROM fcm_subscriptions WHERE user_id = $1', [userId]);
  if (!rows.length) return 0;
  const token = await accessToken(sa, request);
  let sent = 0;
  for (const { device_token: device } of rows) {
    const res = await request(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: {
        token: device,
        notification: { title, body, ...(image ? { image } : {}) },
        data: url ? { url } : {},
        android: { priority: 'high' },
      } }),
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok) { sent++; continue; }
    const error = await res.text();
    if (res.status === 404 || /UNREGISTERED|not a valid FCM registration token/i.test(error)) {
      await pool.query('DELETE FROM fcm_subscriptions WHERE device_token = $1', [device]);
    } else {
      console.warn(`[fcm] send failed ${res.status}: ${error.slice(0, 200)}`);
    }
  }
  return sent;
}

module.exports = { fcmConfigured, sendFcmPushToUser };
