/**
 * Every picture and video is shown only after it passed the check (#1639): new ones as they are
 * made, ready ones the first time they are picked, everything else by the sweep. One verdict per
 * file (media_checks); a failed file stays in the library at level 9 and is never sent or shown.
 */
const { getPool } = require('./db');
const { checkMedia, describePortrait, sees } = require('./media-check');
const { fileFits, outfitSql } = require('./wardrobe');

let checker = checkMedia;
/** Tests replace the checker; null puts the real one back. */
function useChecker(fn) { checker = fn || checkMedia; }

// Without a key there is nothing to ask: local runs and tests only. The live app always asks.
const off = () => checker === checkMedia && !process.env.OPENROUTER_API_KEY && process.env.NODE_ENV !== 'production';

let eye = sees;
/** Tests replace it; null puts the real one back. */
function useEye(fn) { eye = fn || sees; }
/** Is the thing he asked for in the picture? null — could not be told: then nothing is held back over it (#2087). */
async function shows(url, thing) {
  if (eye === sees && (!process.env.OPENROUTER_API_KEY || !/^https?:\/\//.test(url || ''))) return null;
  try { return await eye(url, thing); } catch (err) {
    console.warn(`[media-check] not asked about ${thing}: ${String(err.message).slice(0, 200)}`);
    return null;
  }
}

/**
 * Hair and glasses of a portrait, read once and kept (#2078). Null when they cannot be read: the
 * photo is then made as before, a missing description never costs anybody a photo.
 */
async function portraitLook(url, pool = getPool(), { describe = describePortrait } = {}) {
  if (!pool || !url || !/^https?:/.test(url)) return null;
  const { rows: [known] } = await pool.query('SELECT hair, hair_text AS "hairText", glasses FROM portrait_looks WHERE url = $1', [url]);
  if (known) return known;
  if (describe === describePortrait && off()) return null;
  try {
    const seen = await describe(url);
    await pool.query('INSERT INTO portrait_looks (url, hair, hair_text, glasses) VALUES ($1, $2, $3, $4) ON CONFLICT (url) DO NOTHING',
      [url, seen.hair, seen.hairText, seen.glasses]);
    return seen;
  } catch (err) {
    console.error(`[portrait-look] not read: ${String(err.message).slice(0, 200)}`);
    return null;
  }
}

let errors = 0;
const stuck = new Map();
function broken(err) {
  console.error(`[media-check] not checked: ${String(err.message).slice(0, 200)}`);
  if (++errors === 5) {
    require('./tracker-alert').trackerAlert({ key: 'media-check', level: 'alert',
      text: `Проверка картинок и видео не работает (5 раз подряд): непроверенное людям не уходит. ${String(err.message).slice(0, 200)}` }).catch(() => {});
  }
}

/**
 * The verdict on a file, asked once and kept. Null when it could not be checked — the caller must
 * treat that as «do not show».
 */
async function verdict(url, type = 'image', pool = getPool(), { companionId = null } = {}) {
  if (!url) return null;
  if (off() || !/^https?:\/\//.test(url)) return { ok: true, reasons: [], level: null };
  const { rows: [known] } = await pool.query('SELECT ok, reasons, level, outfit FROM media_checks WHERE url = $1', [url]);
  if (known) return known;
  const reference = await portraitOf(pool, url, companionId);
  const hair = reference ? (await portraitLook(reference, pool))?.hair : null;
  let result = null;
  for (let attempt = 0; attempt < 2 && !result; attempt++) {
    try { result = await checker(url, type, { reference, hair }); } catch (err) {
      // A file that is not there is an answer, not an outage: keep it so the sweep moves on.
      if (/download (404|410)/.test(err.message)) result = { ok: false, reasons: ['missing'], level: 9, box: null };
      else if (attempt) broken(err);
    }
  }
  if (!result) return null;
  if (errors >= 5) require('./tracker-alert').trackerAlert({ key: 'media-check', level: 'ok', text: 'проверка картинок и видео снова работает' }).catch(() => {});
  errors = 0;
  await record(pool, url, type, result);
  return result;
}

/** Her portrait, to see that the file still shows her; null for a portrait itself or a file of nobody. */
async function portraitOf(pool, url, companionId) {
  const { rows: [girl] } = await pool.query(
    /^[0-9a-f-]{36}$/i.test(companionId || '')
      ? 'SELECT avatar_url FROM user_companions WHERE id = $2::uuid AND $1::text IS NOT NULL'
      : 'SELECT uc.avatar_url FROM companion_media cm JOIN user_companions uc ON uc.id = cm.companion_id WHERE cm.media_url = $1 AND $2::text IS NULL LIMIT 1',
    [url, /^[0-9a-f-]{36}$/i.test(companionId || '') ? companionId : null]);
  return girl?.avatar_url && girl.avatar_url !== url && /^https?:/.test(girl.avatar_url) ? girl.avatar_url : null;
}

async function record(pool, url, type, { ok, reasons, level, box, outfit = null }) {
  await pool.query(
    `INSERT INTO media_checks (url, media_type, ok, reasons, level, face_box, outfit) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (url) DO UPDATE SET ok = $3, reasons = $4, level = $5, face_box = $6, outfit = COALESCE($7, media_checks.outfit), checked_at = NOW()`,
    [url, type, ok, reasons, level, box, outfit]);
  // The library's level is what every query filters on: failed files go to 9, and a passed one is
  // never rated milder than what was actually seen in it.
  await pool.query(
    `UPDATE companion_media SET content_level = CASE WHEN $2 THEN GREATEST(COALESCE(content_level, 0), $3::int) ELSE 9 END, outfit = ${outfitSql('COALESCE($4::text, outfit)', 'prompt')} WHERE media_url = $1 AND ($3::int IS NOT NULL OR NOT $2::boolean)`,
    [url, ok, level, outfit]);
  // A girl's own copy of the clip is what her chat and card play; the file itself stays filed.
  if (!ok && type === 'video') await pool.query('UPDATE user_companions SET video_url = NULL WHERE video_url = $1', [url]);
  if (!ok) console.warn(`[media-check] held back (${reasons.join(',')}): ${url}`);
}

/** `maxLevel` — a limit of wardrobe.js: the first look may see more than the library knew, so it is applied again here. */
const passed = async (url, type, pool, maxLevel = 9) => {
  const v = await verdict(url, type, pool);
  return v?.ok === true && fileFits(maxLevel, v);
};

/** The first of these library rows that passes; at most `tries` are looked at. */
async function firstPassed(pool, rows, maxLevel = 9, tries = 4) {
  for (const row of rows.slice(0, tries)) {
    if (await passed(row.media_url, row.media_type || 'image', pool, maxLevel)) return row;
  }
  return null;
}

/** Nothing is ever generated from a face the check read as a child's. */
async function assertAdultFace(url, pool = getPool()) {
  if (!pool || !url) return;
  const { rows } = await pool.query("SELECT 1 FROM media_checks WHERE url = $1 AND NOT ok AND reasons && ARRAY['looks_young']", [url]);
  if (rows.length) throw new Error('content_policy: the reference face reads as a minor');
}

/** Characters and faces go out without a clip that failed the check: the still is shown instead. */
async function withoutFailedVideos(pool, rows) {
  const urls = rows.map((r) => r.video_url).filter(Boolean);
  if (!urls.length) return rows;
  const { rows: bad } = await pool.query('SELECT url FROM media_checks WHERE url = ANY($1) AND NOT ok', [urls]);
  const failed = new Set(bad.map((b) => b.url));
  for (const row of rows) if (failed.has(row.video_url)) row.video_url = null;
  return rows;
}

/**
 * The background part: what was filed since the check exists and nobody has picked yet, and — once
 * switched on (media_check_backfill) — everything older, a small batch at a time.
 */
async function sweepChecks(pool = getPool(), { limit = 20 } = {}) {
  if (!pool || off()) return 0;
  const { rows: [all] } = await pool.query("SELECT 1 FROM app_settings WHERE key = 'media_check_backfill' AND value::text = 'true'");
  const { rows } = await pool.query(
    `SELECT q.url, q.type FROM (SELECT cm.media_url AS url, cm.media_type AS type FROM companion_media cm
      WHERE cm.media_url LIKE 'http%' AND NOT EXISTS (SELECT 1 FROM media_checks k WHERE k.url = cm.media_url)
        AND ($2 OR cm.holiday IS NOT NULL OR cm.created_at > (SELECT applied_at FROM _migrations WHERE name = 'v92_media_checks'))
     UNION ALL
     SELECT a.url, a.type FROM (
       SELECT image_url AS url, 'image' AS type FROM custom_avatars WHERE is_active
       UNION SELECT video_url, 'video' FROM custom_avatars WHERE is_active AND video_url IS NOT NULL
       UNION SELECT avatar_url, 'image' FROM companion_templates WHERE is_active
       UNION SELECT video_url, 'video' FROM companion_templates WHERE is_active AND video_url IS NOT NULL
     ) a WHERE a.url LIKE 'http%' AND NOT EXISTS (SELECT 1 FROM media_checks k WHERE k.url = a.url)
     ) q WHERE q.url <> ALL($3::text[])
     LIMIT $1`, [limit, !!all, [...stuck].filter(([, n]) => n >= 3).map(([url]) => url)]);
  // A file the check keeps choking on must not hold up the ones behind it.
  for (const row of rows) if (!await verdict(row.url, row.type, pool)) stuck.set(row.url, (stuck.get(row.url) || 0) + 1);
  return rows.length;
}

module.exports = { shows, useEye, portraitLook, record, verdict, passed, firstPassed, withoutFailedVideos, assertAdultFace, sweepChecks, useChecker };
