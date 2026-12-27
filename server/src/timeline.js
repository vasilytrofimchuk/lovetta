/**
 * One person's path, step by step (#1863): what he opened and tapped (user_events), who wrote and
 * what she sent (messages — never the text), purchases. For the admin timeline and for «the last
 * steps before he cancelled», which the store's cancellation webhook saves with the event.
 */

// The same screen or outcome is one step however many rows it left behind.
const NOISE = ['signup_response_sent', 'first_authenticated_request'];

/** Newest first: [{ at, kind: 'event'|'message'|'billing', what, meta }]. */
async function timeline(pool, userId, { limit = 200, before = null } = {}) {
  const { rows } = await pool.query(
    `SELECT * FROM (
       (SELECT created_at AS at, 'event' AS kind, event_type AS what, metadata AS meta
          FROM user_events
         WHERE user_id = $1 AND created_at < COALESCE($2::timestamptz, 'infinity') AND event_type <> ALL($4)
         ORDER BY created_at DESC LIMIT $3)
       UNION ALL
       (SELECT m.created_at, 'message',
               CASE WHEN m.role = 'user' THEN 'he_wrote' WHEN m.is_proactive THEN 'she_wrote_first' ELSE 'she_wrote' END,
               jsonb_strip_nulls(jsonb_build_object(
                 'girl', uc.name, 'chars', length(COALESCE(m.content, '')), 'media', m.media_type,
                 'media_error', m.media_error, 'media_pending', NULLIF(m.media_pending, FALSE)))
          FROM messages m
          JOIN conversations c ON c.id = m.conversation_id
          LEFT JOIN user_companions uc ON uc.id = c.companion_id
         WHERE c.user_id = $1 AND m.created_at < COALESCE($2::timestamptz, 'infinity')
         ORDER BY m.created_at DESC LIMIT $3)
       UNION ALL
       (SELECT b.processed_at, 'billing', b.event_type,
               jsonb_strip_nulls(jsonb_build_object('store', b.store, 'plan', b.plan, 'reason', b.cancel_reason, 'usd', b.price_usd))
          FROM billing_events b
         WHERE b.user_id = $1 AND b.processed_at < COALESCE($2::timestamptz, 'infinity')
         ORDER BY b.processed_at DESC LIMIT $3)
     ) steps ORDER BY at DESC LIMIT $3`,
    [userId, before, limit, NOISE]
  );
  return rows;
}

/** The last steps as short lines, oldest first, with seconds before `at`: ['-34s she_wrote media=image', …]. */
async function lastSteps(pool, userId, { limit = 25, at = new Date() } = {}) {
  const rows = await timeline(pool, userId, { limit, before: at });
  return rows.reverse().map((r) => {
    const detail = Object.entries(r.meta || {})
      .filter(([k, v]) => v !== null && v !== '' && v !== false && typeof v !== 'object' && !/(_id|^platform)$/.test(k))
      .slice(0, 5).map(([k, v]) => `${k}=${String(v).slice(0, 60)}`).join(' ');
    return `-${Math.max(0, Math.round((new Date(at) - new Date(r.at)) / 1000))}s ${r.what}${detail ? ` ${detail}` : ''}`;
  });
}

module.exports = { timeline, lastSteps };
