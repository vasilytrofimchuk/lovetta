/**
 * Safety net for store money (#1465): the webhook is not the only source of truth.
 *  - every failure to apply a store event raises an alert on the tracker;
 *  - hourly, users whose purchase or renewal may have been missed are re-read from the store service;
 *  - events still not applied after the retry window are reported.
 */
const { getPool } = require('./db');

// Retries of one event stop after about 2.5 h (5, 10, 20, 40, 80 min).
const STUCK_AFTER_MINUTES = 180;

/** Users to re-read: tried to buy/restore lately without getting access, or a renewal that never arrived. */
const RECONCILE_SQL = `
  SELECT DISTINCT user_id FROM (
    SELECT e.user_id FROM user_events e
     WHERE e.event_type IN ('purchase_succeeded', 'restore_tapped', 'purchase_started')
       AND e.created_at > NOW() - INTERVAL '48 hours'
       AND NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = e.user_id AND s.current_period_end > NOW())
    UNION
    SELECT s.user_id FROM subscriptions s
     WHERE s.payment_provider = 'revenuecat' AND s.status = 'active'
       AND s.current_period_end BETWEEN NOW() - INTERVAL '3 days' AND NOW()
    UNION
    SELECT b.user_id FROM billing_events b
     WHERE b.applied_at IS NULL AND b.user_id IS NOT NULL AND b.event_at > NOW() - INTERVAL '7 days'
  ) c
  WHERE EXISTS (SELECT 1 FROM users u WHERE u.id = c.user_id AND u.deleted_at IS NULL)
  LIMIT 200`;

async function alertBilling(text) {
  console.error(`[billing-guard] ${text}`);
  if (process.env.NODE_ENV === 'test' || !process.env.TRACKER_TOKEN) return;
  try {
    const res = await fetch('https://selectic.games/api/alert', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Token': process.env.TRACKER_TOKEN },
      body: JSON.stringify({ project: 'lovetta', key: 'billing', level: 'alert', text }),
    });
    if (!res.ok) console.error(`[billing-guard] alert not accepted: ${res.status}`);
  } catch (err) {
    console.error('[billing-guard] alert failed:', err.message);
  }
}

async function reconcileBilling() {
  const pool = getPool();
  if (!pool) return;
  const { syncRevenueCatSubscription } = require('./billing');
  const { rows } = await pool.query(RECONCILE_SQL);
  for (const { user_id: userId } of rows) {
    await syncRevenueCatSubscription(userId);
  }
  const { rows: stuck } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM billing_events
      WHERE applied_at IS NULL AND processed_at < NOW() - make_interval(mins => $1)
        AND processed_at > NOW() - INTERVAL '7 days'`, [STUCK_AFTER_MINUTES]);
  if (stuck[0].n) await alertBilling(`${stuck[0].n} store event(s) were never applied — check billing_events where applied_at is null`);
}

module.exports = { reconcileBilling, alertBilling, RECONCILE_SQL };
