#!/usr/bin/env node
/**
 * Two modest selfies for every face people can choose, so the «taste before the paywall» test always
 * has something to send (#2203). In production, inside the lovetta container:
 *   node scripts/make-selfies.js make 3.2     makes what is missing; the number is the most it may spend, $
 *   node scripts/make-selfies.js show         what waits for a look: id, face, url
 *   node scripts/make-selfies.js ok id,id     these may be sent
 *   node scripts/make-selfies.js no id,id     these never will be
 * A new picture is hidden (level 9) until someone has looked at it and said ok.
 */
if (process.env.HEROKU_ENV_B64) Object.assign(process.env, JSON.parse(Buffer.from(process.env.HEROKU_ENV_B64, 'base64')));
const { getPool } = require('../server/src/db');

const NEED = 2;
const HIDDEN = 9;
const MARK = 'Selfie Library'; // the inactive girls these pictures are filed under
const AT_ONCE = 8;
const SCENES = [
  'casual selfie by a bright window at home, cream knitted sweater, soft smile, morning light',
  'selfie in a small cafe, light denim jacket over a white t-shirt, coffee cup in hand, cheerful smile',
  'selfie at home on the sofa, soft grey hoodie, relaxed smile, warm evening lamp',
  'selfie on a walk in a city park, beige coat, playful smile, daylight',
];

const FACES = `
  WITH faces AS (
    SELECT avatar_url AS url, CASE WHEN style = 'anime' THEN 'anime' ELSE 'realistic' END AS style FROM companion_templates WHERE is_active
    UNION
    SELECT image_url, CASE WHEN style = 'anime' THEN 'anime' ELSE 'realistic' END FROM custom_avatars WHERE is_active)
  SELECT f.*, (SELECT COUNT(*)::int FROM companion_media cm JOIN user_companions uc ON uc.id = cm.companion_id
                WHERE uc.avatar_url = f.url AND cm.media_type = 'image' AND cm.holiday IS NULL
                  AND NOT EXISTS (SELECT 1 FROM media_checks k WHERE k.url = cm.media_url AND NOT k.ok)
                  AND (COALESCE(cm.content_level, 2) = 0 OR (uc.name = $1 AND cm.content_level = ${HIDDEN}))) AS have
    FROM faces f
   WHERE f.url LIKE 'http%' AND NOT EXISTS (SELECT 1 FROM media_checks k WHERE k.url = f.url AND NOT k.ok)
   ORDER BY f.url`;

const WAITING = `
  SELECT cm.id, left(cm.id::text, 8) AS short, uc.avatar_url AS face, cm.media_url AS url
    FROM companion_media cm JOIN user_companions uc ON uc.id = cm.companion_id
   WHERE uc.name = $1 AND cm.content_level = ${HIDDEN}
     AND NOT EXISTS (SELECT 1 FROM media_checks k WHERE k.url = cm.media_url AND NOT k.ok)
   ORDER BY uc.avatar_url, cm.created_at`;

async function girlFor(pool, face) {
  const { rows: [known] } = await pool.query('SELECT id FROM user_companions WHERE name = $1 AND avatar_url = $2', [MARK, face.url]);
  if (known) return known.id;
  const { rows: [girl] } = await pool.query(
    `INSERT INTO user_companions (user_id, name, personality, avatar_url, style, is_active)
     SELECT id, $1, 'library', $2, $3, FALSE FROM users WHERE email LIKE 'conativer+%' AND deleted_at IS NULL ORDER BY created_at LIMIT 1 RETURNING id`,
    [MARK, face.url, face.style]);
  return girl.id;
}

async function spentSince(pool, since) {
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(s.cost_usd), 0)::float AS usd FROM generation_spend s JOIN user_companions uc ON uc.id = s.companion_id
      WHERE uc.name = $1 AND s.created_at >= $2`, [MARK, since]);
  return rows[0].usd;
}

async function make(pool, limit) {
  const since = new Date();
  const { generateCharacterImage } = require('../server/src/ai');
  const { rows } = await pool.query(FACES, [MARK]);
  const jobs = [];
  for (const [i, face] of rows.entries()) {
    if (face.have >= NEED) continue;
    const companionId = await girlFor(pool, face);
    // Never a scene she already has: two near-identical photos in three replies look like a fault.
    const { rows: old } = await pool.query('SELECT prompt FROM companion_media WHERE companion_id = $1 AND content_level < $2', [companionId, HIDDEN]);
    const fresh = SCENES.filter((_, k) => !old.some((o) => o.prompt === SCENES[k]));
    for (let n = face.have; n < NEED; n++) jobs.push({ companionId, url: face.url, prompt: fresh[(i + n) % fresh.length] });
  }
  console.log(`missing: ${jobs.length}`);
  let next = 0;
  let made = 0;
  let stopped = false;
  const work = async () => {
    while (next < jobs.length && !stopped) {
      const job = jobs[next++];
      if (await spentSince(pool, since) >= limit) { stopped = true; console.log('limit reached'); return; }
      try {
        const r = await generateCharacterImage(job.url, job.prompt, { companionId: job.companionId, platform: 'playstore' });
        await pool.query(`UPDATE companion_media SET content_level = ${HIDDEN} WHERE media_url = $1`, [r.url]);
        made++;
      } catch (err) { console.log(`failed ${job.companionId}: ${err.message.slice(0, 160)}`); }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, work));
  console.log(`made ${made}, spent $${(await spentSince(pool, since)).toFixed(2)}`);
}

async function judge(pool, ok, ids) {
  const { rows } = await pool.query(WAITING, [MARK]);
  const chosen = rows.filter((r) => ids.includes(r.short));
  for (const m of chosen) {
    if (ok) await pool.query('UPDATE companion_media SET content_level = COALESCE((SELECT level FROM media_checks WHERE url = $2), 0) WHERE id = $1', [m.id, m.url]);
    else {
      await pool.query(
        `INSERT INTO media_checks (url, media_type, ok, reasons, level) VALUES ($1, 'image', FALSE, '{by_hand}', ${HIDDEN})
         ON CONFLICT (url) DO UPDATE SET ok = FALSE, reasons = '{by_hand}', level = ${HIDDEN}, checked_at = NOW()`, [m.url]);
    }
  }
  console.log(`${ok ? 'ok' : 'no'}: ${chosen.length} of ${ids.length}`);
}

async function main() {
  const pool = getPool();
  const [cmd, arg = ''] = process.argv.slice(2);
  const ids = arg.split(',').map((s) => s.trim()).filter(Boolean);
  if (cmd === 'make' && Number(arg) > 0) return make(pool, Number(arg));
  if (cmd === 'show') return (await pool.query(WAITING, [MARK])).rows.forEach((r) => console.log(`${r.short} ${r.face} ${r.url}`));
  if ((cmd === 'ok' || cmd === 'no') && ids.length) return judge(pool, cmd === 'ok', ids);
  console.log('usage: make-selfies.js make <max $> | show | ok <ids> | no <ids>');
}
main().then(() => process.exit(0), (err) => { console.error(err.message); process.exit(1); });
