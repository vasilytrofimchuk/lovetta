/**
 * Erasing a deleted account (#1511): his chats, what she remembers and his voiced replies.
 * Payment records (subscriptions, tips, billing events, costs) stay for accounting.
 *
 * Photos and videos are NEVER deleted (#1515, owner 24.12): companion_media is the shared library
 * sent again to others. Her row stays as its anchor, stripped of what he typed about her.
 */

const r2 = require('./r2');

const TABLES = ['content_reports', 'conversations', 'subscription_gifts', 'daily_moments', 'user_profile',
  'user_preferences', 'support_chats', 'app_feedback', 'user_events', 'push_subscriptions', 'apns_subscriptions', 'fcm_subscriptions'];

/** Her voiced replies to him (audio/<message>.mp3): said once, never reused. Read before the rows go. */
async function voiceKeys(pool, userId, storage) {
  const { rows } = await pool.query(
    `SELECT m.id FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.user_id = $1 AND m.role = 'assistant'`, [userId]);
  const spoken = new Set(await storage.listKeys('audio/'));
  return rows.map(({ id }) => `audio/${id}.mp3`).filter((k) => spoken.has(k));
}

async function eraseUserData(pool, userId, storage = r2) {
  // A storage outage must not stop the rows from going.
  const keys = await voiceKeys(pool, userId, storage).catch((err) => { console.error('[erase] list files:', err.message); return []; });
  // All rows or none: a half-erased account would lose the list of its files.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const table of TABLES) await client.query(`DELETE FROM ${table} WHERE user_id = $1`, [userId]);
    await client.query('DELETE FROM companion_emails WHERE user_id = $1', [userId]);
    await client.query(`UPDATE user_companions SET personality = '', backstory = '', traits = '[]'::jsonb WHERE user_id = $1`, [userId]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await storage.deleteKeys(keys).catch((err) => console.error('[erase] delete voice:', err.message, userId));
  return keys.length;
}

/** Deleted accounts that still have chats: older deletions and any that failed half way. */
async function eraseLeftovers(pool, storage = r2) {
  const { rows } = await pool.query(
    `SELECT id FROM users u WHERE deleted_at IS NOT NULL
      AND EXISTS (SELECT 1 FROM conversations WHERE user_id = u.id)`);
  let files = 0, done = 0;
  for (const { id } of rows) {
    try { files += await eraseUserData(pool, id, storage); done++; }
    catch (err) { console.error('[erase]', id, err.message); }
  }
  if (rows.length) console.log(`[erase] ${done}/${rows.length} deleted accounts cleaned, ${files} files`);
  return done;
}

module.exports = { eraseUserData, eraseLeftovers };
