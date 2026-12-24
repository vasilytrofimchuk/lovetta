/**
 * The media library (companion_media): every photo and video ever made for a girl stays here and
 * is sent again to others. ai.js files each generation the moment it exists; callers may add
 * tags and the like afterwards; sweepLibrary picks up anything that slipped through (#1525).
 * Nothing is ever deleted from it.
 */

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
  if (known) return known.id;
  const { rows: [added] } = await pool.query(
    `INSERT INTO companion_media (companion_id, media_url, media_type, prompt, tags, cost_usd, content_level, source_image_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [companionId, url, type, prompt || '', tags, cost || 0, level, sourceImageId]);
  return added.id;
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
     INSERT INTO companion_media (companion_id, media_url, media_type, prompt, created_at)
     SELECT DISTINCT ON (s.url) uc.id, s.url,
            CASE WHEN s.url ~ '/videos/' THEN 'video' ELSE 'image' END, '', s.created_at
       FROM seen s
       -- the girl the file was made for (its folder), else the girl of the chat
       JOIN user_companions uc ON uc.id::text = COALESCE(
              (SELECT x.id::text FROM user_companions x WHERE x.id::text = substring(s.url FROM '/(?:images|videos)/([0-9a-f-]{36})/')),
              s.companion_id::text)
      WHERE NOT EXISTS (SELECT 1 FROM companion_media cm WHERE cm.media_url = s.url)
      ORDER BY s.url, s.created_at`,
    [OWN_MEDIA]);
  if (rowCount) console.log(`[library] added ${rowCount} files the library was missing`);
  return rowCount;
}

module.exports = { addToLibrary, sweepLibrary };
