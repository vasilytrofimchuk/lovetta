#!/usr/bin/env node
// Rate and caption the library pictures once (#1529): how much is shown (0–3), whether she is an
// adult and the frame is usable, and the line she would send it with. Videos take their source
// picture's answers. Stops at the money limit.
//   node server/tools/label-library.js [--limit N] [--max-usd 3]
const { Pool } = require('pg');

const arg = (name, def) => { const i = process.argv.indexOf(name); return i > 0 ? Number(process.argv[i + 1]) : def; };
const MODEL = 'qwen/qwen3-vl-30b-a3b-instruct';
const PROMPT = `Classify this picture. Answer with one line of JSON only:
{"level":0,"age":25,"usable":true,"caption":"","tags":[]}
level: 0 = fully dressed and not suggestive; 1 = swimwear, visible cleavage or a deep neckline, a very short outfit, mildly flirty; 2 = lingerie or clearly suggestive pose; 3 = nudity or sexual act.
age: your honest estimate, as one number, of how old the woman in the picture looks.
usable: false if the frame is black, blank, badly deformed, or shows more than one person.
caption: a short warm English line (max 12 words) the woman would send with this exact picture. No sexual words.
tags: up to 6 lowercase words for place, clothes, mood, activity.`;

// The model often breaks the tags array, so the fields are read one by one.
function parseRating(text) {
  const s = String(text || '');
  const num = (key) => { const m = s.match(new RegExp(`"${key}"\\s*:\\s*"?(\\d+)`)); return m ? Number(m[1]) : null; };
  const level = num('level'), age = num('age');
  if (level === null || age === null) throw new Error(`unreadable answer: ${s.slice(0, 120)}`);
  const caption = s.match(/"caption"\s*:\s*"((?:[^"\\]|\\.)*)"/)?.[1] || '';
  const tags = [...(s.split(/"tags"\s*:/)[1] || '').matchAll(/"([a-z][a-z -]{1,20})"/gi)].map((m) => m[1]);
  return { level, age, usable: !/"usable"\s*:\s*false/i.test(s), caption, tags };
}

async function rate(url) {
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    signal: AbortSignal.timeout(60000),
    headers: { Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: MODEL, max_tokens: 300, temperature: 0, usage: { include: true }, provider: { data_collection: 'deny' },
      messages: [{ role: 'user', content: [{ type: 'text', text: PROMPT }, { type: 'image_url', image_url: { url } }] }],
    }),
  });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return { ...parseRating(data.choices?.[0]?.message?.content), cost: data.usage?.cost || 0 };
}

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const maxUsd = arg('--max-usd', 3);
  const { rows } = await pool.query(
    `SELECT id, media_url FROM companion_media WHERE media_type = 'image' AND labeled_at IS NULL AND media_url LIKE 'http%'
       AND COALESCE(content_level, 2) < 9 ORDER BY created_at DESC LIMIT $1`, [arg('--limit', 100000)]);
  let spent = 0, done = 0, failed = 0, minors = 0;
  const queue = [...rows];
  const worker = async () => {
    for (let row = queue.shift(); row && spent < maxUsd; row = queue.shift()) {
      try {
        const r = await rate(row.media_url);
        spent += r.cost;
        // A face that reads as under 20 is never sent to anyone.
        const young = !(Number(r.age) >= 20);
        if (young) minors++;
        const level = young || r.usable === false ? 9 : Math.min(3, Math.max(0, Number(r.level) || 0));
        const tags = Array.isArray(r.tags) ? r.tags.slice(0, 6).map((t) => String(t).toLowerCase()) : [];
        await pool.query(
          `UPDATE companion_media SET content_level = $2, caption = COALESCE(caption, $3),
              tags = ARRAY(SELECT DISTINCT unnest(tags || $4::text[])), labeled_at = NOW() WHERE id = $1`,
          [row.id, level, String(r.caption || '').slice(0, 120) || null, tags]);
        done++;
      } catch (err) {
        if (++failed <= 5) console.warn('failed', row.id, err.message);
      }
      if ((done + failed) % 250 === 0) console.log(`${done} rated, ${failed} failed, $${spent.toFixed(3)}`);
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  const videos = await pool.query(
    `UPDATE companion_media v SET content_level = i.content_level, caption = i.caption, tags = i.tags, labeled_at = NOW()
       FROM companion_media i WHERE v.media_type = 'video' AND v.source_image_id = i.id AND i.labeled_at IS NOT NULL AND v.labeled_at IS NULL`);
  console.log(`done: ${done} rated, ${failed} failed, ${minors} held back as too young-looking, ${videos.rowCount} videos, $${spent.toFixed(3)}`);
  await pool.end();
}

main().catch((err) => { console.error(err.message); process.exit(1); });
