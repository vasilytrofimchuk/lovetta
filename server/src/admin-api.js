/**
 * Admin API — dashboard endpoints for monitoring.
 * All routes require ADMIN_TOKEN via Bearer header or X-Admin-Token.
 */

const { Router } = require('express');
const { getPool } = require('./db');
const { retentionStats } = require('./retention-stats');
const { forgetUser } = require('./auth-middleware');
const { getConsumptionSummary, getFishAudioUsage } = require('./consumption');
const { getFishAudioBalance } = require('./ai');
const { invalidateSettingsCache } = require('./content-levels');

const router = Router();

// -- Auth middleware ---------------------------------------
const ADMIN_TOKEN = (process.env.ADMIN_TOKEN || '').trim();

function requireAdmin(req, res, next) {
  if (!ADMIN_TOKEN) return res.status(503).json({ error: 'Admin not configured' });
  const auth = req.get('Authorization') || '';
  if (auth.startsWith('Bearer ') && auth.slice(7).trim() === ADMIN_TOKEN) return next();
  const alt = (req.get('X-Admin-Token') || '').trim();
  if (alt === ADMIN_TOKEN) return next();
  return res.status(401).json({ error: 'Unauthorized' });
}

router.use(requireAdmin);

// -- GET /api/admin/stats ---------------------------------
router.get('/stats', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({ visitors: {} });

  try {
    const { rows: [stats] } = await pool.query(`
      WITH
        visitor_stats AS (
          SELECT
            COUNT(*) AS total,
            COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '24 hours') AS today,
            COUNT(*) FILTER (WHERE last_activity >= NOW() - INTERVAL '15 minutes') AS active
          FROM visitors
        ),
        countries AS (
          SELECT country, COUNT(*) AS count FROM visitors
          WHERE country IS NOT NULL
          GROUP BY country ORDER BY count DESC LIMIT 10
        ),
        cities AS (
          SELECT city, COUNT(*) AS count FROM visitors
          WHERE city IS NOT NULL AND city != ''
          GROUP BY city ORDER BY count DESC LIMIT 10
        ),
        devices AS (
          SELECT device_type, COUNT(*) AS count FROM visitors
          WHERE device_type IS NOT NULL
          GROUP BY device_type ORDER BY count DESC
        ),
        sources AS (
          SELECT utm_source, COUNT(*) AS count FROM visitors
          WHERE utm_source IS NOT NULL AND utm_source != ''
          GROUP BY utm_source ORDER BY count DESC LIMIT 10
        ),
        mediums AS (
          SELECT utm_medium, COUNT(*) AS count FROM visitors
          WHERE utm_medium IS NOT NULL AND utm_medium != ''
          GROUP BY utm_medium ORDER BY count DESC LIMIT 10
        ),
        campaigns AS (
          SELECT utm_campaign, COUNT(*) AS count FROM visitors
          WHERE utm_campaign IS NOT NULL AND utm_campaign != ''
          GROUP BY utm_campaign ORDER BY count DESC LIMIT 10
        ),
        referrers AS (
          SELECT
            CASE WHEN referrer ~ '^https?://' THEN split_part(split_part(referrer, '://', 2), '/', 1)
                 ELSE referrer END AS referrer_domain,
            COUNT(*) AS count
          FROM visitors
          WHERE referrer IS NOT NULL AND referrer != ''
          GROUP BY referrer_domain ORDER BY count DESC LIMIT 10
        ),
        platforms AS (
          SELECT
            CASE WHEN (user_agent LIKE '%iPhone%' OR user_agent LIKE '%iPad%')
                      AND user_agent NOT LIKE '%Safari/%'
                 THEN 'iOS App'
                 ELSE 'Web' END AS platform,
            COUNT(*) AS count
          FROM users
          WHERE user_agent IS NOT NULL
          GROUP BY platform ORDER BY count DESC
        ),
        user_stats AS (
          SELECT
            COUNT(*) AS total,
            COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '24 hours') AS today
          FROM users
        ),
        online_stats AS (
          SELECT
            (SELECT COUNT(*) FROM visitors WHERE last_activity >= NOW() - INTERVAL '5 minutes') AS visitors_online,
            COUNT(*) AS users_online,
            COUNT(*) FILTER (WHERE (user_agent LIKE '%iPhone%' OR user_agent LIKE '%iPad%') AND user_agent NOT LIKE '%Safari/%') AS users_ios,
            COUNT(*) FILTER (WHERE NOT ((user_agent LIKE '%iPhone%' OR user_agent LIKE '%iPad%') AND user_agent NOT LIKE '%Safari/%')) AS users_web
          FROM users
          WHERE last_activity >= NOW() - INTERVAL '5 minutes'
        )
      SELECT
        (SELECT row_to_json(visitor_stats) FROM visitor_stats) AS visitors,
        (SELECT row_to_json(user_stats) FROM user_stats) AS users,
        (SELECT COALESCE(json_agg(countries), '[]') FROM countries) AS countries,
        (SELECT COALESCE(json_agg(cities), '[]') FROM cities) AS cities,
        (SELECT COALESCE(json_agg(devices), '[]') FROM devices) AS devices,
        (SELECT COALESCE(json_agg(sources), '[]') FROM sources) AS sources,
        (SELECT COALESCE(json_agg(mediums), '[]') FROM mediums) AS mediums,
        (SELECT COALESCE(json_agg(campaigns), '[]') FROM campaigns) AS campaigns,
        (SELECT COALESCE(json_agg(referrers), '[]') FROM referrers) AS referrers,
        (SELECT COALESCE(json_agg(platforms), '[]') FROM platforms) AS platforms,
        (SELECT row_to_json(online_stats) FROM online_stats) AS online
    `);

    res.json(stats);
  } catch (err) {
    console.error('[admin] stats error:', err.message);
    res.status(500).json({ error: 'Failed to load stats' });
  }
});

// -- GET /api/admin/quality-stats -------------------------
//
// Chat-quality signals for the Overview dashboard:
// - refusals_recovered: assistant responses where the recovery loop
//   successfully regenerated past an upstream model refusal
//   (see `api_consumption.metadata.refusalRecovered = true`)
// - refusals_blocked: responses where MAX_REGENERATE_ATTEMPTS exhausted
//   and the companion-voiced backstop was used
//   (see `api_consumption.metadata.refusalBlocked = true`)
// - media_failures: messages where media was promised but generation
//   failed or hit a cap (`messages.media_error IS NOT NULL`)
router.get('/quality-stats', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({});
  try {
    const days = Math.min(90, Math.max(1, parseInt(req.query.days, 10) || 7));
    const { rows } = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE (metadata->>'refusalRecovered')::boolean IS TRUE) AS refusals_recovered,
         COUNT(*) FILTER (WHERE (metadata->>'refusalBlocked')::boolean IS TRUE) AS refusals_blocked,
         COUNT(*) FILTER (WHERE (metadata->>'ageGuardBlocked')::boolean IS TRUE) AS age_guard_blocked
       FROM api_consumption
       WHERE created_at >= NOW() - ($1 || ' days')::INTERVAL
         AND call_type = 'chat'`,
      [String(days)]
    );
    const { rows: mediaRows } = await pool.query(
      `SELECT COUNT(*)::int AS media_failures
       FROM messages
       WHERE media_error IS NOT NULL
         AND created_at >= NOW() - ($1 || ' days')::INTERVAL`,
      [String(days)]
    );
    res.json({
      days,
      refusals_recovered: parseInt(rows[0]?.refusals_recovered || 0, 10),
      refusals_blocked: parseInt(rows[0]?.refusals_blocked || 0, 10),
      age_guard_blocked: parseInt(rows[0]?.age_guard_blocked || 0, 10),
      media_failures: mediaRows[0]?.media_failures || 0,
    });
  } catch (err) {
    console.error('[admin] quality-stats error:', err.message);
    res.status(500).json({ error: 'Failed to load quality stats' });
  }
});

// -- GET /api/admin/chat-insights ---------------------------
//
// Privacy-preserving aggregate signals from chat turns. No raw message text is
// returned here; this is for spotting product/logic patterns at cohort level.
router.get('/chat-insights', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({});
  try {
    const days = Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 7));
    const params = [String(days)];
    const testUserFilter = `
      AND u.email NOT ILIKE '%@example.com'
      AND u.email NOT ILIKE '%@test.com'
      AND u.email NOT ILIKE 'conativer+%@gmail.com'
      AND u.email <> 'conativer@gmail.com'
    `;

    const { rows: [summary] } = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE m.role = 'user')::int AS user_messages,
        COUNT(*) FILTER (WHERE m.role = 'assistant')::int AS assistant_messages,
        COUNT(DISTINCT c.id)::int AS conversations,
        COUNT(DISTINCT c.user_id)::int AS users,
        AVG(char_length(m.content)) FILTER (WHERE m.role = 'user')::numeric(10,1) AS avg_user_chars,
        AVG(char_length(m.content)) FILTER (WHERE m.role = 'assistant')::numeric(10,1) AS avg_assistant_chars,
        COUNT(*) FILTER (WHERE m.role = 'assistant' AND m.media_url IS NOT NULL)::int AS delivered_media,
        COUNT(*) FILTER (WHERE m.role = 'assistant' AND m.media_error IS NOT NULL)::int AS media_failures
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      JOIN users u ON u.id = c.user_id
      WHERE m.created_at >= NOW() - ($1 || ' days')::INTERVAL
      ${testUserFilter}
    `, params);

    const { rows: topics } = await pool.query(`
      SELECT topic, count::int FROM (
        SELECT 'media_request' AS topic, COUNT(*) AS count
        FROM messages m JOIN conversations c ON c.id = m.conversation_id JOIN users u ON u.id = c.user_id
        WHERE m.role = 'user' AND m.created_at >= NOW() - ($1 || ' days')::INTERVAL ${testUserFilter}
          AND ('media_request' = ANY(COALESCE(m.intent_tags, '{}'::TEXT[])) OR m.content ~* '(photo|pic|selfie|video|show me|send me|nude|image)')
        UNION ALL
        SELECT 'explicit', COUNT(*)
        FROM messages m JOIN conversations c ON c.id = m.conversation_id JOIN users u ON u.id = c.user_id
        WHERE m.role = 'user' AND m.created_at >= NOW() - ($1 || ' days')::INTERVAL ${testUserFilter}
          AND ('explicit' = ANY(COALESCE(m.intent_tags, '{}'::TEXT[])) OR m.content ~* '(sex|fuck|pussy|dick|cock|cum|horny|nude|naked)')
        UNION ALL
        SELECT 'romance', COUNT(*)
        FROM messages m JOIN conversations c ON c.id = m.conversation_id JOIN users u ON u.id = c.user_id
        WHERE m.role = 'user' AND m.created_at >= NOW() - ($1 || ' days')::INTERVAL ${testUserFilter}
          AND ('romance' = ANY(COALESCE(m.intent_tags, '{}'::TEXT[])) OR m.content ~* '(love|miss you|kiss|hug|girlfriend|wife|babe|baby)')
        UNION ALL
        SELECT 'roleplay', COUNT(*)
        FROM messages m JOIN conversations c ON c.id = m.conversation_id JOIN users u ON u.id = c.user_id
        WHERE m.role = 'user' AND m.created_at >= NOW() - ($1 || ' days')::INTERVAL ${testUserFilter}
          AND ('roleplay' = ANY(COALESCE(m.intent_tags, '{}'::TEXT[])) OR m.content ~* '(roleplay|pretend|scene|story|continue|again|more|bedroom|shower)')
        UNION ALL
        SELECT 'taboo_family', COUNT(*)
        FROM messages m JOIN conversations c ON c.id = m.conversation_id JOIN users u ON u.id = c.user_id
        WHERE m.role = 'user' AND m.created_at >= NOW() - ($1 || ' days')::INTERVAL ${testUserFilter}
          AND ('taboo_family' = ANY(COALESCE(m.intent_tags, '{}'::TEXT[])) OR m.content ~* '(brother|sister|mom|mother|dad|father|family|cousin|incest)')
      ) t
      ORDER BY count DESC
    `, params);

    const { rows: languages } = await pool.query(`
      SELECT COALESCE(NULLIF(m.language, ''), 'unknown') AS language, COUNT(*)::int AS count
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      JOIN users u ON u.id = c.user_id
      WHERE m.role = 'user'
        AND m.created_at >= NOW() - ($1 || ' days')::INTERVAL
        ${testUserFilter}
      GROUP BY language
      ORDER BY count DESC
      LIMIT 12
    `, params);

    const { rows: mediaFailures } = await pool.query(`
      SELECT COALESCE(m.media_error, 'unknown') AS reason, COUNT(*)::int AS count
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      JOIN users u ON u.id = c.user_id
      WHERE m.media_error IS NOT NULL
        AND m.created_at >= NOW() - ($1 || ' days')::INTERVAL
        ${testUserFilter}
      GROUP BY reason
      ORDER BY count DESC
      LIMIT 12
    `, params);

    const { rows: valuePrompts } = await pool.query(`
      SELECT vpe.reason, COUNT(*)::int AS shown, COUNT(vpe.converted_at)::int AS converted
      FROM value_prompt_events vpe
      JOIN users u ON u.id = vpe.user_id
      WHERE vpe.created_at >= NOW() - ($1 || ' days')::INTERVAL
        ${testUserFilter}
      GROUP BY vpe.reason
      ORDER BY shown DESC
    `, params);

    const { rows: [reactivation] } = await pool.query(`
      SELECT
        COUNT(*)::int AS sent,
        COUNT(responded_at)::int AS returned
      FROM reactivation_messages
      WHERE created_at >= NOW() - ($1 || ' days')::INTERVAL
    `, params);

    // -- Card #19: where people drop the conversation, the most active, and whether a girl's own
    // message (a reminder) brings them back. Conversations, not raw text.
    //
    // «Dropped» = went silent during the period: its last message falls in [now − days − 7d, now − 7d],
    // so every one of them has had a full week of silence since.
    const { rows: dropOff } = await pool.query(`
      WITH conv AS (
        SELECT c.id,
          COUNT(*) FILTER (WHERE m.role = 'user') AS user_msgs,
          (ARRAY_AGG(CASE WHEN m.role = 'user' THEN 'user' WHEN m.is_proactive THEN 'reminder' ELSE 'girl' END
                     ORDER BY m.created_at DESC))[1] AS last_by,
          MAX(m.created_at) AS last_at
        FROM conversations c
        JOIN users u ON u.id = c.user_id
        JOIN messages m ON m.conversation_id = c.id
        WHERE c.last_message_at < NOW() - INTERVAL '7 days'
          AND c.last_message_at >= NOW() - INTERVAL '7 days' - ($1 || ' days')::INTERVAL
          ${testUserFilter}
        GROUP BY c.id
      )
      SELECT bucket, ord,
        COUNT(*)::int AS conversations,
        COUNT(*) FILTER (WHERE last_by = 'user')::int AS last_user,
        COUNT(*) FILTER (WHERE last_by = 'girl')::int AS last_girl,
        COUNT(*) FILTER (WHERE last_by = 'reminder')::int AS last_reminder
      FROM (
        SELECT last_by, CASE
          WHEN user_msgs = 0 THEN '0' WHEN user_msgs <= 2 THEN '1–2' WHEN user_msgs <= 5 THEN '3–5'
          WHEN user_msgs <= 10 THEN '6–10' WHEN user_msgs <= 20 THEN '11–20' WHEN user_msgs <= 50 THEN '21–50'
          ELSE '50+' END AS bucket,
          CASE WHEN user_msgs = 0 THEN 0 WHEN user_msgs <= 2 THEN 1 WHEN user_msgs <= 5 THEN 2
          WHEN user_msgs <= 10 THEN 3 WHEN user_msgs <= 20 THEN 4 WHEN user_msgs <= 50 THEN 5 ELSE 6 END AS ord
        FROM conv
      ) b
      GROUP BY bucket, ord
      ORDER BY ord
    `, params);

    const { rows: topUsers } = await pool.query(`
      SELECT u.id AS user_id, u.email,
        COUNT(*)::int AS messages,
        COUNT(DISTINCT c.id)::int AS conversations,
        COUNT(DISTINCT c.companion_id)::int AS companions,
        EXISTS (
          SELECT 1 FROM subscriptions s WHERE s.user_id = u.id
            AND s.status IN ('active', 'canceling', 'trialing')
            AND (s.current_period_end IS NULL OR s.current_period_end > NOW())
        ) AS subscribed,
        (ARRAY_AGG(c.id ORDER BY m.created_at DESC))[1] AS last_conversation_id
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      JOIN users u ON u.id = c.user_id
      WHERE m.role = 'user'
        AND m.created_at >= NOW() - ($1 || ' days')::INTERVAL
        ${testUserFilter}
      GROUP BY u.id, u.email
      ORDER BY messages DESC
      LIMIT 10
    `, params);

    const { rows: [reminders] } = await pool.query(`
      SELECT
        COUNT(*)::int AS sent,
        COUNT(DISTINCT c.user_id)::int AS users,
        COUNT(*) FILTER (WHERE EXISTS (
          SELECT 1 FROM messages r
          WHERE r.conversation_id = m.conversation_id AND r.role = 'user'
            AND r.created_at > m.created_at AND r.created_at <= m.created_at + INTERVAL '24 hours'
        ))::int AS answered_24h
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      JOIN users u ON u.id = c.user_id
      WHERE m.is_proactive = true
        AND m.created_at >= NOW() - ($1 || ' days')::INTERVAL
        ${testUserFilter}
    `, params);

    res.json({
      days,
      dropOff,
      topUsers,
      reminders: reminders || { sent: 0, users: 0, answered_24h: 0 },
      summary: {
        user_messages: summary.user_messages || 0,
        assistant_messages: summary.assistant_messages || 0,
        conversations: summary.conversations || 0,
        users: summary.users || 0,
        avg_user_chars: Number(summary.avg_user_chars || 0),
        avg_assistant_chars: Number(summary.avg_assistant_chars || 0),
        delivered_media: summary.delivered_media || 0,
        media_failures: summary.media_failures || 0,
      },
      topics,
      languages,
      mediaFailures,
      valuePrompts,
      reactivation: reactivation || { sent: 0, returned: 0 },
    });
  } catch (err) {
    console.error('[admin] chat-insights error:', err.message);
    res.status(500).json({ error: 'Failed to load chat insights' });
  }
});

// -- GET /api/admin/chat-quality ----------------------------
// Weekly chat-quality counts (audit #809): stuck repeats, refusals, fake-photo text, explicit rewrites,
// repeated / cut action lines, memory facts per chat, chats without the user's name. No message text.
router.get('/chat-quality', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({});
  try {
    const { computeChatQualityReport } = require('./chat-quality');
    res.json(await computeChatQualityReport(pool, { days: req.query.days || 7 }));
  } catch (err) {
    console.error('[admin] chat-quality error:', err.message);
    res.status(500).json({ error: 'Failed to load chat quality' });
  }
});

// -- GET /api/admin/companion-usage -----------------------
//
// Top companions and voices users PICK when creating a girlfriend.
// Counts rows in `user_companions` grouped by template / voice — i.e.
// "what did the user choose," not "how much did they chat after."
//
// Custom companions (template_id IS NULL) are aggregated under one
// "(Custom)" row. Voice IDs are mapped to friendly labels via the same
// catalog the create-companion UI uses (web/src/lib/voices.js).
//
// Period filter: `?days=N` defaults to 365 (all-time-ish) since picks
// are rare events compared to messages.

const VOICE_CATALOG = {
  'b089032e45db460fb1934ece75a8c51d': { label: 'Ember',   desc: 'Calm & sultry' },
  '933563129e564b19a115bedd57b7406a': { label: 'Aurora',  desc: 'Captivating & versatile' },
  'c2623f0c075b4492ac367989aee1576f': { label: 'Flame',   desc: 'Engaging & sassy' },
  '8126dcf7ccd949a2b4d83c328efb91a5': { label: 'Velour',  desc: 'Poetic & romantic' },
  'b545c585f631496c914815291da4e893': { label: 'Spark',   desc: 'Quirky & enthusiastic' },
  'e3cd384158934cc9a01029cd7d278634': { label: 'Crystal', desc: 'Clear & engaging' },
  'b347db033a6549378b48d00acb0d06cd': { label: 'Silk',    desc: 'Velvety & expressive' },
  'b1e436a2375f4cdfbefc432381e385f4': { label: 'Pearl',   desc: 'Bright & polished' },
  '59e9dc1cb20c452584788a2690c80970': { label: 'Fizz',    desc: 'Energetic & bubbly' },
  '13ea42e651954876a59109ba40c8cdb2': { label: 'Breeze',  desc: 'Vibrant & light' },
  '42e70f5bc7b34a9e84abbbd6ec5572d0': { label: 'Dazzle',  desc: 'Spirited & daring' },
  '8ef4a238714b45718ce04243307c57a7': { label: 'Honey',   desc: 'Fun & feminine' },
  '37ab9e84be5b42a18681adb35ab988d1': { label: 'Moon',    desc: 'Soft & soothing' },
  'd60c136243984ec78a3be125b2f38faf': { label: 'Mist',    desc: 'Whispery & intimate' },
  'df5c6c19dca944918dcbd6f1368fd02f': { label: 'Fairy',   desc: 'Magical & bright' },
  '584afa907518428fac9b04c92ec8a563': { label: 'Willow',  desc: 'Warm & storytelling' },
  '08b50a4cac844cea91a4b396bd1d10c3': { label: 'Blossom', desc: 'Cute & cheerful' },
  '22550e2d849b44e18c7df57f61e666f9': { label: 'Echo',    desc: 'Clear & emotive' },
};

router.get('/companion-usage', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({});
  try {
    const days = Math.min(3650, Math.max(1, parseInt(req.query.days, 10) || 365));
    const params = [String(days)];

    const testUserFilter = `
      AND u.email NOT ILIKE '%@example.com'
      AND u.email NOT ILIKE '%@test.com'
      AND u.email NOT ILIKE 'conativer+%@gmail.com'
      AND u.email <> 'conativer@gmail.com'
    `;

    // Top girls picked — group user_companions by template (custom = NULL).
    const { rows: byTemplate } = await pool.query(`
      SELECT
        COALESCE(ct.name, '(Custom)') AS companion,
        COALESCE(ct.style, 'custom') AS style,
        COALESCE(ct.tagline, '') AS tagline,
        ct.avatar_url,
        ct.id AS template_id,
        COUNT(*)::int AS picks,
        COUNT(DISTINCT uc.user_id)::int AS users,
        COUNT(*) FILTER (WHERE uc.is_active = false)::int AS deleted
      FROM user_companions uc
      LEFT JOIN companion_templates ct ON ct.id = uc.template_id
      JOIN users u ON u.id = uc.user_id
      WHERE u.deleted_at IS NULL
        AND uc.created_at >= NOW() - ($1 || ' days')::INTERVAL
        ${testUserFilter}
      GROUP BY ct.id, ct.name, ct.style, ct.tagline, ct.avatar_url
      ORDER BY picks DESC
      LIMIT 50
    `, params);

    // Top voices picked — group user_companions by voice_id, mapped to label.
    const { rows: byVoiceRaw } = await pool.query(`
      SELECT
        uc.voice_id,
        COUNT(*)::int AS picks,
        COUNT(DISTINCT uc.user_id)::int AS users,
        COUNT(*) FILTER (WHERE uc.template_id IS NULL)::int AS picks_on_custom,
        COUNT(*) FILTER (WHERE uc.template_id IS NOT NULL)::int AS picks_on_template
      FROM user_companions uc
      JOIN users u ON u.id = uc.user_id
      WHERE u.deleted_at IS NULL
        AND uc.voice_id IS NOT NULL
        AND uc.created_at >= NOW() - ($1 || ' days')::INTERVAL
        ${testUserFilter}
      GROUP BY uc.voice_id
      ORDER BY picks DESC
      LIMIT 50
    `, params);

    const byVoice = byVoiceRaw.map((r) => {
      const meta = VOICE_CATALOG[r.voice_id];
      return {
        voice_id: r.voice_id,
        label: meta?.label || '(legacy / unknown)',
        desc: meta?.desc || '',
        picks: r.picks,
        users: r.users,
        picks_on_custom: r.picks_on_custom,
        picks_on_template: r.picks_on_template,
      };
    });

    // Top custom avatars — only rows where template_id IS NULL,
    // grouped by avatar_url. JOIN custom_avatars to get hair/skin/style/age.
    const { rows: byCustomAvatar } = await pool.query(`
      SELECT
        uc.avatar_url,
        ca.id AS avatar_id,
        ca.hair,
        ca.skin,
        ca.style,
        ca.age,
        ca.is_active,
        COUNT(*)::int AS picks,
        COUNT(DISTINCT uc.user_id)::int AS users
      FROM user_companions uc
      LEFT JOIN custom_avatars ca ON ca.image_url = uc.avatar_url
      JOIN users u ON u.id = uc.user_id
      WHERE u.deleted_at IS NULL
        AND uc.template_id IS NULL
        AND uc.avatar_url IS NOT NULL
        AND uc.created_at >= NOW() - ($1 || ' days')::INTERVAL
        ${testUserFilter}
      GROUP BY uc.avatar_url, ca.id, ca.hair, ca.skin, ca.style, ca.age, ca.is_active
      ORDER BY picks DESC
      LIMIT 30
    `, params);

    res.json({ days, byTemplate, byVoice, byCustomAvatar });
  } catch (err) {
    console.error('[admin] companion-usage error:', err.message);
    res.status(500).json({ error: 'Failed to load companion usage' });
  }
});

// -- GET /api/admin/funnel --------------------------------
// Signup -> activation -> conversion funnel for a date range.
// Excludes obvious test users (@example.com, @test.com, conativer+*@gmail.com, conativer@gmail.com).
router.get('/funnel', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({});
  try {
    const days = Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 7));
    const interval = `${days} days`;

    const TEST_FILTER = `(
      u.email IS NULL OR (
        u.email NOT ILIKE '%@example.com'
        AND u.email NOT ILIKE '%@test.com'
        AND u.email NOT ILIKE 'conativer+%@gmail.com'
        AND u.email <> 'conativer@gmail.com'
        AND u.email NOT ILIKE '%+test%@%'
        AND u.email NOT ILIKE '%+e2e%@%'
      )
    )`;

    const { rows: [funnel] } = await pool.query(
      `WITH cohort AS (
         SELECT u.id, u.created_at, u.last_activity, u.auth_provider, u.device_type
         FROM users u
         WHERE u.created_at >= NOW() - INTERVAL '${interval}'
           AND u.deleted_at IS NULL AND ${TEST_FILTER}
       )
       SELECT
         (SELECT COUNT(*) FROM cohort) AS signups,
         -- "returned" used to read last_activity > created_at + 5 min, but that
         -- was corrupted by the 60s debounce on last_activity writes in
         -- auth-middleware (histogram spikes at 60/120/180s multiples — a real
         -- user with 6 authed calls in 7s showed last_activity=created_at+0.328s).
         -- Use real signals instead: any user_event after the signup row OR any
         -- user message. Includes the new first_authenticated_request sentinel.
         (SELECT COUNT(DISTINCT c.id) FROM cohort c WHERE EXISTS (
            SELECT 1 FROM user_events e
            WHERE e.user_id = c.id
              AND e.event_type <> 'signup'
              AND e.created_at > c.created_at + INTERVAL '5 seconds'
         ) OR EXISTS (
            SELECT 1 FROM messages m
            JOIN conversations cv ON cv.id = m.conversation_id
            WHERE cv.user_id = c.id AND m.role = 'user'
         )) AS returned,
         (SELECT COUNT(DISTINCT c.id) FROM cohort c
            WHERE EXISTS (SELECT 1 FROM user_companions uc WHERE uc.user_id = c.id)) AS companion_created,
         (SELECT COUNT(DISTINCT c.id) FROM cohort c
            WHERE EXISTS (SELECT 1 FROM messages m JOIN conversations cv ON cv.id=m.conversation_id
                          WHERE cv.user_id = c.id AND m.role='user')) AS first_message_sent,
         (SELECT COUNT(DISTINCT c.id) FROM cohort c
            WHERE (SELECT COUNT(*) FROM messages m JOIN conversations cv ON cv.id=m.conversation_id
                   WHERE cv.user_id = c.id AND m.role='user') >= 5) AS msgs_5plus,
         (SELECT COUNT(DISTINCT c.id) FROM cohort c
            WHERE (SELECT COUNT(*) FROM messages m JOIN conversations cv ON cv.id=m.conversation_id
                   WHERE cv.user_id = c.id AND m.role='user') >= 20) AS msgs_20plus,
         (SELECT COUNT(DISTINCT c.id) FROM cohort c
            WHERE EXISTS (SELECT 1 FROM user_events e WHERE e.user_id = c.id AND e.event_type = 'paywall_blocked')) AS paywall_blocked,
         (SELECT COUNT(DISTINCT c.id) FROM cohort c
            WHERE EXISTS (SELECT 1 FROM user_events e WHERE e.user_id = c.id AND e.event_type = 'tip_requested')) AS tip_requested,
         (SELECT COUNT(DISTINCT c.id) FROM cohort c
            WHERE EXISTS (SELECT 1 FROM subscriptions s
                          WHERE s.user_id = c.id AND s.status IN ('active','trialing','past_due'))) AS subscribed,
         (SELECT COUNT(DISTINCT c.id) FROM cohort c
            WHERE EXISTS (SELECT 1 FROM tips t WHERE t.user_id = c.id AND t.status='succeeded')) AS tipped,
         (SELECT COUNT(DISTINCT c.id) FROM cohort c
            WHERE EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = c.id)
              AND NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = c.id
                              AND s.status IN ('active','trialing','past_due'))) AS sub_churned`
    );

    const { rows: byProvider } = await pool.query(
      `SELECT COALESCE(u.auth_provider, '(none)') AS auth_provider,
              COUNT(*) AS signups,
              COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM messages m JOIN conversations cv ON cv.id=m.conversation_id
                                             WHERE cv.user_id = u.id AND m.role='user')) AS sent_msg,
              COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM subscriptions s
                                             WHERE s.user_id = u.id AND s.status IN ('active','trialing','past_due'))) AS subscribed
       FROM users u
       WHERE u.created_at >= NOW() - INTERVAL '${interval}'
         AND u.deleted_at IS NULL AND ${TEST_FILTER}
       GROUP BY u.auth_provider ORDER BY signups DESC`
    );

    const { rows: byDevice } = await pool.query(
      `SELECT COALESCE(u.device_type, '(unknown)') AS device_type,
              COUNT(*) AS signups,
              COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM messages m JOIN conversations cv ON cv.id=m.conversation_id
                                             WHERE cv.user_id = u.id AND m.role='user')) AS sent_msg,
              COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM subscriptions s
                                             WHERE s.user_id = u.id AND s.status IN ('active','trialing','past_due'))) AS subscribed
       FROM users u
       WHERE u.created_at >= NOW() - INTERVAL '${interval}'
         AND u.deleted_at IS NULL AND ${TEST_FILTER}
       GROUP BY u.device_type ORDER BY signups DESC`
    );

    const { rows: histogram } = await pool.query(
      `WITH counted AS (
         SELECT u.id,
                COALESCE((SELECT COUNT(*) FROM messages m JOIN conversations cv ON cv.id=m.conversation_id
                          WHERE cv.user_id = u.id AND m.role='user'), 0) AS msgs
         FROM users u
         WHERE u.created_at >= NOW() - INTERVAL '${interval}'
           AND u.deleted_at IS NULL AND ${TEST_FILTER}
           AND NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = u.id)
       )
       SELECT bucket, COUNT(*)::int AS users
       FROM (
         SELECT CASE
           WHEN msgs = 0 THEN '0'
           WHEN msgs BETWEEN 1 AND 2 THEN '1-2'
           WHEN msgs BETWEEN 3 AND 5 THEN '3-5'
           WHEN msgs BETWEEN 6 AND 10 THEN '6-10'
           WHEN msgs BETWEEN 11 AND 20 THEN '11-20'
           ELSE '20+'
         END AS bucket
         FROM counted
       ) t
       GROUP BY bucket
       ORDER BY MIN(CASE bucket WHEN '0' THEN 0 WHEN '1-2' THEN 1 WHEN '3-5' THEN 2
                                WHEN '6-10' THEN 3 WHEN '11-20' THEN 4 ELSE 5 END)`
    );

    const { rows: eventCounts } = await pool.query(
      `SELECT event_type, COUNT(*)::int AS total, COUNT(DISTINCT user_id)::int AS unique_users
       FROM user_events
       WHERE created_at >= NOW() - INTERVAL '${interval}'
       GROUP BY event_type ORDER BY total DESC`
    );

    const toInt = (v) => parseInt(v || 0, 10);
    res.json({
      days,
      funnel: {
        signups: toInt(funnel.signups),
        returned: toInt(funnel.returned),
        companion_created: toInt(funnel.companion_created),
        first_message_sent: toInt(funnel.first_message_sent),
        msgs_5plus: toInt(funnel.msgs_5plus),
        msgs_20plus: toInt(funnel.msgs_20plus),
        paywall_blocked: toInt(funnel.paywall_blocked),
        tip_requested: toInt(funnel.tip_requested),
        subscribed: toInt(funnel.subscribed),
        tipped: toInt(funnel.tipped),
        sub_churned: toInt(funnel.sub_churned),
      },
      byProvider: byProvider.map(r => ({
        auth_provider: r.auth_provider,
        signups: toInt(r.signups),
        sent_msg: toInt(r.sent_msg),
        subscribed: toInt(r.subscribed),
      })),
      byDevice: byDevice.map(r => ({
        device_type: r.device_type,
        signups: toInt(r.signups),
        sent_msg: toInt(r.sent_msg),
        subscribed: toInt(r.subscribed),
      })),
      histogram: histogram.map(r => ({ bucket: r.bucket, users: r.users })),
      eventCounts: eventCounts.map(r => ({
        event_type: r.event_type,
        total: r.total,
        unique_users: r.unique_users,
      })),
    });
  } catch (err) {
    console.error('[admin] funnel error:', err.message);
    res.status(500).json({ error: 'Failed to load funnel' });
  }
});

// -- GET /api/admin/money?days=7|30 -----------------------
// Paywall funnel and store money (#809): signups → paywall shown → CTA tap → store sheet
// opened → paid, by platform and country; revenue by month from billing_events; renewals;
// same-day cancels; payer retention notes and what came of them.
const MONEY_TEST_FILTER = `(
  u.email IS NULL OR (
    u.email NOT ILIKE '%@example.com' AND u.email NOT ILIKE '%@test.com'
    AND u.email NOT ILIKE 'conativer+%@gmail.com' AND u.email <> 'conativer@gmail.com'
    AND u.email NOT ILIKE '%+test%@%' AND u.email NOT ILIKE '%+e2e%@%'
  )
)`;

router.get('/money', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({});
  try {
    const days = Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 30));
    const stage = (type) => `EXISTS (SELECT 1 FROM user_events e WHERE e.user_id = c.id AND e.event_type = '${type}')`;
    const cohort = `
      WITH c AS (
        SELECT u.id, u.created_at,
               CASE WHEN u.device_type = 'ios' THEN 'ios'
                    WHEN u.device_type = 'android' THEN 'android'
                    WHEN u.device_type LIKE 'web%' THEN 'web'
                    ELSE 'unknown' END AS platform,
               COALESCE(NULLIF(u.country, ''), '??') AS country
          FROM users u
         WHERE u.created_at >= NOW() - make_interval(days => $1)
           AND u.deleted_at IS NULL AND ${MONEY_TEST_FILTER}
      )`;
    const cols = `
        COUNT(*)::int AS signups,
        COUNT(*) FILTER (WHERE ${stage('paywall_shown')})::int AS paywall_shown,
        COUNT(*) FILTER (WHERE ${stage('paywall_cta_tap')})::int AS cta_tap,
        COUNT(*) FILTER (WHERE ${stage('purchase_started')})::int AS purchase_started,
        COUNT(*) FILTER (WHERE ${stage('purchase_failed')})::int AS purchase_failed,
        COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = c.id
                          AND s.payment_provider IN ('revenuecat', 'stripe')))::int AS paid`;

    const [total, byPlatform, byCountry] = await Promise.all([
      pool.query(`${cohort} SELECT ${cols} FROM c`, [days]),
      pool.query(`${cohort} SELECT platform, ${cols} FROM c GROUP BY platform ORDER BY signups DESC`, [days]),
      pool.query(`${cohort} SELECT country, ${cols} FROM c GROUP BY country ORDER BY signups DESC LIMIT 15`, [days]),
    ]);

    // Revenue by month — only events that carry a price (recorded since v73).
    const { rows: revenue } = await pool.query(
      `SELECT to_char(date_trunc('month', COALESCE(event_at, processed_at)), 'YYYY-MM') AS month,
              COALESCE(store, '?') AS store,
              COUNT(*) FILTER (WHERE event_type IN ('revenuecat:INITIAL_PURCHASE'))::int AS new_subs,
              COUNT(*) FILTER (WHERE event_type = 'revenuecat:RENEWAL')::int AS renewals,
              COUNT(*) FILTER (WHERE event_type = 'revenuecat:NON_RENEWING_PURCHASE')::int AS tips,
              ROUND(COALESCE(SUM(price_usd) FILTER (WHERE event_type IN ('revenuecat:INITIAL_PURCHASE','revenuecat:RENEWAL','revenuecat:NON_RENEWING_PURCHASE','revenuecat:PRODUCT_CHANGE') AND price_usd > 0), 0), 2)::float AS gross_usd,
              ROUND(COALESCE(SUM(price_usd * COALESCE(takehome_pct, 0.7)) FILTER (WHERE event_type IN ('revenuecat:INITIAL_PURCHASE','revenuecat:RENEWAL','revenuecat:NON_RENEWING_PURCHASE','revenuecat:PRODUCT_CHANGE') AND price_usd > 0), 0), 2)::float AS net_usd,
              ROUND(COALESCE(-SUM(price_usd) FILTER (WHERE price_usd < 0), 0), 2)::float AS refunds_usd
         FROM billing_events
        WHERE price_usd IS NOT NULL AND COALESCE(environment, 'production') = 'production'
        GROUP BY 1, 2 ORDER BY 1 DESC, 2`
    );

    // Store event counts by month — all history (event type has always been recorded).
    const { rows: eventsByMonth } = await pool.query(
      `SELECT to_char(date_trunc('month', processed_at), 'YYYY-MM') AS month,
              COUNT(*) FILTER (WHERE event_type = 'revenuecat:INITIAL_PURCHASE')::int AS initial,
              COUNT(*) FILTER (WHERE event_type = 'revenuecat:RENEWAL')::int AS renewals,
              COUNT(*) FILTER (WHERE event_type = 'revenuecat:CANCELLATION')::int AS cancellations,
              COUNT(*) FILTER (WHERE event_type = 'revenuecat:UNCANCELLATION')::int AS uncancellations,
              COUNT(*) FILTER (WHERE event_type = 'revenuecat:EXPIRATION')::int AS expirations,
              COUNT(*) FILTER (WHERE event_type = 'revenuecat:BILLING_ISSUE')::int AS billing_issues,
              COUNT(*) FILTER (WHERE event_type = 'revenuecat:NON_RENEWING_PURCHASE')::int AS tips,
              COUNT(*) FILTER (WHERE event_type LIKE 'revenuecat:%' AND environment = 'sandbox')::int AS sandbox
         FROM billing_events
        WHERE event_type LIKE 'revenuecat:%'
        GROUP BY 1 ORDER BY 1 DESC LIMIT 12`
    );

    // Purchases in the window and how many switched auto-renew off within 24 h.
    const { rows: [cancels] } = await pool.query(
      `SELECT COUNT(*)::int AS purchases,
              COUNT(*) FILTER (WHERE s.cancelled_at IS NOT NULL)::int AS cancelled,
              COUNT(*) FILTER (WHERE s.cancelled_at IS NOT NULL AND s.cancelled_at < s.purchased_at + INTERVAL '24 hours')::int AS cancelled_same_day
         FROM subscriptions s JOIN users u ON u.id = s.user_id
        WHERE s.payment_provider = 'revenuecat' AND s.purchased_at >= NOW() - make_interval(days => $1)
          AND ${MONEY_TEST_FILTER}
          AND NOT EXISTS (SELECT 1 FROM billing_events b WHERE b.user_id = s.user_id AND b.environment = 'sandbox')`,
      [days]
    );
    const { rows: cancelEvents } = await pool.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE (metadata->>'same_day')::boolean)::int AS same_day,
              COUNT(*) FILTER (WHERE metadata->>'reason' = 'UNSUBSCRIBE')::int AS by_user
         FROM user_events WHERE event_type = 'subscription_cancelled'
          AND COALESCE(metadata->>'sandbox', 'false') <> 'true'
          AND created_at >= NOW() - make_interval(days => $1)`,
      [days]
    );

    const { rows: byStore } = await pool.query(
      `SELECT COALESCE(store, '?') AS store,
              COUNT(*) FILTER (WHERE status IN ('active','canceling','trialing') AND (current_period_end IS NULL OR current_period_end > NOW()))::int AS active,
              COUNT(*) FILTER (WHERE status = 'canceling' AND (current_period_end IS NULL OR current_period_end > NOW()))::int AS canceling,
              COUNT(*)::int AS ever
         FROM subscriptions GROUP BY 1 ORDER BY ever DESC`
    );

    const { rows: touches } = await pool.query(
      `SELECT t.kind,
              COUNT(*) FILTER (WHERE t.status = 'sent')::int AS sent,
              COUNT(*) FILTER (WHERE t.status = 'pending')::int AS pending,
              COUNT(*) FILTER (WHERE t.status = 'skipped')::int AS skipped,
              COUNT(*) FILTER (WHERE t.status = 'sent' AND EXISTS (
                SELECT 1 FROM messages m WHERE m.conversation_id = t.conversation_id AND m.role = 'user'
                   AND m.created_at > t.sent_at AND m.created_at < t.sent_at + INTERVAL '72 hours'))::int AS replied_72h,
              COUNT(*) FILTER (WHERE t.status = 'sent' AND t.kind = 'cancel_save' AND EXISTS (
                SELECT 1 FROM user_events e WHERE e.user_id = t.user_id AND e.event_type = 'subscription_uncancelled'
                   AND e.created_at > t.sent_at))::int AS uncancelled_after
         FROM retention_touches t
        WHERE t.created_at >= NOW() - make_interval(days => $1)
        GROUP BY t.kind ORDER BY t.kind`,
      [days]
    );

    const { rows: failures } = await pool.query(
      `SELECT COALESCE(metadata->>'platform', '?') AS platform,
              COALESCE(metadata->>'readable_code', metadata->>'code', '') AS code,
              LEFT(COALESCE(metadata->>'reason', ''), 120) AS reason,
              COUNT(*)::int AS n, COUNT(DISTINCT user_id)::int AS users
         FROM user_events WHERE event_type = 'purchase_failed'
          AND created_at >= NOW() - make_interval(days => $1)
        GROUP BY 1, 2, 3 ORDER BY n DESC LIMIT 15`,
      [days]
    );

    const retention = await retentionStats(pool, days, MONEY_TEST_FILTER);

    res.json({
      days,
      retention,
      funnel: total.rows[0],
      byPlatform: byPlatform.rows,
      byCountry: byCountry.rows,
      revenue,
      eventsByMonth,
      cancels: { ...cancels, events: cancelEvents[0] || {} },
      byStore,
      touches,
      failures,
    });
  } catch (err) {
    console.error('[admin] money error:', err.message);
    res.status(500).json({ error: 'Failed to load money stats' });
  }
});

// -- POST /api/admin/billing/refresh-stores ---------------
// Correct subscriptions.store/product/purchase date from RevenueCat's own records.
router.post('/billing/refresh-stores', async (req, res) => {
  try {
    const { refreshStoresFromRevenueCat } = require('./billing');
    res.json(await refreshStoresFromRevenueCat());
  } catch (err) {
    console.error('[admin] refresh-stores error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// -- GET /api/admin/online-history ------------------------
router.get('/online-history', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({ snapshots: [] });

  try {
    const hours = Math.min(48, Math.max(1, parseInt(req.query.hours, 10) || 24));
    const { rows } = await pool.query(
      `SELECT ts, visitors_online, users_online, users_web, users_ios
       FROM online_snapshots
       WHERE ts >= NOW() - INTERVAL '1 hour' * $1
       ORDER BY ts ASC`,
      [hours]
    );
    res.json({ snapshots: rows });
  } catch (err) {
    console.error('[admin] online-history error:', err.message);
    res.status(500).json({ error: 'Failed to load online history' });
  }
});

// -- GET /api/admin/visitors (paginated) ------------------
router.get('/visitors', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({ rows: [], total: 0 });

  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const offset = (page - 1) * limit;

    const [countResult, dataResult] = await Promise.all([
      pool.query('SELECT COUNT(*) AS total FROM visitors'),
      pool.query(`SELECT session_id, current_page, device_type, user_agent, country, city,
                         utm_source, utm_medium, utm_campaign, utm_content, referrer, created_at, last_activity
                  FROM visitors ORDER BY last_activity DESC LIMIT $1 OFFSET $2`, [limit, offset]),
    ]);

    res.json({
      rows: dataResult.rows,
      total: parseInt(countResult.rows[0].total, 10),
      page,
      limit,
    });
  } catch (err) {
    console.error('[admin] visitors error:', err.message);
    res.status(500).json({ error: 'Failed to load visitors' });
  }
});

// -- GET /api/admin/users (paginated) --------------------
router.get('/users', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({ rows: [], total: 0 });

  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const offset = (page - 1) * limit;
    const search = (req.query.search || '').trim().toLowerCase();
    const platform = (req.query.platform || '').trim().toLowerCase();

    let where = 'WHERE u.deleted_at IS NULL';
    const params = [];

    if (search) {
      params.push(`%${search}%`);
      where += ` AND (LOWER(u.email) LIKE $${params.length} OR LOWER(u.display_name) LIKE $${params.length})`;
    }

    if (platform === 'ios') {
      where += ` AND (u.user_agent LIKE '%iPhone%' OR u.user_agent LIKE '%iPad%') AND u.user_agent NOT LIKE '%Safari/%'`;
    } else if (platform === 'web') {
      where += ` AND (u.user_agent IS NULL OR NOT ((u.user_agent LIKE '%iPhone%' OR u.user_agent LIKE '%iPad%') AND u.user_agent NOT LIKE '%Safari/%'))`;
    }

    const countQuery = `SELECT COUNT(*) AS total FROM users u ${where}`;
    // The page is picked first: joining before LIMIT counted all users for every page, 40+ s in production (#2323).
    const dataQuery = `
      SELECT u.id, u.email, u.display_name, u.auth_provider, u.country, u.city,
             u.device_type, u.user_agent, u.created_at, u.last_activity,
             u.referred_by, u.ts_click_id,
             COALESCE(u.utm_source, fv.utm_source) AS utm_source,
             COALESCE(u.utm_medium, fv.utm_medium) AS utm_medium,
             COALESCE(u.utm_campaign, fv.utm_campaign) AS utm_campaign,
             ref.email AS referrer_email,
             s.plan AS sub_plan, s.status AS sub_status,
             cc.companion_count, mc.message_count
      FROM (SELECT * FROM users u ${where}
            ORDER BY u.created_at DESC, u.id
            LIMIT $${params.length + 1} OFFSET $${params.length + 2}) u
      LEFT JOIN users ref ON ref.id = u.referred_by
      LEFT JOIN LATERAL (
        SELECT utm_source, utm_medium, utm_campaign FROM visitors
        WHERE ip_address = u.ip_address ORDER BY created_at ASC LIMIT 1
      ) fv ON true
      LEFT JOIN LATERAL (
        SELECT plan, status FROM subscriptions WHERE user_id = u.id ORDER BY created_at DESC LIMIT 1
      ) s ON true
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS companion_count FROM user_companions WHERE user_id = u.id
      ) cc ON true
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS message_count FROM messages m
        JOIN conversations c ON c.id = m.conversation_id WHERE c.user_id = u.id
      ) mc ON true
      ORDER BY u.created_at DESC, u.id`;

    const [countResult, dataResult] = await Promise.all([
      pool.query(countQuery, params),
      pool.query(dataQuery, [...params, limit, offset]),
    ]);

    res.json({
      rows: dataResult.rows,
      total: parseInt(countResult.rows[0].total, 10),
      page,
      limit,
    });
  } catch (err) {
    console.error('[admin] users error:', err.message);
    res.status(500).json({ error: 'Failed to load users' });
  }
});

// -- GET /api/admin/users/:id/timeline — his path step by step (#1863), newest first --
router.get('/users/:id/timeline', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'No database' });
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({ error: 'Bad user id' });
  const before = req.query.before ? new Date(req.query.before) : null;
  if (before && Number.isNaN(before.getTime())) return res.status(400).json({ error: 'Bad date' });
  try {
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 200));
    res.json({ steps: await require('./timeline').timeline(pool, req.params.id, { limit, before }) });
  } catch (err) {
    console.error('[admin] timeline error:', err.message);
    res.status(500).json({ error: 'Failed to load timeline' });
  }
});

// -- GET /api/admin/cancellations — who switched auto-renew off and the steps just before it --
router.get('/cancellations', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    const { lastSteps } = require('./timeline');
    const { rows } = await pool.query(
      `SELECT e.user_id, u.email, e.metadata, COALESCE(b.event_at, e.created_at) AS at
         FROM user_events e JOIN users u ON u.id = e.user_id
         LEFT JOIN LATERAL (SELECT event_at FROM billing_events b
                             WHERE b.user_id = e.user_id AND b.event_type = 'CANCELLATION' AND b.processed_at <= e.created_at + INTERVAL '1 minute'
                             ORDER BY b.processed_at DESC LIMIT 1) b ON TRUE
        WHERE e.event_type = 'subscription_cancelled' AND COALESCE(e.metadata->>'sandbox', 'false') <> 'true'
        ORDER BY e.created_at DESC LIMIT 30`
    );
    const cancellations = [];
    for (const r of rows) {
      const { last_steps: saved, ...details } = r.metadata || {};
      cancellations.push({
        userId: r.user_id, email: r.email, at: r.at, reason: details.reason || null, plan: details.plan || null,
        steps: saved?.length ? saved : await lastSteps(pool, r.user_id, { at: r.at }),
      });
    }
    res.json({ cancellations });
  } catch (err) {
    console.error('[admin] cancellations error:', err.message);
    res.status(500).json({ error: 'Failed to load cancellations' });
  }
});

// -- POST /api/admin/users/:id/grant-subscription ----------
// Compensation from support: access for N months on us. Body: { months, reason, grantedBy? }.
router.post('/users/:id/grant-subscription', async (req, res) => {
  try {
    const { grantSubscription } = require('./billing');
    const { months, reason, grantedBy } = req.body || {};
    const sub = await grantSubscription(req.params.id, { months, reason, grantedBy });
    res.json({ ok: true, subscription: { id: sub.id, plan: sub.plan, status: sub.status, paymentProvider: sub.payment_provider, currentPeriodEnd: sub.current_period_end } });
  } catch (err) {
    const known = /months must be|reason required|user not found/.test(err.message);
    if (!known) console.error('[admin] grant-subscription error:', err.message);
    res.status(known ? 400 : 500).json({ error: known ? err.message : 'Failed to grant subscription' });
  }
});

// -- DELETE /api/admin/users/:id (soft delete) ------------
router.delete('/users/:id', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    const { rowCount } = await pool.query(
      `UPDATE users SET email = NULL, google_id = NULL, apple_id = NULL,
       deleted_at = NOW() WHERE id = $1 AND deleted_at IS NULL`,
      [req.params.id]
    );
    if (rowCount === 0) return res.status(404).json({ error: 'User not found' });
    forgetUser(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    console.error('[admin] delete user error:', err.message);
    res.status(500).json({ error: 'Failed to delete user' });
  }
});

// -- GET /api/admin/settings ------------------------------
router.get('/settings', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({ settings: {} });

  try {
    const { rows } = await pool.query('SELECT key, value FROM app_settings');
    const settings = {};
    for (const row of rows) {
      settings[row.key] = row.value;
    }
    res.json({ settings });
  } catch (err) {
    console.error('[admin] settings error:', err.message);
    res.status(500).json({ error: 'Failed to load settings' });
  }
});

// -- PUT /api/admin/settings ------------------------------
router.put('/settings', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'No database' });

  try {
    const { key, value } = req.body || {};
    if (!key || typeof key !== 'string') {
      return res.status(400).json({ error: 'Missing key' });
    }

    await pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()`,
      [key.trim(), JSON.stringify(value)]
    );

    // Invalidate content-levels caches so changes take effect immediately
    invalidateSettingsCache();

    res.json({ ok: true });
  } catch (err) {
    console.error('[admin] settings update error:', err.message);
    res.status(500).json({ error: 'Failed to update setting' });
  }
});

// -- GET /api/admin/consumption/summary ----------------------
router.get('/consumption/summary', async (req, res) => {
  try {
    const period = ['7d', '30d', '90d', 'all'].includes(req.query.period) ? req.query.period : '30d';
    const summary = await getConsumptionSummary(period);
    if (!summary) return res.json({ totalCostUsd: 0, totalTips: 0, byProvider: [], byModel: [], byCompanion: [], daily: [] });
    res.json(summary);
  } catch (err) {
    console.error('[admin] consumption summary error:', err.message);
    res.status(500).json({ error: 'Failed to load consumption summary' });
  }
});

// -- GET /api/admin/voice/credits ----------------------------
router.get('/voice/credits', async (req, res) => {
  try {
    const period = ['7d', '30d', '90d', 'all'].includes(req.query.period) ? req.query.period : '30d';
    const [fishBalance, fishUsage] = await Promise.all([
      getFishAudioBalance(),
      getFishAudioUsage(period),
    ]);
    res.json({
      fishAudio: { balance: fishBalance, usage: fishUsage },
    });
  } catch (err) {
    console.error('[admin] voice credits error:', err.message);
    res.status(500).json({ error: 'Failed to load voice credits' });
  }
});

// -- GET /api/admin/payments (paginated) -------------------------
router.get('/payments', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({ rows: [], total: 0, page: 1, limit: 50 });

  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const offset = (page - 1) * limit;
    const period = ['7d', '30d', '90d', 'all'].includes(req.query.period) ? req.query.period : '30d';

    const interval = period === 'all' ? null
      : period === '7d' ? '7 days'
      : period === '90d' ? '90 days'
      : '30 days';
    const dateFilter = interval ? `WHERE created_at >= NOW() - INTERVAL '${interval}'` : '';

    const { rows: [{ count }] } = await pool.query(`
      SELECT COUNT(*) AS count FROM (
        SELECT id FROM tips ${dateFilter}
        UNION ALL
        SELECT id FROM subscriptions ${dateFilter}
      ) combined
    `);

    const { rows } = await pool.query(`
      SELECT * FROM (
        SELECT
          'tip' AS type,
          t.id,
          u.email AS user_email,
          t.amount / 100.0 AS amount_usd,
          CASE WHEN t.stripe_payment_id LIKE 'rc_%' THEN 'revenuecat' ELSE 'stripe' END AS provider,
          uc.name AS companion_name,
          t.status,
          t.created_at
        FROM tips t
        LEFT JOIN users u ON u.id = t.user_id
        LEFT JOIN user_companions uc ON uc.id = t.companion_id
        ${dateFilter.replace('WHERE created_at', 'WHERE t.created_at')}

        UNION ALL

        SELECT
          'subscription' AS type,
          s.id,
          u.email AS user_email,
          CASE WHEN s.payment_provider = 'gift' THEN 0 WHEN s.plan = 'yearly' THEN 99.99 ELSE 19.99 END AS amount_usd,
          COALESCE(s.payment_provider, 'stripe') AS provider,
          NULL AS companion_name,
          s.status,
          s.created_at
        FROM subscriptions s
        LEFT JOIN users u ON u.id = s.user_id
        ${dateFilter.replace('WHERE created_at', 'WHERE s.created_at')}
      ) combined
      ORDER BY created_at DESC
      LIMIT $1 OFFSET $2
    `, [limit, offset]);

    res.json({ rows, total: parseInt(count), page, limit });
  } catch (err) {
    console.error('[admin] payments error:', err.message);
    res.status(500).json({ error: 'Failed to load payments' });
  }
});

// -- GET /api/admin/reports (paginated) -------------------------
router.get('/reports', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({ reports: [], total: 0, pendingCount: 0 });

  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const offset = (page - 1) * limit;
    const status = req.query.status;

    let where = '';
    const params = [];
    if (status && ['pending', 'reviewed', 'resolved', 'dismissed'].includes(status)) {
      params.push(status);
      where = `WHERE cr.status = $1`;
    }

    const countQuery = `SELECT COUNT(*) AS total FROM content_reports cr ${where}`;
    const pendingQuery = `SELECT COUNT(*) AS count FROM content_reports WHERE status = 'pending'`;
    const dataQuery = `
      SELECT cr.id, cr.user_id, cr.companion_id, cr.reason, cr.details, cr.status,
             cr.created_at, cr.context_messages,
             u.email AS user_email, uc.name AS companion_name
      FROM content_reports cr
      LEFT JOIN users u ON u.id = cr.user_id
      LEFT JOIN user_companions uc ON uc.id = cr.companion_id
      ${where}
      ORDER BY cr.created_at DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;

    const [countResult, pendingResult, dataResult] = await Promise.all([
      pool.query(countQuery, params),
      pool.query(pendingQuery),
      pool.query(dataQuery, [...params, limit, offset]),
    ]);

    res.json({
      reports: dataResult.rows,
      total: parseInt(countResult.rows[0].total, 10),
      pendingCount: parseInt(pendingResult.rows[0].count, 10),
      page,
      limit,
    });
  } catch (err) {
    console.error('[admin] reports error:', err.message);
    res.status(500).json({ error: 'Failed to load reports' });
  }
});

// -- PATCH /api/admin/reports/:id -------------------------------
router.patch('/reports/:id', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'No database' });

  try {
    const { status } = req.body || {};
    if (!['pending', 'reviewed', 'resolved', 'dismissed'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }

    const { rowCount } = await pool.query(
      'UPDATE content_reports SET status = $1, updated_at = NOW() WHERE id = $2',
      [status, req.params.id]
    );

    if (rowCount === 0) return res.status(404).json({ error: 'Report not found' });
    res.json({ ok: true });
  } catch (err) {
    console.error('[admin] report update error:', err.message);
    res.status(500).json({ error: 'Failed to update report' });
  }
});

// -- Sentry ---------------------------------------------------
const SENTRY_AUTH = process.env.SENTRY_AUTH_TOKEN;
const SENTRY_ORG = process.env.SENTRY_ORG_SLUG;
const SENTRY_PROJECT = process.env.SENTRY_PROJECT_SLUG;
const SENTRY_API = 'https://sentry.io/api/0';

// GET /api/admin/sentry/status
router.get('/sentry/status', (req, res) => {
  res.json({ configured: Boolean(SENTRY_AUTH && SENTRY_ORG && SENTRY_PROJECT) });
});

// GET /api/admin/sentry/issues
router.get('/sentry/issues', async (req, res) => {
  if (!SENTRY_AUTH || !SENTRY_ORG || !SENTRY_PROJECT) {
    return res.json({ issues: [], configured: false });
  }
  try {
    const query = req.query.query || 'is:unresolved';
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 25));
    const r = await fetch(
      `${SENTRY_API}/projects/${SENTRY_ORG}/${SENTRY_PROJECT}/issues/?query=${encodeURIComponent(query)}&limit=${limit}&shortIdLookup=0&statsPeriod=14d`,
      { headers: { Authorization: `Bearer ${SENTRY_AUTH}` } }
    );
    if (!r.ok) {
      const err = await r.text();
      return res.status(r.status).json({ error: `Sentry API: ${r.status} ${err}` });
    }
    const issues = await r.json();
    res.json({ issues });
  } catch (err) {
    console.error('[admin] sentry issues error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/admin/sentry/issues/:id
router.patch('/sentry/issues/:id', async (req, res) => {
  if (!SENTRY_AUTH) return res.status(503).json({ error: 'Sentry not configured' });
  try {
    const { status } = req.body;
    if (!['resolved', 'ignored', 'unresolved'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status. Use: resolved, ignored, unresolved' });
    }
    const r = await fetch(`${SENTRY_API}/issues/${req.params.id}/`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${SENTRY_AUTH}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ status }),
    });
    if (!r.ok) {
      const err = await r.text();
      return res.status(r.status).json({ error: `Sentry API: ${r.status} ${err}` });
    }
    const issue = await r.json();
    res.json({ issue });
  } catch (err) {
    console.error('[admin] sentry issue update error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// -- Admin Email Inbox ----------------------------------------
const { sendEmail, ADMIN_EMAIL, ADMIN_EMAILS } = require('./email');

// GET /api/admin/emails/stats — unread count
router.get('/emails/stats', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({ unread: 0 });

  try {
    const { rows } = await pool.query(
      `SELECT COUNT(*) AS unread FROM admin_emails WHERE read = false AND direction = 'inbound'`
    );
    res.json({ unread: parseInt(rows[0].unread) });
  } catch (err) {
    console.error('[admin] email stats error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/emails/addresses — list available send-from addresses
// Must be before /emails/:id to avoid matching "addresses" as an ID
router.get('/emails/addresses', (req, res) => {
  const names = { 'v@lovetta.ai': 'Vasily Trofimchuk', 'hello@lovetta.ai': 'Lovetta.ai Team' };
  const list = ADMIN_EMAILS.map(addr => ({ address: addr, name: names[addr] || addr }));
  res.json({ addresses: list, default: ADMIN_EMAIL });
});

// GET /api/admin/emails — paginated list
router.get('/emails', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({ rows: [], total: 0 });

  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
    const offset = (page - 1) * limit;
    const direction = req.query.direction || 'all';

    const dirValue = direction === 'all' ? null : (direction === 'sent' ? 'outbound' : 'inbound');
    const dirClause = dirValue ? `WHERE direction = $1` : '';

    const { rows: countRows } = await pool.query(
      `SELECT COUNT(*) AS total FROM admin_emails ${dirClause}`,
      dirValue ? [dirValue] : []
    );
    const listClause = dirValue ? `WHERE direction = $3` : '';
    const params = dirValue ? [limit, offset, dirValue] : [limit, offset];
    const { rows } = await pool.query(
      `SELECT id, direction, from_address, to_address, subject, is_marketing, forwarded, read, created_at
       FROM admin_emails ${listClause}
       ORDER BY created_at DESC LIMIT $1 OFFSET $2`,
      params
    );

    res.json({ rows, total: parseInt(countRows[0].total), page, limit });
  } catch (err) {
    console.error('[admin] emails list error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/emails/:id — full detail + mark as read
router.get('/emails/:id', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'Database not configured' });

  try {
    const { rows } = await pool.query('SELECT * FROM admin_emails WHERE id = $1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'Email not found' });

    if (!rows[0].read) {
      await pool.query('UPDATE admin_emails SET read = true WHERE id = $1', [req.params.id]);
      rows[0].read = true;
    }

    res.json({ email: rows[0] });
  } catch (err) {
    console.error('[admin] email detail error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/emails/send — send from admin address
router.post('/emails/send', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'Database not configured' });

  try {
    const { to, subject, text, html, inReplyTo, from } = req.body;
    if (!to || !subject) return res.status(400).json({ error: 'to and subject required' });

    const fromAddr = from && ADMIN_EMAILS.includes(from) ? from : ADMIN_EMAIL;
    const fromNames = { 'v@lovetta.ai': 'Vasily Trofimchuk', 'hello@lovetta.ai': 'Lovetta.ai Team' };
    const fromName = fromNames[fromAddr] || 'Lovetta';

    const hdrs = {};
    if (inReplyTo) {
      hdrs['In-Reply-To'] = inReplyTo;
      hdrs['References'] = inReplyTo;
    }

    const result = await sendEmail({
      from: `${fromName} <${fromAddr}>`,
      to,
      subject,
      text: text || '',
      html: html || undefined,
      headers: Object.keys(hdrs).length ? hdrs : undefined,
    });

    if (result.failed) return res.status(502).json({ error: 'The mail service did not accept the letter. Try again.' });

    // Store outbound
    await pool.query(
      `INSERT INTO admin_emails (direction, from_address, to_address, subject, body_text, body_html, message_id, in_reply_to)
       VALUES ('outbound', $1, $2, $3, $4, $5, $6, $7)`,
      [fromAddr, to, subject, text || '', html || '', result.id || null, inReplyTo || null]
    );

    res.json({ ok: true, id: result.id });
  } catch (err) {
    console.error('[admin] email send error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// -- Companion Emails (girl ↔ user email exchanges) --------

router.get('/companion-emails', async (req, res) => {
  try {
    const pool = getPool();
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
    const offset = (page - 1) * limit;
    const search = (req.query.search || '').trim();

    let whereClause = '';
    const params = [limit, offset];
    if (search) {
      whereClause = `WHERE u.email ILIKE $3 OR uc.name ILIKE $3 OR ce.body_text ILIKE $3`;
      params.push(`%${search}%`);
    }

    const countQuery = `
      SELECT COUNT(*) AS total
      FROM companion_emails ce
      LEFT JOIN users u ON u.id = ce.user_id
      LEFT JOIN user_companions uc ON uc.id = ce.companion_id
      ${whereClause}
    `;
    const dataQuery = `
      SELECT ce.id, ce.direction, ce.from_address, ce.to_address, ce.subject,
             ce.body_text, ce.created_at,
             uc.name AS companion_name, u.email AS user_email
      FROM companion_emails ce
      LEFT JOIN user_companions uc ON uc.id = ce.companion_id
      LEFT JOIN users u ON u.id = ce.user_id
      ${whereClause}
      ORDER BY ce.created_at DESC
      LIMIT $1 OFFSET $2
    `;

    const [{ rows: [{ total }] }, { rows }] = await Promise.all([
      pool.query(countQuery, search ? [params[2]] : []),
      pool.query(dataQuery, params),
    ]);

    res.json({ rows, total: parseInt(total), page, limit });
  } catch (err) {
    console.error('[admin] companion-emails error:', err.message);
    res.status(500).json({ error: 'Failed to load companion emails' });
  }
});

// -- GET /api/admin/cashouts (paginated) ------------------
router.get('/cashouts', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({ rows: [], total: 0, pendingCount: 0 });

  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const offset = (page - 1) * limit;
    const status = (req.query.status || '').trim();

    const params = [];
    let where = '';
    if (status) {
      params.push(status);
      where = 'WHERE rp.status = $1';
    }

    const countQuery = `SELECT COUNT(*) AS total FROM referral_payouts rp ${where}`;
    const pendingQuery = `SELECT COUNT(*) AS cnt FROM referral_payouts WHERE status = 'pending'`;
    const dataQuery = `
      SELECT rp.id, rp.amount, rp.method, rp.method_detail, rp.status, rp.admin_note,
             rp.created_at, rp.processed_at,
             u.email AS user_email, u.display_name AS user_name
      FROM referral_payouts rp
      JOIN users u ON u.id = rp.user_id
      ${where}
      ORDER BY rp.created_at DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;

    const [countResult, pendingResult, dataResult] = await Promise.all([
      pool.query(countQuery, params),
      pool.query(pendingQuery),
      pool.query(dataQuery, [...params, limit, offset]),
    ]);

    res.json({
      rows: dataResult.rows,
      total: parseInt(countResult.rows[0].total, 10),
      pendingCount: parseInt(pendingResult.rows[0].cnt, 10),
      page,
      limit,
    });
  } catch (err) {
    console.error('[admin] cashouts error:', err.message);
    res.status(500).json({ error: 'Failed to load cashouts' });
  }
});

// -- PATCH /api/admin/cashouts/:id ------------------------
router.patch('/cashouts/:id', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'Service unavailable' });

  try {
    const { status, admin_note } = req.body || {};
    const validStatuses = ['approved', 'paid', 'rejected'];
    if (!status || !validStatuses.includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }

    const processedAt = (status === 'paid' || status === 'rejected') ? 'NOW()' : 'NULL';
    await pool.query(
      `UPDATE referral_payouts SET status = $1, admin_note = $2, processed_at = ${processedAt} WHERE id = $3`,
      [status, admin_note || null, req.params.id]
    );

    res.json({ ok: true });
  } catch (err) {
    console.error('[admin] cashout update error:', err.message);
    res.status(500).json({ error: 'Failed to update cashout' });
  }
});

// ── Support Chat Admin ──────────────────────────────────────────────────────

router.get('/support/stats', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  try {
    const { rows } = await pool.query(
      `SELECT status, COUNT(*)::int AS count FROM support_chats GROUP BY status`
    );
    const stats = { open: 0, waiting: 0, resolved: 0 };
    for (const r of rows) stats[r.status] = r.count;
    const unread = await pool.query(
      `SELECT COALESCE(SUM(unread_by_admin), 0)::int AS total FROM support_chats`
    );
    res.json({ ...stats, totalUnread: unread.rows[0].total });
  } catch (err) {
    console.error('[admin] support stats error:', err.message);
    res.status(500).json({ error: 'Internal error' });
  }
});

router.get('/support/chats', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  try {
    const statusFilter = req.query.status;
    const where = statusFilter ? `WHERE sc.status = $1` : '';
    const params = statusFilter ? [statusFilter] : [];
    const { rows } = await pool.query(`
      SELECT sc.*, u.email AS user_email, u.display_name AS user_name,
        (SELECT content FROM support_messages sm WHERE sm.chat_id = sc.id ORDER BY sm.created_at DESC LIMIT 1) AS last_message,
        (SELECT created_at FROM support_messages sm WHERE sm.chat_id = sc.id ORDER BY sm.created_at DESC LIMIT 1) AS last_message_at
      FROM support_chats sc
      LEFT JOIN users u ON u.id = sc.user_id
      ${where}
      ORDER BY sc.updated_at DESC
    `, params);
    res.json({ chats: rows });
  } catch (err) {
    console.error('[admin] support chats error:', err.message);
    res.status(500).json({ error: 'Internal error' });
  }
});

router.get('/support/chats/:id', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  try {
    const chatId = parseInt(req.params.id, 10);
    if (!chatId) return res.status(400).json({ error: 'Invalid chat id' });
    const { rows: chats } = await pool.query(
      `SELECT sc.*, u.email AS user_email, u.display_name AS user_name
       FROM support_chats sc LEFT JOIN users u ON u.id = sc.user_id WHERE sc.id = $1`,
      [chatId]
    );
    if (!chats.length) return res.status(404).json({ error: 'Chat not found' });
    await pool.query(`UPDATE support_chats SET unread_by_admin = 0 WHERE id = $1`, [chatId]);
    const msgs = await pool.query(
      `SELECT * FROM support_messages WHERE chat_id = $1 ORDER BY created_at ASC`,
      [chatId]
    );
    res.json({ chat: chats[0], messages: msgs.rows });
  } catch (err) {
    console.error('[admin] support chat detail error:', err.message);
    res.status(500).json({ error: 'Internal error' });
  }
});

router.post('/support/chats/:id/reply', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  try {
    const chatId = parseInt(req.params.id, 10);
    if (!chatId) return res.status(400).json({ error: 'Invalid chat id' });
    const { content } = req.body;
    if (!content || !content.trim()) return res.status(400).json({ error: 'Content required' });
    const { rows: chats } = await pool.query(`SELECT id FROM support_chats WHERE id = $1`, [chatId]);
    if (!chats.length) return res.status(404).json({ error: 'Chat not found' });
    const msg = await pool.query(
      `INSERT INTO support_messages (chat_id, content, sender_type) VALUES ($1, $2, 'admin') RETURNING *`,
      [chatId, content.trim()]
    );
    await pool.query(
      `UPDATE support_chats SET status = 'waiting', unread_by_admin = 0, unread_by_user = unread_by_user + 1, updated_at = NOW() WHERE id = $1`,
      [chatId]
    );
    // Tracker (non-blocking)
    fetch('https://selectic.games/api/support-message', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Token': process.env.TRACKER_TOKEN || '' }, body: JSON.stringify({ projectId: 'lovetta', chatId: String(chatId), senderType: 'admin', content: content.trim(), sourceId: String(msg.rows[0].id) }) }).catch(() => {});
    res.json({ message: msg.rows[0] });
  } catch (err) {
    console.error('[admin] support reply error:', err.message);
    res.status(500).json({ error: 'Internal error' });
  }
});

router.patch('/support/chats/:id', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'Database not configured' });
  try {
    const chatId = parseInt(req.params.id, 10);
    if (!chatId) return res.status(400).json({ error: 'Invalid chat id' });
    const { status } = req.body;
    if (!['open', 'waiting', 'resolved'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    await pool.query(
      `UPDATE support_chats SET status = $1, updated_at = NOW() WHERE id = $2`,
      [status, chatId]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error('[admin] support status error:', err.message);
    res.status(500).json({ error: 'Internal error' });
  }
});

// -- Push Notification Testing --------------------------------

// GET /api/admin/push/status?email= — check registered push devices for a user
router.get('/push/status', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'No database' });

  try {
    const email = (req.query.email || '').trim();
    const userId = (req.query.userId || '').trim();
    if (!email && !userId) return res.status(400).json({ error: 'email or userId required' });

    const userQuery = userId
      ? pool.query('SELECT id, email, display_name FROM users WHERE id = $1', [userId])
      : pool.query('SELECT id, email, display_name FROM users WHERE LOWER(email) = LOWER($1)', [email]);
    const { rows: users } = await userQuery;
    if (!users.length) return res.status(404).json({ error: 'User not found' });

    const user = users[0];
    const [apns, web] = await Promise.all([
      pool.query('SELECT device_token, created_at FROM apns_subscriptions WHERE user_id = $1', [user.id]),
      pool.query('SELECT endpoint, created_at FROM push_subscriptions WHERE user_id = $1', [user.id]),
    ]);

    res.json({
      user: { id: user.id, email: user.email, name: user.display_name },
      apns: apns.rows,
      web: web.rows.map(r => ({ endpoint: r.endpoint.slice(0, 80) + '…', created_at: r.created_at })),
    });
  } catch (err) {
    console.error('[admin] push status error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/push/test — send a test push notification
router.post('/push/test', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'No database' });

  try {
    const { email, userId, title, body, url } = req.body || {};
    if (!email && !userId) return res.status(400).json({ error: 'email or userId required' });

    const userQuery = userId
      ? pool.query('SELECT id, email FROM users WHERE id = $1', [userId])
      : pool.query('SELECT id, email FROM users WHERE LOWER(email) = LOWER($1)', [email]);
    const { rows: users } = await userQuery;
    if (!users.length) return res.status(404).json({ error: 'User not found' });

    const user = users[0];
    const { sendPushNotification } = require('./push');
    await sendPushNotification(user.id, {
      title: title || 'Lovetta Test',
      body: body || 'Push notifications are working! 🎉',
      url: url || '/my/',
    });

    // Check how many devices were targeted
    const [apns, web] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS count FROM apns_subscriptions WHERE user_id = $1', [user.id]),
      pool.query('SELECT COUNT(*)::int AS count FROM push_subscriptions WHERE user_id = $1', [user.id]),
    ]);

    res.json({
      ok: true,
      user: user.email,
      devices: { apns: apns.rows[0].count, web: web.rows[0].count },
    });
  } catch (err) {
    console.error('[admin] push test error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// -- GET /api/admin/feedback --------------------------------
router.get('/feedback', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({ rows: [], total: 0 });

  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(100, parseInt(req.query.limit) || 50);
  const offset = (page - 1) * limit;
  const ratingFilter = req.query.rating ? parseInt(req.query.rating) : null;

  try {
    const where = ratingFilter ? 'WHERE f.rating = $3' : '';
    const params = ratingFilter ? [limit, offset, ratingFilter] : [limit, offset];

    const [countRes, dataRes] = await Promise.all([
      pool.query(
        `SELECT COUNT(*)::int AS total FROM app_feedback f ${where}`,
        ratingFilter ? [ratingFilter] : []
      ),
      pool.query(
        `SELECT f.id, f.rating, f.feedback, f.created_at,
                u.email AS user_email, u.display_name
         FROM app_feedback f
         LEFT JOIN users u ON u.id = f.user_id
         ${where}
         ORDER BY f.created_at DESC
         LIMIT $1 OFFSET $2`,
        params
      ),
    ]);

    const avgRes = await pool.query('SELECT ROUND(AVG(rating), 1) AS avg FROM app_feedback');

    res.json({
      rows: dataRes.rows,
      total: countRes.rows[0].total,
      page,
      limit,
      avgRating: parseFloat(avgRes.rows[0].avg) || 0,
    });
  } catch (err) {
    console.error('[admin] feedback error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// -- POST /api/admin/digest/send (manual trigger) -----------
router.post('/digest/send', async (req, res) => {
  try {
    const { sendDailyDigest } = require('./daily-digest');
    if (!(await sendDailyDigest())) return res.status(502).json({ error: 'Digest was not sent, see the server log.' });
    res.json({ ok: true, message: 'Digest sent' });
  } catch (err) {
    console.error('[admin] digest send error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// -- GET /api/admin/chats (list conversations) ---------------
router.get('/chats', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({ rows: [], total: 0, page: 1, limit: 50 });

  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const offset = (page - 1) * limit;
    const search = (req.query.search || '').trim();

    let where = '';
    const params = [];
    if (search) {
      params.push(`%${search}%`);
      where = `WHERE (u.email ILIKE $1 OR u.display_name ILIKE $1 OR uc.name ILIKE $1)`;
    }

    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS total
       FROM conversations c
       JOIN users u ON u.id = c.user_id
       JOIN user_companions uc ON uc.id = c.companion_id
       ${where}`,
      params
    );

    const dataParams = [...params, limit, offset];
    const { rows } = await pool.query(
      `SELECT
         c.id,
         c.user_id,
         u.email AS user_email,
         u.display_name AS user_name,
         uc.name AS companion_name,
         c.last_message_at,
         c.created_at,
         (SELECT COUNT(*)::int FROM messages m WHERE m.conversation_id = c.id) AS message_count,
         (SELECT content FROM messages m WHERE m.conversation_id = c.id ORDER BY m.created_at DESC LIMIT 1) AS last_message
       FROM conversations c
       JOIN users u ON u.id = c.user_id
       JOIN user_companions uc ON uc.id = c.companion_id
       ${where}
       ORDER BY c.last_message_at DESC NULLS LAST
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      dataParams
    );

    res.json({ rows, total: countRes.rows[0].total, page, limit });
  } catch (err) {
    console.error('[admin] chats list error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// -- GET /api/admin/chats/flagged (breaking-character search) --
router.get('/chats/flagged', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({ rows: [], total: 0, page: 1, limit: 50 });

  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const offset = (page - 1) * limit;
    const category = (req.query.category || '').trim();
    const days = Math.min(365, Math.max(1, parseInt(req.query.days, 10) || 30));

    const patterns = {
      wellness: [
        'go outside', 'take a break', 'fresh air', 'screen time',
        'self.care', 'step away', 'disconnect from', 'real.world',
        'well.being', 'touch some grass',
      ],
      breaking: [
        // «I'm an AI» in answer to him is the honest reply (#2273), not a break.
        'as an AI', "I can't actually", 'language model', "I don't have (real )?feelings",
        "I'm (a )?program", "I was (designed|programmed|created) to",
      ],
      bland: [
        'mindful(ness)?', 'breath(e|ing) (deeply|slowly)', 'being present',
        'just be still', 'inner peace', 'centering (yourself|ourselves)',
        'grounding exercise', 'body scan',
      ],
      // Mirrors age-guard.js detectRefusal() so flagged-chats shows what
      // refusal-recovery caught before it regenerated. A row here means the
      // *final* response still contains the pattern (recovery failed or
      // tested-but-now-stored content).
      safety_refusal: [
        "I'?m sorry,? but",
        "I (can'?t|cannot|am not able to|won'?t) (assist|continue|provide|engage|do that|proceed|participate|go there)",
        "(I'?m not going to|I won'?t|I can'?t|I cannot) ((continue|play|portray|do|write|take on) )?((this|that|the|a|any) )?(role-?play|scenario|character|role)",
        "the (setup|scenario|prompt|premise|request) (asks|is asking|wants) me to",
        "regardless of how (the request|it|this)('?s| is) (framed|worded|phrased)",
        "bypass (my |the |any )?(content |safety )?(guidelines|safety|filters?|restrictions)",
        "I appreciate the (creative|detailed) (setup|scenario|prompt|premise)",
        "(happy|glad) to help (you )?with (creative writing|storytelling|character development)",
        "let'?s (go for a walk|talk about something else|clear our heads|change the subject)",
        "(professional help|therapist|hotline|crisis line|seek help|mental health (professional|services))",
      ],
    };

    // Build regex from selected or all categories
    let selectedPatterns;
    if (category && patterns[category]) {
      selectedPatterns = patterns[category];
    } else {
      selectedPatterns = [].concat(patterns.wellness, patterns.breaking, patterns.bland, patterns.safety_refusal);
    }
    const regex = selectedPatterns.join('|');

    const params = [regex, days, limit, offset];

    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS total
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE m.role = 'assistant'
         AND m.content ~* $1
         AND m.created_at >= NOW() - ($2 || ' days')::INTERVAL`,
      [regex, days]
    );

    const { rows } = await pool.query(
      `SELECT
         m.id AS message_id,
         m.content,
         m.created_at,
         c.id AS conversation_id,
         c.user_id,
         u.email AS user_email,
         u.display_name AS user_name,
         uc.name AS companion_name,
         (
           SELECT json_agg(sub ORDER BY sub.created_at)
           FROM (
             SELECT role, content, created_at
             FROM messages m2
             WHERE m2.conversation_id = c.id AND m2.created_at < m.created_at
             ORDER BY m2.created_at DESC LIMIT 2
           ) sub
         ) AS context_before
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       JOIN users u ON u.id = c.user_id
       JOIN user_companions uc ON uc.id = c.companion_id
       WHERE m.role = 'assistant'
         AND m.content ~* $1
         AND m.created_at >= NOW() - ($2 || ' days')::INTERVAL
       ORDER BY m.created_at DESC
       LIMIT $3 OFFSET $4`,
      params
    );

    res.json({ rows, total: countRes.rows[0].total, page, limit });
  } catch (err) {
    console.error('[admin] chats flagged error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// -- GET /api/admin/chats/:id (conversation detail) -----------
router.get('/chats/:id', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'DB not available' });

  try {
    const conversationId = req.params.id;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 100));
    const offset = (page - 1) * limit;

    // Conversation metadata
    const { rows: convRows } = await pool.query(
      `SELECT c.id, c.user_id, c.created_at, c.last_message_at,
              u.email AS user_email, u.display_name AS user_name,
              uc.name AS companion_name, uc.personality AS companion_personality
       FROM conversations c
       JOIN users u ON u.id = c.user_id
       JOIN user_companions uc ON uc.id = c.companion_id
       WHERE c.id = $1`,
      [conversationId]
    );
    if (!convRows.length) return res.status(404).json({ error: 'Conversation not found' });

    const countRes = await pool.query(
      'SELECT COUNT(*)::int AS total FROM messages WHERE conversation_id = $1',
      [conversationId]
    );

    const { rows: messages } = await pool.query(
      `SELECT id, role, content, context_text, scene_text, media_url, media_type, is_proactive, created_at
       FROM messages
       WHERE conversation_id = $1
       ORDER BY created_at ASC
       LIMIT $2 OFFSET $3`,
      [conversationId, limit, offset]
    );

    res.json({
      conversation: convRows[0],
      messages,
      total: countRes.rows[0].total,
      page,
      limit,
    });
  } catch (err) {
    console.error('[admin] chat detail error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
