/**
 * Something broke for a person who pays (#1863): a photo that never came, a voice that does not
 * play, a reply that failed. The work group hears about it at once — half of the cancellations
 * came within the first hour, so tomorrow's report is too late. Never the text of the chat.
 */
const { getPool } = require('./db');
const { trackerAlert } = require('./tracker-alert');

const QUIET_MS = 60 * 60 * 1000;
const told = new Map();
let send = trackerAlert;
/** Tests replace the sender; null puts the real one back. */
function useSender(fn) { send = fn || trackerAlert; told.clear(); }

const WHAT = {
  media_failed: 'фото или видео не пришло',
  media_load_failed: 'фото не открылось на экране',
  video_failed: 'видео не проигралось',
  voice_failed: 'голос не проигрался',
  reply_failed: 'она не ответила',
  girl_create_failed: 'девушка не создалась',
};

/** One alarm an hour for the same person and the same trouble. Returns true when it was sent. */
async function reportPayerTrouble(userId, type, metadata = {}) {
  try {
    if (!userId || !WHAT[type]) return false;
    const key = `${userId}:${type}`;
    const now = Date.now();
    if (now - (told.get(key) || 0) < QUIET_MS) return false;
    const { rows } = await getPool().query(
      `SELECT u.email LIKE 'conativer+%' AS tester,
              EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = u.id
                       AND s.status IN ('active', 'trialing', 'canceling')
                       AND (s.current_period_end IS NULL OR s.current_period_end > NOW())) AS pays
         FROM users u WHERE u.id = $1`, [userId]);
    if (!rows[0]?.pays || rows[0].tester) return false;
    if (told.size > 5000) told.clear();
    told.set(key, now);
    const why = [metadata.code, metadata.reason, metadata.error, metadata.type, metadata.platform]
      .filter(Boolean).map((v) => String(v).slice(0, 80)).join(', ');
    await send({
      key: `payer-${type}`, level: 'alert',
      text: `Lovetta: у платящего человека сломалось — ${WHAT[type]}${why ? ` (${why})` : ''}. Лента: админка → Users → ${userId}`,
    });
    return true;
  } catch (err) {
    console.warn('[payer-trouble]', err.message);
    return false;
  }
}

module.exports = { reportPayerTrouble, useSender };
