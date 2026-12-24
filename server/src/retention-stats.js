/**
 * Do payers stay (#1478): for first purchases in the window — did he write again on day 2 and
 * day 7, is auto-renew still on on day 7, renewals by the week of purchase, and why they leave.
 * Only production store events count; sandbox and our own test accounts never do.
 */

// Buyer = first production INITIAL_PURCHASE of a real account. $1 = window in days, or $1 = NULL.
const buyersCte = (testFilter) => `
  buyers AS (
    SELECT DISTINCT ON (b.user_id) b.user_id, b.plan,
           COALESCE(b.event_at, b.processed_at) AS bought_at
      FROM billing_events b JOIN users u ON u.id = b.user_id
     WHERE b.event_type = 'revenuecat:INITIAL_PURCHASE' AND b.environment = 'production'
       AND ${testFilter}
     ORDER BY b.user_id, COALESCE(b.event_at, b.processed_at)
  )`;

// Wrote something between the Nth day's start and end after buying (day 2 = hours 24–48).
const wroteOnDay = (n) => `EXISTS (
  SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id
   WHERE c.user_id = w.user_id AND m.role = 'user'
     AND m.created_at >= w.bought_at + INTERVAL '${n - 1} days'
     AND m.created_at < w.bought_at + INTERVAL '${n} days')`;

// Auto-renew at bought_at + 7 days: the last switch before that moment decides. A failed card
// (BILLING_ERROR) is not the buyer switching it off.
const offAtDay7 = `COALESCE((
  SELECT e.event_type <> 'revenuecat:UNCANCELLATION'
    FROM billing_events e
   WHERE e.user_id = w.user_id AND e.environment = 'production'
     AND COALESCE(e.event_at, e.processed_at) >= w.bought_at
     AND e.processed_at < w.bought_at + INTERVAL '7 days'
     AND (e.event_type IN ('revenuecat:UNCANCELLATION', 'revenuecat:EXPIRATION')
          OR (e.event_type = 'revenuecat:CANCELLATION' AND COALESCE(e.cancel_reason, '') <> 'BILLING_ERROR'))
   ORDER BY e.processed_at DESC LIMIT 1), FALSE)`;

// event_at of a cancellation is the purchase time it belongs to, so switches are ordered by when
// the store told us (processed_at).

async function retentionStats(pool, days, testFilter) {
  const cte = buyersCte(testFilter);
  const window = `w AS (SELECT * FROM buyers WHERE bought_at >= NOW() - make_interval(days => $1))`;

  const { rows: [buyers] } = await pool.query(
    `WITH ${cte}, ${window}
     SELECT COUNT(*)::int AS buyers,
            COUNT(*) FILTER (WHERE bought_at <= NOW() - INTERVAL '2 days')::int AS d2_base,
            COUNT(*) FILTER (WHERE bought_at <= NOW() - INTERVAL '2 days' AND ${wroteOnDay(2)})::int AS d2_back,
            COUNT(*) FILTER (WHERE bought_at <= NOW() - INTERVAL '7 days')::int AS d7_base,
            COUNT(*) FILTER (WHERE bought_at <= NOW() - INTERVAL '7 days' AND ${wroteOnDay(7)})::int AS d7_back,
            COUNT(*) FILTER (WHERE bought_at <= NOW() - INTERVAL '7 days' AND NOT ${offAtDay7})::int AS d7_renew_on
       FROM w`,
    [days]
  );

  // Renewals by the week he first bought: the last 12 weeks, whatever window is chosen.
  const { rows: weeks } = await pool.query(
    `WITH ${cte},
     w AS (
       SELECT b.*, (SELECT COUNT(*) FROM billing_events r
                     WHERE r.user_id = b.user_id AND r.event_type = 'revenuecat:RENEWAL'
                       AND r.environment = 'production') AS renewals
         FROM buyers b WHERE b.bought_at >= date_trunc('week', NOW()) - INTERVAL '11 weeks')
     SELECT to_char(date_trunc('week', bought_at), 'YYYY-MM-DD') AS week,
            COUNT(*)::int AS buyers,
            COUNT(*) FILTER (WHERE plan = 'monthly')::int AS monthly,
            COUNT(*) FILTER (WHERE plan = 'monthly' AND bought_at <= NOW() - INTERVAL '32 days')::int AS due,
            COUNT(*) FILTER (WHERE plan = 'monthly' AND renewals >= 1)::int AS renewed_1,
            COUNT(*) FILTER (WHERE plan = 'monthly' AND renewals >= 2)::int AS renewed_2
       FROM w GROUP BY 1 ORDER BY 1 DESC`
  );

  // What they told us on the screen before the store (#1478), one answer per person: the last.
  const appEvents = `
    SELECT DISTINCT ON (e.user_id, e.event_type) e.user_id, e.event_type, e.metadata
      FROM user_events e JOIN users u ON u.id = e.user_id
     WHERE e.event_type IN ('cancel_screen_shown', 'cancel_reason', 'cancel_screen_kept', 'cancel_screen_continued')
       AND e.created_at >= NOW() - make_interval(days => $1) AND ${testFilter}
     ORDER BY e.user_id, e.event_type, e.created_at DESC`;
  const { rows: [screen] } = await pool.query(
    `SELECT COUNT(*) FILTER (WHERE event_type = 'cancel_screen_shown')::int AS shown,
            COUNT(*) FILTER (WHERE event_type = 'cancel_screen_kept')::int AS kept,
            COUNT(*) FILTER (WHERE event_type = 'cancel_screen_continued')::int AS continued
       FROM (${appEvents}) x`,
    [days]
  );
  const { rows: reasons } = await pool.query(
    `SELECT metadata->>'reason' AS reason, COUNT(*)::int AS users
       FROM (${appEvents}) x WHERE event_type = 'cancel_reason'
      GROUP BY 1 ORDER BY users DESC, reason`,
    [days]
  );
  const { rows: storeReasons } = await pool.query(
    `SELECT COALESCE(e.cancel_reason, '?') AS reason, COUNT(*)::int AS events, COUNT(DISTINCT e.user_id)::int AS users
       FROM billing_events e JOIN users u ON u.id = e.user_id
      WHERE e.event_type = 'revenuecat:CANCELLATION' AND e.environment = 'production'
        AND e.processed_at >= NOW() - make_interval(days => $1) AND ${testFilter}
      GROUP BY 1 ORDER BY events DESC`,
    [days]
  );

  return { buyers, weeks, screen, reasons, storeReasons };
}

module.exports = { retentionStats };
