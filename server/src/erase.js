/**
 * Erasing a deleted account (#1511): his chats, her, what she remembers and the files made for him.
 * Payment records (subscriptions, tips, billing events, costs) stay for accounting.
 */

const r2 = require('./r2');

const TABLES = ['content_reports', 'conversations', 'subscription_gifts', 'daily_moments', 'user_companions', 'user_profile',
  'user_preferences', 'support_chats', 'app_feedback', 'user_events', 'push_subscriptions', 'apns_subscriptions', 'fcm_subscriptions'];

// Only files made for one person; templates and the preset avatars are shared.
const OWN_FILE = /^(?:(?:images|videos)\/(?:misc|[0-9a-f]{8}-[0-9a-f-]{27})\/[^/]+|audio\/[0-9a-f]{8}-[0-9a-f-]{27}\.mp3)$/;

// Every column that may still point at a file after his rows are gone.
const REFERENCES = [['messages', 'media_url'], ['companion_media', 'media_url'], ['user_companions', 'avatar_url'], ['user_companions', 'video_url'],
  ['companion_templates', 'avatar_url'], ['companion_templates', 'video_url'], ['custom_avatars', 'image_url'], ['custom_avatars', 'video_url'],
  ['subscription_gifts', 'image_url'], ['subscription_gifts', 'video_url']];

/** R2 keys of everything made for this user. Read before the rows are deleted. */
async function ownFileKeys(pool, userId, storage = r2) {
  const { rows } = await pool.query(
    `WITH c AS (SELECT id FROM conversations WHERE user_id = $1), g AS (SELECT id, avatar_url, video_url FROM user_companions WHERE user_id = $1)
     SELECT media_url AS url FROM messages WHERE conversation_id IN (SELECT id FROM c)
     UNION SELECT media_url FROM companion_media WHERE companion_id IN (SELECT id FROM g)
     UNION SELECT avatar_url FROM g UNION SELECT video_url FROM g
     UNION SELECT image_url FROM subscription_gifts WHERE user_id = $1 UNION SELECT video_url FROM subscription_gifts WHERE user_id = $1`, [userId]);
  const keys = new Set(rows.map((r) => storage.keyOf(r.url)).filter(Boolean));
  const { rows: voiced } = await pool.query(
    `SELECT m.id FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.user_id = $1 AND m.role = 'assistant'`, [userId]);
  const spoken = new Set(await storage.listKeys('audio/'));
  for (const { id } of voiced) if (spoken.has(`audio/${id}.mp3`)) keys.add(`audio/${id}.mp3`);
  const { rows: girls } = await pool.query('SELECT id FROM user_companions WHERE user_id = $1', [userId]);
  for (const { id } of girls) {
    for (const prefix of [`images/${id}/`, `videos/${id}/`]) for (const key of await storage.listKeys(prefix)) keys.add(key);
  }
  return [...keys].filter((k) => OWN_FILE.test(k));
}

async function unreferenced(pool, keys) {
  if (!keys.length) return [];
  const used = REFERENCES.map(([t, col]) => `SELECT 1 FROM ${t} WHERE ${col} LIKE '%/' || k.key`).join(' UNION ALL ');
  const { rows } = await pool.query(`SELECT k.key FROM unnest($1::text[]) AS k(key) WHERE NOT EXISTS (${used})`, [keys]);
  return rows.map((r) => r.key);
}

async function eraseUserData(pool, userId, storage = r2) {
  // A storage outage must not stop the rows from going.
  const keys = await ownFileKeys(pool, userId, storage).catch((err) => { console.error('[erase] list files:', err.message); return []; });
  // All rows or none: a half-erased account would lose the list of its files.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // A video points at the picture it was made from, and that link blocks the delete.
    await client.query(
      `UPDATE companion_media SET source_image_id = NULL WHERE source_image_id IN
        (SELECT m.id FROM companion_media m JOIN user_companions g ON g.id = m.companion_id WHERE g.user_id = $1)`, [userId]);
    for (const table of TABLES) await client.query(`DELETE FROM ${table} WHERE user_id = $1`, [userId]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  const gone = await unreferenced(pool, keys);
  await storage.deleteKeys(gone).catch((err) => console.error('[erase] delete files:', err.message, userId));
  return gone.length;
}

/** Deleted accounts that still have chats or her: older deletions and any that failed half way. */
async function eraseLeftovers(pool, storage = r2) {
  const { rows } = await pool.query(
    `SELECT id FROM users u WHERE deleted_at IS NOT NULL
      AND (EXISTS (SELECT 1 FROM conversations WHERE user_id = u.id) OR EXISTS (SELECT 1 FROM user_companions WHERE user_id = u.id))`);
  let files = 0, done = 0;
  for (const { id } of rows) {
    try { files += await eraseUserData(pool, id, storage); done++; }
    catch (err) { console.error('[erase]', id, err.message); }
  }
  if (rows.length) console.log(`[erase] ${done}/${rows.length} deleted accounts cleaned, ${files} files`);
  return done;
}

module.exports = { eraseUserData, eraseLeftovers, ownFileKeys };
