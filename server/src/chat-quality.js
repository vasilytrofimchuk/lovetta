/**
 * Weekly chat-quality report (audit #809) — counts only, no message text. Shown in admin Chat Insights
 * and computed by the same function in the api test.
 *
 *   stuck_repeats     a reply identical to her previous reply in the same chat
 *   refusals          the fixed minor-safety refusal
 *   fake_photo_text   text claiming a photo/video was sent when no media went out
 *   explicit_rewrites replies rewritten for being too explicit for the user's level (event log)
 *   action_repeats    the *action* line identical to the previous reply's
 *   cut_actions       an action line that ends mid-phrase ("with a slow", "behind my")
 *   facts_per_chat    memory facts per chat the user wrote in during the period
 *   chats_without_name active chats (10+ user messages) where neither memory nor his profile has a name
 */

const TEST_USER_FILTER = `
  AND u.email NOT ILIKE '%@example.com'
  AND u.email NOT ILIKE '%@test.com'
  AND u.email NOT ILIKE 'conativer+%@gmail.com'
  AND u.email <> 'conativer@gmail.com'
`;

const REFUSAL_MARK = 'Nothing involving kids or anyone under 18';
const FIXED_ACTIONS = ['steps back, serious', 'sends a quiet note'];
const FAKE_PHOTO_RE = String.raw`(\[[^\]]*\m(sent|sending|attached)\M[^\]]*\m(photo|pic|picture|video|selfie)|\m(here'?s|here is|sending you|just sent you|i sent you)\s+(a|my|this|another)\s+(little\s+)?(photo|pic|picture|video|selfie|clip))`;
const CUT_ACTION_RE = String.raw`\m(a|an|the|my|your|her|his|their|of|to|with|like|through|across|against|into|onto|behind|and|or|as|that)$`;
const NAME_FACT_RE = String.raw`^user'?s?\s+((real |first )?name\s+is|is\s+(named|called)|goes\s+by)\s`;

// A plain SQL string literal (standard_conforming_strings: backslashes stay as they are).
const lit = (v) => `'${String(v).replace(/'/g, "''")}'`;

async function computeChatQualityReport(pool, { days = 7, conversationIds = null } = {}) {
  const d = Math.min(90, Math.max(1, parseInt(days, 10) || 7));
  const params = [String(d)];
  // Tests pass their own conversations so the numbers are exact; the report covers everyone else.
  let scope = TEST_USER_FILTER;
  if (Array.isArray(conversationIds)) {
    params.push(conversationIds);
    scope = ` AND c.id = ANY($2::uuid[])`;
  }

  const { rows: [m] } = await pool.query(`
    WITH a AS (
      SELECT m.conversation_id, m.content, m.context_text, m.media_url, m.media_pending, m.created_at,
        LAG(m.content) OVER w AS prev_content,
        LAG(m.context_text) OVER w AS prev_action
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      JOIN users u ON u.id = c.user_id
      WHERE m.role = 'assistant'
        AND m.created_at >= NOW() - ($1 || ' days')::INTERVAL - INTERVAL '1 day'
        ${scope}
      WINDOW w AS (PARTITION BY m.conversation_id ORDER BY m.created_at)
    )
    SELECT
      COUNT(*)::int AS assistant_replies,
      COUNT(*) FILTER (WHERE content = prev_content AND position('${REFUSAL_MARK}' in content) = 0)::int AS stuck_repeats,
      COUNT(*) FILTER (WHERE position('${REFUSAL_MARK}' in content) > 0)::int AS refusals,
      COUNT(*) FILTER (WHERE media_url IS NULL AND NOT COALESCE(media_pending, FALSE) AND content ~* ${lit(FAKE_PHOTO_RE)})::int AS fake_photo_text,
      COUNT(*) FILTER (WHERE context_text IS NOT NULL AND context_text = prev_action
        AND lower(context_text) NOT IN (${FIXED_ACTIONS.map(a => `'${a}'`).join(', ')}))::int AS action_repeats,
      COUNT(*) FILTER (WHERE context_text ~* ${lit(CUT_ACTION_RE)})::int AS cut_actions
    FROM a
    WHERE created_at >= NOW() - ($1 || ' days')::INTERVAL
  `, params);

  const { rows: [r] } = Array.isArray(conversationIds)
    ? await pool.query(`
        SELECT COUNT(*)::int AS explicit_rewrites FROM user_events e
        WHERE e.event_type = 'level_explicit_rewrite' AND e.created_at >= NOW() - ($1 || ' days')::INTERVAL
          AND e.user_id IN (SELECT c.user_id FROM conversations c WHERE c.id = ANY($2::uuid[]))`, params)
    : await pool.query(`
        SELECT COUNT(*)::int AS explicit_rewrites FROM user_events e JOIN users u ON u.id = e.user_id
        WHERE e.event_type = 'level_explicit_rewrite' AND e.created_at >= NOW() - ($1 || ' days')::INTERVAL
        ${TEST_USER_FILTER}`, params);

  const { rows: [mem] } = await pool.query(`
    WITH active AS (
      SELECT c.id, c.user_id,
        (SELECT COUNT(*) FROM messages x WHERE x.conversation_id = c.id AND x.role = 'user') AS user_msgs
      FROM conversations c
      JOIN users u ON u.id = c.user_id
      WHERE EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.role = 'user'
                      AND m.created_at >= NOW() - ($1 || ' days')::INTERVAL)
        ${scope}
    ), f AS (
      SELECT a.id, a.user_id, a.user_msgs,
        (SELECT COUNT(*) FROM companion_memories cm WHERE cm.conversation_id = a.id) AS facts,
        EXISTS (SELECT 1 FROM companion_memories cm WHERE cm.conversation_id = a.id AND cm.fact ~* ${lit(NAME_FACT_RE)}) AS has_name_fact,
        EXISTS (SELECT 1 FROM user_profile up WHERE up.user_id = a.user_id AND COALESCE(up.display_name, '') <> '') AS has_profile_name
      FROM active a
    )
    SELECT
      COUNT(*)::int AS active_chats,
      COALESCE(ROUND(AVG(facts), 1), 0)::float AS facts_per_chat,
      COUNT(*) FILTER (WHERE user_msgs >= 10)::int AS long_chats,
      COUNT(*) FILTER (WHERE user_msgs >= 10 AND NOT has_name_fact AND NOT has_profile_name)::int AS chats_without_name
    FROM f
  `, params);

  return {
    days: d,
    assistant_replies: m.assistant_replies,
    stuck_repeats: m.stuck_repeats,
    refusals: m.refusals,
    fake_photo_text: m.fake_photo_text,
    explicit_rewrites: r.explicit_rewrites,
    action_repeats: m.action_repeats,
    cut_actions: m.cut_actions,
    active_chats: mem.active_chats,
    facts_per_chat: Number(mem.facts_per_chat || 0),
    long_chats: mem.long_chats,
    chats_without_name: mem.chats_without_name,
  };
}

module.exports = { computeChatQualityReport };
