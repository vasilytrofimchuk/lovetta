/**
 * A/B test «a taste before the paywall» (tracker #1772). New people split in two:
 *   paywall — the paywall right after sign-up, as before;
 *   taste   — her chat at once: three messages of his own, selfies from the library with her
 *             first and third reply (and whenever he asks), then the paywall.
 * No picture is generated here; her voice is, when he taps «play» (~1 cent, tts-api.js). Settings: taste_enabled, taste_pct. Turning it off stops both the
 * split and any messages left. Numbers: scripts/taste-report.js.
 */
const { logEvent } = require('./events');

const FREE_MESSAGES = 3;
const SELFIE_ON = [1, FREE_MESSAGES];
const SELFIE_LINE = 'I wanted you to see me right now 😊';
const NO_PHOTO_LINE = 'No picture on me this minute, but I am right here 😊 Tell me something about you?';

/** taste_enabled: true — everyone new, "test" — only our own test accounts, false — nobody. */
async function settings(db, userId) {
  const { rows } = await db.query(
    `SELECT key, value, (SELECT email LIKE 'conativer+%' FROM users WHERE id = $1) AS tester
       FROM app_settings WHERE key IN ('taste_enabled', 'taste_pct')`, [userId]);
  const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const pct = parseInt(map.taste_pct ?? 50, 10);
  const mode = String(map.taste_enabled);
  return {
    on: mode === 'true' || (mode === 'test' && rows[0].tester === true),
    pct: Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 50,
  };
}

/** At sign-up, once she is in his account. Never throws: a sign-up must not depend on a test. */
async function assignTaste(db, userId, companionId) {
  try {
    const { on, pct } = await settings(db, userId);
    if (!on) return null;
    const variant = Math.random() * 100 < pct ? 'taste' : 'paywall';
    const { rowCount } = await db.query(
      'INSERT INTO taste_test (user_id, companion_id, variant) VALUES ($1, $2, $3) ON CONFLICT (user_id) DO NOTHING', [userId, companionId, variant]);
    if (rowCount) logEvent(userId, 'taste_assigned', { variant }).catch(() => {});
    return variant;
  } catch (err) {
    console.warn('[taste] assign failed:', err.message);
    return null;
  }
}

/** What is left for him: { companionId, left } while he is in the taste half, else null. */
async function tasteLeft(db, userId) {
  try {
    const { rows: [t] } = await db.query("SELECT companion_id, used FROM taste_test WHERE user_id = $1 AND variant = 'taste'", [userId]);
    if (!t || !(await settings(db, userId)).on) return null;
    return { companionId: t.companion_id, left: Math.max(0, FREE_MESSAGES - t.used) };
  } catch (err) {
    console.warn('[taste] read failed:', err.message);
    return null;
  }
}

/** Takes one message; its number (1–3), or null when there is none left. Atomic: two at once count as two. */
async function takeMessage(db, userId, companionId) {
  if (!(await settings(db, userId)).on) return null;
  const { rows: [t] } = await db.query(
    `UPDATE taste_test SET used = used + 1 WHERE user_id = $1 AND companion_id = $2 AND variant = 'taste' AND used < $3 RETURNING used`,
    [userId, companionId, FREE_MESSAGES]);
  return t?.used || null;
}

/** The number of a message he has already spent, when its answer was lost and the app asks for it again (#2134). */
async function sameMessage(db, userId, companionId) {
  if (!(await settings(db, userId)).on) return null;
  const { rows: [t] } = await db.query(
    "SELECT used FROM taste_test WHERE user_id = $1 AND companion_id = $2 AND variant = 'taste'", [userId, companionId]);
  return t?.used || null;
}

/** Her reply never came: the message is his again. */
async function giveBack(db, userId) {
  await db.query('UPDATE taste_test SET used = GREATEST(used - 1, 0) WHERE user_id = $1', [userId]).catch(() => {});
}

/** A selfie of hers he has not seen, always of the modest level 0 (fits both stores); null when this reply goes without one. */
async function selfieFor(db, { userId, girl, n, asked }) {
  try {
    if (!asked && !SELFIE_ON.includes(n)) {
      const { rows } = await db.query(
        `SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id
          WHERE c.user_id = $1 AND m.role = 'assistant' AND m.media_type = 'image' AND m.media_url IS NOT NULL LIMIT 1`, [userId]);
      if (rows.length) return null;
    }
    const media = await require('./drops').unseenMedia(db, { userId, avatarUrl: girl.avatar_url, type: 'image', level: 0, tags: ['selfie'] });
    if (!media) console.warn(`[taste] no selfie for ${girl.name}`);
    return media;
  } catch (err) {
    console.warn('[taste] selfie failed:', err.message);
    return null;
  }
}

/**
 * Yes or no from the small model, in any language (#2203: the word lists knew English only, and in Russian or Spanish she
 * «sent» photos that were not there). About 0.01 cent. No answer in time — false, and the word lists decide alone.
 */
async function yes(question, text) {
  try {
    const { content } = await Promise.race([
      require('./ai').plainChatCompletion(`${question} Answer with one word: YES or NO.`, [{ role: 'user', content: `TEXT: ${String(text).slice(0, 600)}` }],
        { max_tokens: 4, temperature: 0, model: 'qwen/qwen3-235b-a22b-2507' }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('no answer in 4 s')), 4000).unref()),
    ]);
    return /^\W*yes\b/i.test(content || '');
  } catch (err) {
    console.warn('[taste] question failed:', err.message);
    return false;
  }
}
const asksForPhoto = (text) => yes('A man writes the TEXT to his girlfriend in a chat. The TEXT may be in any language or slang. Is he asking her to send or show a photo of herself (or to show herself, her body, clothes or something she has)?', text);
const actsAsIfSent = (text) => yes('A woman writes the TEXT to a man in a chat. The TEXT may be in any language. Does she write as if a photo of her were attached to this very message or being sent right now (for example "here you go", "look", "just took this one", "sending you a selfie", "this is me now")? Only offering a photo, or saying that there is none, is NO.', text);

/** What the photo really shows, so that her words match it. */
const seen = ({ tags }) => (tags?.length ? ` (it shows: ${tags.filter((t) => !['selfie', 'seductive'].includes(t)).slice(0, 12).join(', ')})` : '');

const promptFor = ({ n, selfie, asked = false }) => [
  selfie ? `\n\nA casual selfie of you is attached to this reply automatically${seen(selfie)}. Mention in one short sentence that you are sending it. Never name a place, clothes, object or activity in it that is not listed here, and do not claim it was taken during something you just told him about. Do not write any image or video tag.`
    : asked ? '\n\nHe asked for a photo and none can go out with this reply. Say so lightly in one short sentence (you have no picture to show him this minute) and go on with the talk. Never write as if a photo were attached: no "here", no "look", no "this is me". Do not write any image or video tag.'
    : '\n\nDo not offer or promise a photo or video in this reply and do not write any image or video tag.',
  n >= FREE_MESSAGES ? ' End with a warm question about him.' : '',
].join('');

module.exports = { FREE_MESSAGES, SELFIE_ON, SELFIE_LINE, assignTaste, tasteLeft, takeMessage, sameMessage, giveBack, selfieFor, promptFor, yes, asksForPhoto, actsAsIfSent, NO_PHOTO_LINE };
