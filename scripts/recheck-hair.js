/**
 * Photos and clips made before #2078 often lost the unusual hair of the portrait (red, pink, violet,
 * silver came out brown or blonde). Judge them again: what fails goes to level 9 and is not sent any
 * more, nothing is deleted. Holiday pictures come first; the holiday job makes the missing ones anew.
 *   node scripts/recheck-hair.js            — show how many there are
 *   node scripts/recheck-hair.js --run      — judge them
 */
const { getPool } = require('../server/src/db');
const gate = require('../server/src/media-gate');
const { checkMedia } = require('../server/src/media-check');

(async () => {
  const pool = getPool();
  const { rows: faces } = await pool.query(
    `SELECT DISTINCT avatar_url AS url FROM user_companions WHERE is_active AND style IS DISTINCT FROM 'anime' AND avatar_url LIKE 'http%'`);
  const looks = new Map();
  for (const { url } of faces) {
    const look = await gate.portraitLook(url, pool);
    if (look && !/^(?:black|brown|blonde)$/.test(look.hair)) looks.set(url, look);
  }
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (cm.media_url) cm.media_url AS url, cm.media_type AS type, cm.holiday, uc.avatar_url AS face
       FROM companion_media cm JOIN user_companions uc ON uc.id = cm.companion_id JOIN media_checks k ON k.url = cm.media_url
      WHERE k.ok AND uc.avatar_url = ANY($1) AND cm.media_url <> uc.avatar_url
        AND NOT EXISTS (SELECT 1 FROM user_companions v WHERE v.video_url = cm.media_url)`, [[...looks.keys()]]);
  rows.sort((a, b) => !!b.holiday - !!a.holiday);
  console.log(`portraits ${faces.length}, unusual hair ${looks.size}, files to judge ${rows.length} (holiday ${rows.filter((r) => r.holiday).length})`);
  if (!process.argv.includes('--run')) return pool.end();
  const count = { ok: 0, failed: 0, holiday: 0, unread: 0 };
  for (const row of rows) {
    try {
      const v = await checkMedia(row.url, row.type, { reference: row.face, hair: looks.get(row.face).hair });
      // Only the hair is judged here, and this reason alone leaves pictures already received in the chat.
      if (!v.reasons.includes('other_hair')) { count.ok++; continue; }
      await gate.record(pool, row.url, row.type, { ...v, reasons: ['other_hair'] });
      count.failed++;
      if (row.holiday) count.holiday++;
    } catch (err) { count.unread++; console.error(String(err.message).slice(0, 120)); }
  }
  console.log(JSON.stringify(count));
  await pool.end();
})().catch((err) => { console.error(err.message); process.exit(1); });
