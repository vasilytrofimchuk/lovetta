/**
 * Choosing a girl before paying (#1863). Talking stays paid; the choice itself is free, so the
 * paywall shows the girl he picked. Only for someone who has never written to anyone.
 */

const FREE_PICKS = 15;

async function wroteOrMade(pool, userId) {
  const { rows: [r] } = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id
                     WHERE c.user_id = $1 AND m.role = 'user') AS wrote,
            (SELECT COUNT(*)::int FROM user_companions
              WHERE user_id = $1 AND auto_provisioned IS NOT TRUE) AS made`,
    [userId]
  );
  return r;
}

/** null — may not choose for free; 'first' — has not chosen yet; 'again' — may change his mind. */
async function pickGirl(pool, userId) {
  if (!pool) return null;
  const { wrote, made } = await wroteOrMade(pool, userId);
  if (wrote || made >= FREE_PICKS) return null;
  return made ? 'again' : 'first';
}

/** The new girl becomes the one he has: earlier ones he never wrote to step aside (kept, inactive). */
async function settle(pool, userId, companionId) {
  await pool.query(
    'UPDATE user_companions SET is_active = FALSE WHERE user_id = $1 AND id <> $2 AND is_active = TRUE',
    [userId, companionId]
  );
  await pool.query('UPDATE taste_test SET companion_id = $2 WHERE user_id = $1', [userId, companionId]);
}

module.exports = { pickGirl, settle, FREE_PICKS };
