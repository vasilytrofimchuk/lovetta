/**
 * The media library (companion_media): every photo and video ever made for a girl stays here and
 * is sent again to others. ai.js files each generation the moment it exists; callers may add
 * tags and the like afterwards; sweepLibrary picks up anything that slipped through (#1525).
 * Nothing is ever deleted from it.
 */

const { outfitSql } = require('./wardrobe');

async function addToLibrary(pool, { companionId, url, type, prompt = '', tags = [], cost = 0, level = null, sourceImageId = null }) {
  if (!pool || !companionId || !url) return null;
  const { rows: [known] } = await pool.query(
    `UPDATE companion_media SET
        prompt = CASE WHEN $2 <> '' THEN $2 ELSE prompt END,
        tags = CASE WHEN cardinality($3::text[]) > 0 THEN $3::text[] ELSE tags END,
        content_level = COALESCE($4, content_level),
        source_image_id = COALESCE($5, source_image_id)
      WHERE media_url = $1 RETURNING id`,
    [url, prompt || '', tags, level, sourceImageId]);
  if (known) return ruled(pool, url, known.id);
  const { rows: [added] } = await pool.query(
    `INSERT INTO companion_media (companion_id, media_url, media_type, prompt, tags, cost_usd, content_level, source_image_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [companionId, url, type, prompt || '', tags, cost || 0, level, sourceImageId]);
  return ruled(pool, url, added.id);
}

/** What the check saw outranks what the caller assumed about the file (#1639). */
async function ruled(pool, url, id) {
  await pool.query(
    `UPDATE companion_media m SET content_level = CASE WHEN k.ok THEN GREATEST(COALESCE(m.content_level, 0), COALESCE(k.level, 0)) ELSE 9 END,
            outfit = ${outfitSql('COALESCE(k.outfit, m.outfit)', 'm.prompt')}
       FROM media_checks k WHERE m.id = $1 AND k.url = $2 AND (k.level IS NOT NULL OR NOT k.ok)`, [id, url]);
  return id;
}

// Her own files live under images/<companionId>/ and videos/<companionId>/; the ready-made avatar
// and template clips do not, and are not generations.
const OWN_MEDIA = '/(images|videos)/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/';

/** Files any media seen in a chat or a gift that the library does not have yet. */
async function sweepLibrary(pool) {
  const { rowCount } = await pool.query(
    `WITH seen AS (
       SELECT m.media_url AS url, m.created_at, c.companion_id
         FROM messages m JOIN conversations c ON c.id = m.conversation_id
        WHERE m.media_url ~ $1
       UNION ALL
       SELECT v.url, g.updated_at, g.companion_id
         FROM subscription_gifts g, LATERAL (VALUES (g.image_url), (g.video_url)) v(url)
        WHERE v.url ~ $1
     )
     , missing AS (
       SELECT DISTINCT ON (s.url) s.url, s.created_at, s.companion_id,
              substring(s.url FROM '/(?:images|videos)/([0-9a-f-]{36})/')::uuid AS folder_id
         FROM seen s
        WHERE NOT EXISTS (SELECT 1 FROM companion_media cm WHERE cm.media_url = s.url)
        ORDER BY s.url, s.created_at
     )
     INSERT INTO companion_media (companion_id, media_url, media_type, prompt, created_at)
     -- the girl the file was made for (its folder), else the girl of the chat
     SELECT COALESCE(own.id, chat.id), x.url,
            CASE WHEN x.url ~ '/videos/' THEN 'video' ELSE 'image' END, '', x.created_at
       FROM missing x
       LEFT JOIN user_companions own ON own.id = x.folder_id
       LEFT JOIN user_companions chat ON chat.id = x.companion_id
      WHERE COALESCE(own.id, chat.id) IS NOT NULL`,
    [OWN_MEDIA]);
  if (rowCount) console.log(`[library] added ${rowCount} files the library was missing`);
  return rowCount;
}

module.exports = { addToLibrary, sweepLibrary };
