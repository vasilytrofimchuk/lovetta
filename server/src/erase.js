/**
 * A deleted account is made nameless, not destroyed (#1519, owner 24.12): his identity and contact
 * channels go; the chats stay without names to fix bugs and improve the service; photos and videos
 * are NEVER deleted — they are the library sent again to others.
 */

const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.\p{L}{2,}/gu;
const LINK = /\bhttps?:\/\/\S+|\bwww\.\S+/gi;
const HANDLE = /(^|[\s(])@[A-Za-z0-9_.]{3,}/g;
const PHONE = /(?<![\p{L}\p{N}])\+?\d[\d ().-]{5,}\d(?![\p{L}\p{N}])/gu;
// No «i» flag: with it \p{Lu} matches small letters too and «call me and…» would make «and» a name.
const SAID_NAME = [/\b[Mm]y name(?: is|'s|’s)\s+(\p{Lu}[\p{Ll}'-]{2,})/gu, /\b(?:[Cc]all me|I am called|I'm called)\s+(\p{Lu}[\p{Ll}'-]{2,})/gu,
  /(?:[Мм]еня зовут|[Мм]о[её] имя)\s+(\p{Lu}[\p{Ll}-]{2,})/gu, /\b[Mm]e llamo\s+(\p{Lu}[\p{Ll}-]{2,})/gu, /\b[Ii]ch heiße\s+(\p{Lu}[\p{Ll}-]{2,})/gu];
// Ordinary words that show up in sign-in names and after «call me».
const NOT_NAMES = new Set(('and not the you your yours over more less name anything something nothing king queen man men boy girl rich white black ' +
  'baby babe daddy honey sir master later what when where who why how tonight tomorrow today back please crazy mine love lover sweetie darling ' +
  'for with from that this but are was can will just all any one two new old big little good bad yes now here there again always never ' +
  'mister miss lady lord boss dear sweet hot cool real true free best first last day night time life home work').split(' '));

/** Names he gave in his own words. */
function saidNames(texts) {
  const names = new Set();
  for (const t of texts) for (const re of SAID_NAME) for (const m of String(t || '').matchAll(re)) names.add(m[1]);
  return [...names];
}

function scrub(text, names = []) {
  if (!text) return text;
  let out = String(text).replace(EMAIL, '[email]').replace(LINK, '[link]').replace(HANDLE, '$1[handle]')
    .replace(PHONE, (m) => (m.replace(/\D/g, '').length >= 7 ? '[phone]' : m));
  for (const name of names) {
    const safe = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${safe}(?![\\p{L}\\p{N}])`, 'giu'), '[name]');
  }
  return out;
}

async function namesOf(db, userId) {
  const { rows: [u] } = await db.query(
    `SELECT u.display_name, u.email, p.display_name AS profile_name FROM users u LEFT JOIN user_profile p ON p.user_id = u.id WHERE u.id = $1`, [userId]);
  const { rows: said } = await db.query(
    `SELECT m.content FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.user_id = $1 AND m.role = 'user'`, [userId]);
  const { rows: facts } = await db.query(
    `SELECT cm.fact FROM companion_memories cm JOIN conversations c ON c.id = cm.conversation_id WHERE c.user_id = $1 AND cm.fact ILIKE '%name is%'`, [userId]);
  const { rows: girls } = await db.query('SELECT name FROM user_companions WHERE user_id = $1', [userId]);
  const hers = new Set(girls.map((g) => g.name.toLowerCase()));
  const all = [u?.display_name, u?.profile_name, ...saidNames(said.map((r) => r.content)),
    ...facts.map((f) => f.fact.match(/name is\s+(\p{Lu}[\p{L}'-]{2,})/iu)?.[1])]
    .flatMap((n) => String(n || '').split(/\s+/));
  return [...new Set(all.filter((n) => n.length >= 3 && !hers.has(n.toLowerCase()) && !NOT_NAMES.has(n.toLowerCase())))];
}

// table, text column, rows belonging to user $1
const TEXTS = [
  ['messages', 'content', 'conversation_id IN (SELECT id FROM conversations WHERE user_id = $1)'],
  ['messages', 'context_text', 'conversation_id IN (SELECT id FROM conversations WHERE user_id = $1)'],
  ['user_companions', 'personality', 'user_id = $1'],
  ['user_companions', 'backstory', 'user_id = $1'],
  ['content_reports', 'details', 'user_id = $1'],
  ['app_feedback', 'feedback', 'user_id = $1'],
  ['support_messages', 'content', 'chat_id IN (SELECT id FROM support_chats WHERE user_id = $1)'],
];

// Who he is and how to reach him, and notes made about him.
const DROP = ['user_profile', 'user_preferences', 'companion_emails', 'push_subscriptions', 'apns_subscriptions', 'fcm_subscriptions', 'refresh_tokens'];

/** All or nothing. Safe to run again. */
async function anonymizeAccount(pool, userId) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const names = await namesOf(db, userId);
    for (const [table, column, where] of TEXTS) {
      const { rows } = await db.query(`SELECT id, ${column} AS text FROM ${table} WHERE ${where} AND ${column} <> ''`, [userId]);
      for (const row of rows) {
        const clean = scrub(row.text, names);
        if (clean !== row.text) await db.query(`UPDATE ${table} SET ${column} = $2 WHERE id = $1`, [row.id, clean]);
      }
    }
    // Copies of the same words that nothing needs for bugs: her memory of him, summaries, report snapshots.
    for (const table of ['companion_memories', 'conversation_summaries']) {
      await db.query(`DELETE FROM ${table} WHERE conversation_id IN (SELECT id FROM conversations WHERE user_id = $1)`, [userId]);
    }
    await db.query(`UPDATE content_reports SET context_messages = NULL WHERE user_id = $1`, [userId]);
    for (const table of DROP) await db.query(`DELETE FROM ${table} WHERE user_id = $1`, [userId]);
    // No consent and no mail: background jobs never write to a deleted account.
    await db.query(
      `UPDATE users SET email = NULL, real_email = NULL, google_id = NULL, apple_id = NULL, password_hash = NULL, display_name = NULL,
         avatar_url = NULL, verify_token = NULL, reset_token = NULL, ip_address = NULL, city = NULL, user_agent = NULL, ts_click_id = NULL,
         marketing_unsubscribed = TRUE, email_disabled = TRUE, ai_named_consent_at = NULL, ai_consent_declined_at = NOW(),
         deleted_at = COALESCE(deleted_at, NOW())
       WHERE id = $1`, [userId]);
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    db.release();
  }
}

module.exports = { anonymizeAccount, scrub, saidNames };
