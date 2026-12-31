#!/usr/bin/env node
// The «taste before the paywall» test (tracker #1772): both halves side by side. In production:
//   ssh tracker-box 'cd /opt/selectic-heroku-exit && docker compose --profile apps exec -T lovetta node scripts/taste-report.js'
if (!process.env.DATABASE_URL && process.env.HEROKU_ENV_B64) {
  process.env.DATABASE_URL = JSON.parse(Buffer.from(process.env.HEROKU_ENV_B64, 'base64')).DATABASE_URL;
}
const { getPool } = require('../server/src/db');

const SQL = `
  WITH t AS (
    SELECT t.*, u.device_type FROM taste_test t JOIN users u ON u.id = t.user_id
     -- people who left without an e-mail or closed the account count too: two of the buyers did (#2949)
     WHERE COALESCE(u.email, '') NOT LIKE 'conativer%' AND COALESCE(u.email, '') NOT LIKE '%@relaysoftnorth.com'
       -- our own check accounts lose the address when they are closed: they came from a computer or our server's country
       AND NOT (u.deleted_at IS NOT NULL AND (COALESCE(u.device_type, '') = 'web-desktop' OR COALESCE(u.country, 'Finland') = 'Finland'))),
  did AS (
    SELECT t.user_id,
      EXISTS (SELECT 1 FROM user_events e WHERE e.user_id = t.user_id AND e.event_type = 'purchase_started') AS tapped,
      EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = t.user_id AND s.payment_provider IN ('revenuecat', 'stripe')) AS paid
      FROM t)
  SELECT variant, COUNT(*)::int AS people, COUNT(*) FILTER (WHERE used > 0)::int AS wrote, COUNT(*) FILTER (WHERE used >= 3)::int AS wrote3,
         COUNT(*) FILTER (WHERE tapped)::int AS tapped, COUNT(*) FILTER (WHERE paid)::int AS paid, MIN(created_at) AS since
    FROM t JOIN did USING (user_id) GROUP BY variant ORDER BY variant`;

/** Two-sided p-value for the difference of two shares. */
function pValue(a, n, b, m) {
  if (!n || !m) return 1;
  const p = (a + b) / (n + m);
  const se = Math.sqrt(p * (1 - p) * (1 / n + 1 / m));
  if (!se) return 1;
  const z = Math.abs(a / n - b / m) / se;
  const t = 1 / (1 + 0.3275911 * z / Math.SQRT2);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  return poly * Math.exp(-z * z / 2);
}

async function report(pool = getPool()) {
  const { rows } = await pool.query(SQL);
  const get = (v) => rows.find((r) => r.variant === v) || { people: 0, wrote: 0, wrote3: 0, tapped: 0, paid: 0 };
  const a = get('paywall'), b = get('taste');
  return { paywall: a, taste: b, pTapped: pValue(a.tapped, a.people, b.tapped, b.people), pPaid: pValue(a.paid, a.people, b.paid, b.people) };
}

if (require.main === module) {
  report().then((r) => {
    const line = (n, v) => `${n}: ${v.people} чел., нажали «купить» ${v.tapped} (${(100 * v.tapped / (v.people || 1)).toFixed(1)}%), оплатили ${v.paid} (${(100 * v.paid / (v.people || 1)).toFixed(1)}%)`;
    console.log(line('A оплата сразу', r.paywall));
    console.log(`${line('B 3 сообщения и селфи', r.taste)}; написали ${r.taste.wrote}, все 3 — ${r.taste.wrote3}`);
    console.log(`случайность различия: нажатия p=${r.pTapped.toFixed(3)}, оплаты p=${r.pPaid.toFixed(3)} (меньше 0.05 — различие настоящее)`);
    process.exit(0);
  }).catch((e) => { console.error(e.message); process.exit(1); });
}
module.exports = { report, pValue };
