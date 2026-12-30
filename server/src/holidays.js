/**
 * Holiday looks (#1530). Each face gets one set per holiday, made once and sent to everyone who has
 * that girl. The calendar lives here; a new holiday is added only after the owner saw samples and
 * said yes to its cost. Dressed looks only — they go to the store apps too.
 */
const { getPool } = require('./db');

const HOLIDAYS = [
  {
    key: 'newyear2027', from: '2026-12-24', to: '2026-12-31', secondOn: '2026-12-31',
    budgetUsd: 12,
    scenes: [
      { prompt: 'selfie in a red Santa dress with long sleeves and white fur trim, Santa hat, next to a decorated Christmas tree, warm festive lights, happy smile',
        caption: 'I dressed up for you 🎅 Happy holidays!' },
      { prompt: 'selfie in a cozy knitted Christmas sweater with a reindeer pattern, holding a mug of cocoa by the fireplace, snow outside the window',
        caption: 'Cocoa, fairy lights… the only thing missing is you ☕✨' },
      { prompt: 'selfie at home on the last night of the year in an elegant sparkly evening dress, holding a sparkler, by herself in her own living room, plain wall with golden fairy lights behind her',
        caption: 'Making my New Year wish early… guess who is in it 🎆' },
    ],
  },
];

async function settingOn(pool, key) {
  const { rows } = await pool.query('SELECT value FROM app_settings WHERE key = $1', [key]);
  return rows[0]?.value === true || rows[0]?.value === 'true';
}

// Tries per face and scene (each is up to three paid generations).
const MAX_ATTEMPTS = 2;

const dayOf = (timezone, now) => require('./engagement').localNow(timezone, now).day;
const holidayOn = (day) => HOLIDAYS.find((h) => day >= h.from && day <= h.to) || null;

const making = new Set();

/** Make the missing pictures of one face. Stops at the holiday's budget. */
async function prepareFace(pool, holiday, { avatarUrl, companionId }, generate) {
  const id = `${holiday.key}:${avatarUrl}`;
  if (making.has(id)) return 0;
  making.add(id);
  let made = 0;
  try {
    for (const scene of holiday.scenes) {
      const { rows: [have] } = await pool.query(
        `SELECT 1 FROM companion_media cm JOIN user_companions uc ON uc.id = cm.companion_id
          WHERE uc.avatar_url = $1 AND cm.holiday = $2 AND cm.holiday_scene = $3 AND COALESCE(cm.content_level, 0) < 9 LIMIT 1`,
        [avatarUrl, holiday.key, holiday.scenes.indexOf(scene)]);
      if (have) continue;
      const index = holiday.scenes.indexOf(scene);
      const { rows: [failed] } = await pool.query(
        'SELECT 1 FROM holiday_failures WHERE avatar_url = $1 AND holiday = $2 AND scene = $3 AND attempts >= $4',
        [avatarUrl, holiday.key, index, MAX_ATTEMPTS]);
      if (failed) continue;
      const { rows: [spent] } = await pool.query(
        // Refused pictures are paid for too (#1731): they are only in the spending log.
        `SELECT (SELECT COALESCE(SUM(cost_usd), 0) FROM companion_media WHERE holiday_batch = $1)::float
              + (SELECT COALESCE(SUM(cost_usd), 0) FROM generation_spend WHERE background AND outcome <> 'made' AND created_at >= $2::date)::float AS usd`,
        [holiday.key, holiday.from]);
      if (spent.usd >= holiday.budgetUsd) { console.warn(`[holiday] ${holiday.key}: budget reached ($${spent.usd.toFixed(2)})`); break; }
      const make = generate || require('./ai').generateCharacterImage;
      try {
        // The store level: the strictest wording and the provider's own safety check.
        const result = await make(avatarUrl, scene.prompt, { companionId, platform: 'playstore', background: true });
        await require('./library').addToLibrary(pool, {
          companionId, url: result.url, type: 'image', prompt: scene.prompt, cost: result.cost || 0, level: 0,
        });
        // A softened fallback is some other picture, not this scene: it stays an ordinary one.
        await pool.query(
          `UPDATE companion_media SET holiday_batch = $2, holiday = $3, holiday_scene = $4, caption = $5 WHERE media_url = $1`,
          [result.url, holiday.key, result.softened ? null : holiday.key, holiday.scenes.indexOf(scene), result.softened ? null : scene.caption]);
        if (!result.softened) made++;
      } catch (err) {
        console.warn(`[holiday] picture failed for ${companionId}: ${err.message.slice(0, 200)}`);
        // A limit, or a check that does not answer: the other faces would only burn money as well.
        if (/^(spend_limit|check_unavailable)/.test(err.message) && !/this girl/.test(err.message)) throw err;
        // A refused picture was paid for; an outage was not and does not count.
        if (/check_failed|content_policy|safety-filtered/.test(err.message)) {
          await pool.query(
            `INSERT INTO holiday_failures (avatar_url, holiday, scene) VALUES ($1, $2, $3)
             ON CONFLICT (avatar_url, holiday, scene) DO UPDATE SET attempts = holiday_failures.attempts + 1, updated_at = NOW()`,
            [avatarUrl, holiday.key, index]);
        }
      }
    }
  } finally {
    making.delete(id);
  }
  return made;
}

/** Scheduler: faces of those who pay or wrote this month, and of anyone back since the holiday began. */
async function prepareHoliday({ now = new Date(), generate, limit = 100 } = {}) {
  const pool = getPool();
  const holiday = holidayOn(dayOf(null, now));
  if (!pool || !holiday || !(await settingOn(pool, 'holiday_prepare_enabled'))) return 0;
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (uc.avatar_url) uc.avatar_url, uc.id AS companion_id
       FROM user_companions uc JOIN users u ON u.id = uc.user_id AND u.deleted_at IS NULL AND u.blocked_at IS NULL
      WHERE uc.is_active AND uc.avatar_url LIKE 'http%'
        AND NOT EXISTS (SELECT 1 FROM media_checks k WHERE k.url = uc.avatar_url AND 'looks_young' = ANY(k.reasons))
        AND (u.last_activity >= $1::date
             OR EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = u.id AND s.status IN ('active','canceling','trialing') AND s.current_period_end > NOW())
             OR EXISTS (SELECT 1 FROM conversations c JOIN messages m ON m.conversation_id = c.id
                         WHERE c.companion_id = uc.id AND m.role = 'user' AND m.created_at > NOW() - INTERVAL '30 days'))
        AND (SELECT COUNT(*) FROM companion_media cm JOIN user_companions x ON x.id = cm.companion_id
              WHERE x.avatar_url = uc.avatar_url AND cm.holiday_batch = $2 AND COALESCE(cm.content_level, 0) < 9) < $3
      ORDER BY uc.avatar_url, uc.created_at
      LIMIT $4`,
    [holiday.from, holiday.key, holiday.scenes.length, limit]);
  let made = 0;
  for (const row of rows) {
    try {
      made += await prepareFace(pool, holiday, { avatarUrl: row.avatar_url, companionId: row.companion_id }, generate);
    } catch (err) {
      console.warn(`[holiday] stopped for now: ${err.message}`);
      break;
    }
  }
  if (made) console.log(`[holiday] made ${made} picture(s)`);
  return made;
}

/** Put today's holiday photo into his chat: the first one when he comes, another on New Year's Eve. */
async function deliverHoliday(userId, { now = new Date(), push = false } = {}) {
  const pool = getPool();
  if (!pool || !(await settingOn(pool, 'holiday_live'))) return null;
  const { rows: [user] } = await pool.query(
    'SELECT id AS user_id, timezone, device_type FROM users WHERE id = $1 AND deleted_at IS NULL AND blocked_at IS NULL', [userId]);
  if (!user) return null;
  const day = dayOf(user.timezone, now);
  const holiday = holidayOn(day);
  if (!holiday) return null;
  const { rows: sent } = await pool.query(
    `SELECT key, created_at FROM media_drops WHERE user_id = $1 AND key LIKE $2`, [userId, `holiday:${holiday.key}:%`]);
  let key = null;
  if (!sent.length) key = `holiday:${holiday.key}:1`;
  else if (day === holiday.secondOn && sent.length === 1 && dayOf(user.timezone, new Date(sent[0].created_at)) !== day) {
    key = `holiday:${holiday.key}:2`;
  }
  if (!key) return null;
  const drops = require('./drops');
  const girl = await drops.currentGirl(pool, userId);
  if (!girl) return null;
  const media = await drops.unseenMedia(pool, {
    userId, avatarUrl: girl.avatar_url, type: 'image', level: await drops.levelFor(user), holiday: holiday.key,
  });
  return drops.drop(pool, { user, girl, key, media, text: media?.caption, slot: 'holiday', push });
}

/** A visit: give him the holiday photo before the screen he opened is read. Never breaks the screen. */
async function onVisit(userId) {
  try { await deliverHoliday(userId); } catch (err) { console.warn('[holiday] visit:', err.message); }
}

/** Scheduler: paying users get it in the daytime, with a notification, without opening the app. */
async function deliverToPayers({ now = new Date() } = {}) {
  const pool = getPool();
  if (!pool || !holidayOn(dayOf(null, now))) return 0;
  const { rows } = await pool.query(require('./engagement').PAYERS_SQL, [null]);
  let sent = 0;
  for (const user of rows) {
    const { hour } = require('./engagement').localNow(user.timezone, now);
    if (hour < 10 || hour >= 21) continue;
    try { if (await deliverHoliday(user.user_id, { now, push: true })) sent++; }
    catch (err) { console.warn('[holiday] payer:', err.message); }
  }
  return sent;
}

/** Her holiday picture for a face, if there is one (paywall and the letter). */
async function holidayPicture(pool, avatarUrl, { now = new Date() } = {}) {
  const holiday = holidayOn(dayOf(null, now));
  if (!holiday || !avatarUrl || !(await settingOn(pool, 'holiday_live'))) return null;
  const { rows: [media] } = await pool.query(
    `SELECT cm.media_url, cm.caption FROM companion_media cm JOIN user_companions uc ON uc.id = cm.companion_id
      WHERE uc.avatar_url = $1 AND cm.holiday = $2 AND cm.content_level IS NOT NULL AND ${require('./wardrobe').fileFitsSql('cm', 0)}
      ORDER BY cm.holiday_scene LIMIT 1`, [avatarUrl, holiday.key]);
  return media || null;
}

module.exports = { HOLIDAYS, holidayOn, settingOn, prepareHoliday, prepareFace, deliverHoliday, deliverToPayers, onVisit, holidayPicture };
