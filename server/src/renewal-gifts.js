/**
 * A free month for someone who switches auto-renew back on (#1809): the App Store moves the next payment
 * by `days`. Our own gift row would not do: it runs beside the paid month and Apple still charges on time.
 * Moved at most once per person: an unclear answer is never retried, it raises an alert instead.
 */
const crypto = require('crypto');
const { getPool } = require('./db');

const APPLE_API = 'https://api.storekit.itunes.apple.com';
const BUNDLE_ID = 'ai.lovetta.app';

function appleToken() {
  const { APPSTORE_IAP_KEY_B64: key, APPSTORE_IAP_KEY_ID: kid, APPSTORE_IAP_ISSUER_ID: iss } = process.env;
  if (!key || !kid || !iss) throw new Error('App Store in-app purchase key is not set');
  const now = Math.floor(Date.now() / 1000);
  const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = `${part({ alg: 'ES256', kid, typ: 'JWT' })}.${part({ iss, iat: now, exp: now + 600, aud: 'appstoreconnect-v1', bid: BUNDLE_ID })}`;
  const sign = crypto.sign('sha256', Buffer.from(body), { key: Buffer.from(key, 'base64').toString(), dsaEncoding: 'ieee-p1363' });
  return `${body}.${sign.toString('base64url')}`;
}

async function appleCall(method, path, body) {
  const res = await fetch(APPLE_API + path, {
    method,
    headers: { Authorization: `Bearer ${appleToken()}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch {}
  return { status: res.status, data };
}

const payload = (jws) => JSON.parse(Buffer.from(String(jws).split('.')[1], 'base64url'));

/** Apple's own word on this subscription: is it running and is auto-renew on. */
async function renewalState(originalId, call = appleCall) {
  const { status, data } = await call('GET', `/inApps/v1/subscriptions/${originalId}`);
  if (status !== 200) throw new Error(`App Store status ${status}`);
  const last = (data.data || []).flatMap((g) => g.lastTransactions || []).find((t) => t.originalTransactionId === String(originalId));
  if (!last) throw new Error('subscription not found in the App Store');
  return { running: last.status === 1, autoRenew: payload(last.signedRenewalInfo).autoRenewStatus === 1 };
}

async function applyRenewalGifts({ call = appleCall, originalIdFor, alert } = {}) {
  const pool = getPool();
  if (!pool) return 0;
  const findId = originalIdFor || require('./billing').appStoreOriginalId;
  const warn = alert || require('./billing-guard').alertBilling;
  const { rows } = await pool.query(
    `SELECT g.user_id, g.days, g.request_id, s.id AS sub_id
       FROM renewal_gifts g
       JOIN users u ON u.id = g.user_id AND u.deleted_at IS NULL
       JOIN LATERAL (SELECT id, status, current_period_end FROM subscriptions
                      WHERE user_id = g.user_id AND payment_provider = 'revenuecat' AND store = 'app_store'
                      ORDER BY id DESC LIMIT 1) s ON TRUE
      WHERE g.status = 'offered' AND g.valid_until > NOW()
        AND s.status = 'active' AND s.current_period_end > NOW()`);
  let applied = 0;
  for (const g of rows) {
    let originalId;
    try {
      originalId = await findId(g.user_id);
      if (!originalId) throw new Error('no App Store purchase');
      const state = await renewalState(originalId, call);
      if (!state.running || !state.autoRenew) continue;
    } catch (err) {
      console.error(`[renewal-gift] check failed, will look again: user=${g.user_id} ${err.message}`);
      continue;
    }
    const claim = await pool.query(`UPDATE renewal_gifts SET status = 'working' WHERE user_id = $1 AND status = 'offered'`, [g.user_id]);
    if (!claim.rowCount) continue;
    let answer;
    try {
      answer = await call('PUT', `/inApps/v1/subscriptions/extend/${originalId}`,
        { extendByDays: g.days, extendReasonCode: 1, requestIdentifier: g.request_id });
    } catch (err) { answer = { status: 0, data: { errorMessage: err.message } }; }
    if (answer.status === 200 && answer.data.success) {
      await pool.query(`UPDATE renewal_gifts SET status = 'applied', applied_at = NOW() WHERE user_id = $1`, [g.user_id]);
      if (answer.data.effectiveDate) {
        await pool.query('UPDATE subscriptions SET current_period_end = $2, updated_at = NOW() WHERE id = $1',
          [g.sub_id, new Date(Number(answer.data.effectiveDate))]);
      }
      applied++;
      console.log(`[renewal-gift] payment moved by ${g.days} days: user=${g.user_id}`);
    } else {
      const why = `${answer.status} ${answer.data.errorMessage || ''}`.trim().slice(0, 300);
      await pool.query(`UPDATE renewal_gifts SET status = 'failed', note = $2 WHERE user_id = $1`, [g.user_id, why]);
      await warn(`promised free month not given, check by hand: user=${g.user_id} (${why})`);
    }
  }
  return applied;
}

module.exports = { applyRenewalGifts, renewalState, appleCall };
