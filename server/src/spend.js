/**
 * Every paid picture, video and voice line is written down the moment the generator has made it,
 * whether or not anybody gets to see it (#1731: 221 refused pictures cost $7.7 in a day and no limit
 * saw them, because only delivered ones were counted). The limits below are read before each call.
 */
const { getPool } = require('./db');

// The busiest day so far was $6.72. app_settings may override both.
const DAY_LIMIT_USD = 15;
const BACKGROUND_LIMIT_USD = 3; // made by the scheduler, nobody is waiting for it
// One girl whose pictures keep being refused: her ready photos go instead until tomorrow.
const REFUSED_LIMIT = 9;
const WASTE_ALARM_USD = 1;

const DAY = "created_at > NOW() - INTERVAL '24 hours'";

function alarm(key, text, sms) {
  console.warn(`[spend] ${text}`);
  require('./tracker-alert').trackerAlert({ key, text, sms, card: 'now' }).catch(() => {});
}

/** Throws «spend_limit: …» when nothing more may be paid for. */
async function assertMaySpend({ companionId = null, kind, background = false }, pool = getPool()) {
  if (!pool) return;
  const { rows: [now] } = await pool.query(
    `SELECT COALESCE(SUM(cost_usd), 0)::float AS total, COALESCE(SUM(cost_usd) FILTER (WHERE background), 0)::float AS background,
            COUNT(*) FILTER (WHERE companion_id = $1 AND kind = $2 AND outcome IN ('rejected', 'blank'))::int AS refused,
            COUNT(*) FILTER (WHERE companion_id = $1 AND kind = $2 AND outcome = 'made')::int AS made,
            COUNT(*) FILTER (WHERE outcome = 'unchecked' AND created_at > NOW() - INTERVAL '1 hour')::int AS unchecked,
            (SELECT value #>> '{}' FROM app_settings WHERE key = 'generation_daily_limit_usd') AS day_limit,
            (SELECT value #>> '{}' FROM app_settings WHERE key = 'generation_background_limit_usd') AS background_limit
       FROM generation_spend WHERE ${DAY}`, [companionId, kind]);
  const dayLimit = Number(now.day_limit) || DAY_LIMIT_USD;
  const backgroundLimit = Number(now.background_limit) || BACKGROUND_LIMIT_USD;
  if (now.total >= dayLimit) {
    alarm('generation-limit', `Генерация фото, видео и голоса остановлена: за сутки $${now.total.toFixed(2)} при пределе $${dayLimit}. Таблица generation_spend покажет, на что ушло.`, 'generation stopped, daily spend limit reached');
    throw new Error('spend_limit: the daily limit is reached');
  }
  if (background && now.background >= backgroundLimit) {
    alarm('generation-background', `Фоновая генерация остановлена: за сутки $${now.background.toFixed(2)} при пределе $${backgroundLimit}.`);
    throw new Error('spend_limit: the background limit is reached');
  }
  // Nothing made now could be shown: the scheduler waits until the check answers again.
  if (background && now.unchecked) throw new Error('spend_limit: the media check is down');
  if (companionId && kind !== 'voice' && now.refused >= REFUSED_LIMIT && now.refused > now.made * 2) {
    alarm('generation-refused', `Девушке ${companionId} генератор рисует негодное: ${now.refused} отказов за сутки. До завтра идут готовые фото; причину надо чинить.`);
    throw new Error('spend_limit: too many refused pictures of this girl');
  }
}

/** Writes one paid call down; returns its id. A failure here never loses what was made. */
async function recordSpend({ userId = null, companionId = null, model, kind, cost, outcome = 'made', background = false }, pool = getPool()) {
  if (!pool) return null;
  try {
    const { rows: [row] } = await pool.query(
      `INSERT INTO generation_spend (user_id, companion_id, model, kind, cost_usd, outcome, background)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [userId, companionId, model, kind, cost || 0, outcome, background]);
    if (outcome !== 'made') await watchWaste(pool);
    return row.id;
  } catch (err) {
    console.error('[spend] not recorded:', err.message);
    return null;
  }
}

async function spendOutcome(id, outcome, pool = getPool()) {
  if (!pool || !id) return;
  try {
    await pool.query('UPDATE generation_spend SET outcome = $2 WHERE id = $1', [id, outcome]);
    await watchWaste(pool);
  } catch (err) { console.error('[spend] outcome not recorded:', err.message); }
}

/** Money for what nobody will see is an alarm long before it reaches a limit. */
async function watchWaste(pool) {
  const { rows: [w] } = await pool.query(
    `SELECT COUNT(*)::int AS n, COALESCE(SUM(cost_usd), 0)::float AS usd FROM generation_spend WHERE outcome <> 'made' AND ${DAY}`);
  if (w.usd >= WASTE_ALARM_USD) alarm('generation-waste', `Впустую на генерацию за сутки: $${w.usd.toFixed(2)} (${w.n} негодных или потерянных). Смотреть generation_spend: где повторяется отказ.`);
}

/**
 * Lowers each alarm once its own condition is gone. Called by the scheduler: after a stop nobody may
 * generate anything for a day. An «ok» with no alarm up changes nothing in the tracker.
 */
async function clearAlarms(pool = getPool(), send = require('./tracker-alert').trackerAlert) {
  if (!pool) return;
  const { rows: [now] } = await pool.query(
    `SELECT COALESCE(SUM(cost_usd), 0)::float AS total,
            COALESCE(SUM(cost_usd) FILTER (WHERE background), 0)::float AS background,
            COALESCE(SUM(cost_usd) FILTER (WHERE outcome <> 'made'), 0)::float AS waste,
            EXISTS (SELECT 1 FROM generation_spend WHERE ${DAY} AND companion_id IS NOT NULL AND kind <> 'voice' GROUP BY companion_id, kind
                    HAVING COUNT(*) FILTER (WHERE outcome IN ('rejected', 'blank')) >= ${REFUSED_LIMIT}
                       AND COUNT(*) FILTER (WHERE outcome IN ('rejected', 'blank')) > 2 * COUNT(*) FILTER (WHERE outcome = 'made')) AS refused,
            EXISTS (SELECT 1 FROM user_events WHERE event_type = 'video_retry' AND ${DAY}) AS video_retries,
            (SELECT value #>> '{}' FROM app_settings WHERE key = 'generation_daily_limit_usd') AS day_limit,
            (SELECT value #>> '{}' FROM app_settings WHERE key = 'generation_background_limit_usd') AS background_limit
       FROM generation_spend WHERE ${DAY}`);
  const ok = (key, text) => send({ key, level: 'ok', text });
  if (now.waste < WASTE_ALARM_USD) await ok('generation-waste', `впустую за сутки $${now.waste.toFixed(2)}, ниже порога $${WASTE_ALARM_USD}`);
  if (now.total < (Number(now.day_limit) || DAY_LIMIT_USD)) await ok('generation-limit', `генерация снова идёт: за сутки $${now.total.toFixed(2)}`);
  if (now.background < (Number(now.background_limit) || BACKGROUND_LIMIT_USD)) await ok('generation-background', `фоновая генерация снова идёт: за сутки $${now.background.toFixed(2)}`);
  if (!now.refused) await ok('generation-refused', 'девушек с одними отказами за сутки нет');
  if (!now.video_retries) await ok('video-limit', 'дополнительные попытки видео снова доступны всем');
}

module.exports = { clearAlarms, assertMaySpend, recordSpend, spendOutcome, REFUSED_LIMIT };
