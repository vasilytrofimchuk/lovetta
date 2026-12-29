// Android payment screen before and after the line «No explicit scenes or photos» (tracker #2274). Read only. From the repository root:
//   ssh tracker-box "docker exec -i selectic-heroku-exit-lovetta-1 sh -c 'cat > /tmp/n.js; node /tmp/n.js 2026-12-15 2026-12-29'" < scripts/paywall-note-report.js
// People who first saw the plans on Android in the period; auto-renew turned off within three days of the purchase.
if (process.env.HEROKU_ENV_B64) process.env.DATABASE_URL = JSON.parse(Buffer.from(process.env.HEROKU_ENV_B64, 'base64')).DATABASE_URL;
const p = require('/app/server/src/db').getPool(); const [,, A, B] = process.argv;
(async () => {
  const { rows } = await p.query(`WITH seen AS (
      SELECT e.user_id, MIN(e.created_at) AS at FROM user_events e JOIN users u ON u.id = e.user_id
       WHERE e.event_type = 'paywall_shown' AND e.metadata->>'platform' = 'android' AND u.deleted_at IS NULL
         AND u.email NOT LIKE 'conativer%' AND u.email NOT LIKE '%@relaysoftnorth.com' GROUP BY 1),
    s AS (SELECT * FROM seen WHERE at >= $1 AND at < $2),
    paid AS (SELECT s.user_id, MIN(b.event_at) AS at FROM s JOIN billing_events b ON b.user_id = s.user_id
       WHERE b.event_type = 'revenuecat:INITIAL_PURCHASE' AND b.environment = 'production' GROUP BY 1)
    SELECT (SELECT COUNT(*)::int FROM s) AS saw,
      (SELECT COUNT(DISTINCT e.user_id)::int FROM s JOIN user_events e ON e.user_id = s.user_id AND e.event_type = 'purchase_started') AS tapped,
      (SELECT COUNT(*)::int FROM paid) AS bought,
      (SELECT COUNT(*)::int FROM paid WHERE EXISTS (SELECT 1 FROM billing_events c WHERE c.user_id = paid.user_id
         AND c.event_type = 'revenuecat:CANCELLATION' AND c.event_at < paid.at + INTERVAL '3 days')) AS off_in_3_days`, [A, B]);
  console.log(A, B, JSON.stringify(rows[0])); process.exit(0);
})().catch((e) => { console.log('ERR', e.message); process.exit(1); });
