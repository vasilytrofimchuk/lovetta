/**
 * A video he asked for is tried up to three ways before a photo goes instead (#1508), with a hard
 * money limit: at most 10 extra attempts a day for the whole service and one such round per person.
 * The first failure raises an alarm, so the cause gets repaired.
 */
const ai = require('./ai');
const alerts = require('./tracker-alert');
const minorSafety = require('./minor-safety');

const KLING_MODEL = 'fal-ai/kling-video/v2.6/pro/image-to-video';
const SIMPLE_MOTION = 'she smiles softly and looks at the camera, slight natural movement';
const ATTEMPTS = [
  { name: 'wan' },
  { name: 'wan, simple motion', prompt: SIMPLE_MOTION },
  { name: 'kling', model: KLING_MODEL },
];
const DAILY_EXTRA_ATTEMPTS = 10;
const ATTEMPT_WAIT_MS = 5 * 60 * 1000;
const MIN_WAIT_MS = 90 * 1000;
// Refusals about age are final: nothing is retried or worked around.
const MINOR_REFUSAL_RE = /\bminors?\b|\bchild(?:ren)?\b|under[\s-]?age|csam/i;

/** What went wrong, without the provider's echo of the request (it can hold his words). */
function failureKind(err) {
  const msg = String((err && err.message) || err);
  if (/timeout|timed out/i.test(msg)) return 'тайм-аут';
  if (/content[_\s-]?policy|content checker|nsfw|flagged/i.test(msg)) return 'отказ фильтра генератора';
  const status = msg.match(/\b[45]\d\d\b/);
  return status ? `ошибка ${status[0]}` : 'сбой генератора';
}

function raise(key, text, sms) {
  console.warn(`[media] ${text}`);
  alerts.trackerAlert({ key, text, sms, card: 'now' }).catch(() => {});
}

async function assertAllowedScene(description) {
  const check = await minorSafety.checkConversation([{ role: 'user', content: String(description) }]);
  if (check.blocked) throw new Error('content_policy: minor safety refusal');
}

/** Books one extra attempt; false when the day's money limit (service or this person) is reached. */
async function takeExtraAttempt(pool, userId, firstOfRequest) {
  if (!userId) return false;
  const { rowCount } = await pool.query(
    `INSERT INTO user_events (user_id, event_type, metadata)
     SELECT $1::uuid, 'video_retry', '{}'::jsonb
      WHERE (SELECT COUNT(*) FROM user_events WHERE event_type = 'video_retry' AND created_at > NOW() - INTERVAL '24 hours') < $2
        AND (NOT $3::boolean OR NOT EXISTS (SELECT 1 FROM user_events WHERE user_id = $1::uuid AND event_type = 'video_retry' AND created_at > NOW() - INTERVAL '24 hours'))`,
    [userId, DAILY_EXTRA_ATTEMPTS, firstOfRequest]
  );
  return rowCount === 1;
}

/**
 * @returns the generateVideo result, or null when no attempt worked (the caller sends the frame).
 * @param {number} until - time by which the whole request has to be answered
 */
async function generateVideoWithRetries(pool, imageUrl, description, opts, until) {
  for (let i = 0; i < ATTEMPTS.length; i++) {
    const attempt = ATTEMPTS[i];
    const maxWaitMs = Math.min(ATTEMPT_WAIT_MS, until - Date.now());
    if (i > 0) {
      if (maxWaitMs < MIN_WAIT_MS) break;
      if (!await takeExtraAttempt(pool, opts.userId, i === 1)) {
        raise('video-limit', 'Видео не вышло, а предел дополнительных попыток исчерпан (10 в сутки на сервис, один круг на человека): уходит фото.', 'video retries limit reached, photos are sent instead');
        break;
      }
    }
    try {
      const result = await ai.generateVideo(imageUrl, attempt.prompt || description, { ...opts, model: attempt.model, maxWaitMs });
      if (!result.url) throw new Error('Video generation returned no URL');
      if (i === 0) alerts.trackerAlert({ key: 'video-generation', level: 'ok', text: 'видео снова получается с первой попытки' }).catch(() => {});
      else console.log(`[media] video made on attempt ${i + 1} (${attempt.name})`);
      return result;
    } catch (err) {
      if (/^spend_limit/.test(err.message)) { console.warn(`[media] no video: ${err.message}`); break; }
      console.warn(`[media] video attempt ${i + 1} (${attempt.name}) failed: ${String(err.message).slice(0, 200)}`);
      if (i === 0) raise('video-generation', `Видео не получилось с первой попытки (${failureKind(err)}). Пробуем другими способами; причина в журнале lovetta, строки «[media] video attempt».`, 'video generation is failing');
      if (MINOR_REFUSAL_RE.test(String(err.message)) || /^check_unavailable/.test(err.message)) break;
    }
  }
  return null;
}

module.exports = { generateVideoWithRetries, assertAllowedScene, takeExtraAttempt, raise, failureKind, MINOR_REFUSAL_RE, KLING_MODEL, SIMPLE_MOTION };
