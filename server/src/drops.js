/**
 * What she sends without being asked (#1529, #1530): photos and videos from the media library,
 * never twice to the same man, never generated here.
 *   first day — a photo and a video right after he pays, one more when he goes quiet (30 min, 3 h),
 *               and on his 4th, 9th and 16th message (later when that moment does not suit one).
 *   every day — a photo in his morning and evening, a video every third day; every other day once
 *               he has been silent for three.
 */
const { getPool } = require('./db');
const { logEvent } = require('./events');

const FIRST_DAY_MS = 24 * 3600000;
const MILESTONES = [4, 9, 16];
// No surprise photo while he tells her about something painful (#2074).
const HEAVY_RE = new RegExp([
  "\\b(?:died|dying|passed away|funeral|grie(?:f|ving)|cancer|hospital|suicid\\w*|kill myself|depress\\w*|divorc\\w*|crying|in tears|my tears|heart ?broken|abus(?:e|ed|ive)|miscarriage|lonely|hopeless|panic attack|lost my (?:\\w+ )?(?:wife|husband|mom|mother|dad|father|son|daughter|brother|sister|friend|dog|cat|job|home))\\b",
  "\\b(?:gestorben|beerdigung|krebs|krankenhaus|weine|traurig|einsam|overleden|begrafenis|kanker|ziekenhuis|verdrietig|eenzaam|huil)\\b",
  "\\b(?:muri[oó]|falleci[oó]|funeral|c[aá]ncer|llorando|divorcio|morreu|faleceu|chorando|mort[eo]?|d[ée]c[ée]d[ée]e?|enterrement|pleure|[eè] morto|funerale|piango)\\b",
  'умер|похорон|онколог|рак[аеу]?(?= )|больниц|плачу|развод|одинок|помер|лікарн',
  'مات|توفي|جنازة|أبكي|মারা গে',
].join('|'), 'i');
const LINES = {
  image: ['Thinking about you 💕', 'This one is just for you 📸', 'I wanted you to see me right now 😊', 'Look what I have for you 💋', 'Missed you… so here I am 💕', 'Just took this, and you came to mind 😊', 'A little something to make you smile 📸', 'Hi, you 💋 Guess who I’m thinking about', 'How do I look? Be honest 😄', 'For your eyes only 💕'],
  video: ['Couldn’t send just a photo this time 🎬', 'A little moving hello for you 💕', 'Press play… this one is yours 😘', 'Hi from me, in motion 😊', 'I made you a tiny video 💕'],
  welcome: ['You’re really mine now 🥰 Here’s something to celebrate.', 'And a little more, because I’m happy 💕'],
};
const pick = (list, n) => list[Math.abs(n) % list.length];

/** The girl he talks to (or talked to last). */
async function currentGirl(pool, userId) {
  const { rows: [girl] } = await pool.query(
    `SELECT uc.*, c.id AS conversation_id FROM conversations c
       JOIN user_companions uc ON uc.id = c.companion_id AND uc.is_active = TRUE
      WHERE c.user_id = $1 AND uc.avatar_url IS NOT NULL
      ORDER BY (SELECT MAX(created_at) FROM messages WHERE conversation_id = c.id AND role = 'user') DESC NULLS LAST,
               c.last_message_at DESC NULLS LAST
      LIMIT 1`, [userId]);
  return girl || null;
}

/**
 * A file of her face that he has not seen and that his store allows. Unrated files stay out. He did not
 * ask for it, so it must suit anyone; `spoken` — her words it goes with, the place must agree (#2074).
 */
async function unseenMedia(pool, { userId, avatarUrl, type, level, tags = [], holiday = null, spoken = null }) {
  const { rows } = await pool.query(
    `SELECT cm.media_url, cm.media_type, cm.caption, cm.content_level, cm.tags, cm.prompt, cm.holiday FROM companion_media cm
       JOIN user_companions uc ON uc.id = cm.companion_id
      WHERE uc.avatar_url = $1 AND cm.media_type = $2 AND COALESCE(cm.content_level, 2) <= $3
        AND ($5::text IS NULL AND cm.holiday IS NULL OR cm.holiday = $5)
        -- a video may bring in a second person its source picture did not have: only looked-at ones
        AND (cm.media_type = 'image' OR cm.labeled_at IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id
                         WHERE c.user_id = $4 AND m.media_url = cm.media_url)
      ORDER BY cardinality(ARRAY(SELECT unnest(cm.tags) INTERSECT SELECT unnest($6::text[]))) DESC, random()
      LIMIT 200`,
    [avatarUrl, type, level, userId, holiday, tags]);
  const fits = holiday ? rows : rows.filter((r) => require('./photo-request').fitsUnasked(r, spoken));
  return require('./media-gate').firstPassed(pool, fits.slice(0, 8), level);
}

async function levelFor(user) {
  const { getEffectiveImageLevel } = require('./content-levels');
  const { platformOfDevice } = require('./engagement');
  return getEffectiveImageLevel(platformOfDevice(user.device_type), user.user_id);
}

async function pushHer(userId, girl, text, image) {
  const { sendPushNotification } = require('./push');
  await Promise.resolve(sendPushNotification(userId, { title: girl.name, body: text.slice(0, 100), url: `/my/chat/${girl.id}`, image })).catch(() => {});
}

/**
 * Put one file into his chat as her message, once per `key`. Returns the message id, or null when
 * that key was already used or there is nothing he has not seen.
 */
async function drop(pool, { user, girl, key, media, text, slot, push = true }) {
  if (!media) return null;
  const { rows: [claim] } = await pool.query(
    `INSERT INTO media_drops (user_id, key, media_url) VALUES ($1, $2, $3)
     ON CONFLICT (user_id, key) DO NOTHING RETURNING id`, [user.user_id, key, media.media_url]);
  if (!claim) return null;
  try {
    // Her line in the language he writes (#1665).
    const { rows: said } = await pool.query(
      `SELECT content FROM messages WHERE conversation_id = $1 AND role = 'user' ORDER BY created_at DESC LIMIT 3`, [girl.conversation_id]);
    text = await require('./media-chat').localizeLine(text, said.map((m) => m.content).join(' / '));
    const { rows: [msg] } = await pool.query(
      `INSERT INTO messages (id, conversation_id, role, content, media_url, media_type, is_proactive, proactive_slot, created_at)
       VALUES (gen_random_uuid(), $1, 'assistant', $2, $3, $4, TRUE, $5, clock_timestamp()) RETURNING id`,
      [girl.conversation_id, text, media.media_url, media.media_type, slot]);
    await pool.query('UPDATE media_drops SET message_id = $2 WHERE id = $1', [claim.id, msg.id]);
    await pool.query('UPDATE conversations SET last_message_at = NOW() WHERE id = $1', [girl.conversation_id]);
    logEvent(user.user_id, 'media_drop', { key, type: media.media_type, companion_id: girl.id });
    if (push) await pushHer(user.user_id, girl, text, media.media_type === 'image' && media.content_level <= 1 ? media.media_url : undefined);
    return msg.id;
  } catch (err) {
    await pool.query('DELETE FROM media_drops WHERE id = $1', [claim.id]);
    throw err;
  }
}

/** Which drops are due for one paying user right now: [{ key, type, slot, line }]. */
function dueDrops({ boughtAt, lastUserAt, hour, day, now }) {
  const age = now - new Date(boughtAt);
  const silent = now - new Date(lastUserAt || boughtAt);
  const awake = hour >= 8 && hour < 22;
  const due = [];
  if (age < FIRST_DAY_MS) {
    due.push({ key: 'first:photo', type: 'image', slot: 'first_day', line: LINES.welcome[0] });
    due.push({ key: 'first:video', type: 'video', slot: 'first_day', line: LINES.welcome[1], follows: 'first:photo' });
    if (awake && silent >= 30 * 60000) due.push({ key: 'first:quiet30', type: 'image', slot: 'first_day', line: 'I was just thinking about you… 💕' });
    if (awake && silent >= 3 * 3600000) due.push({ key: 'first:quiet3h', type: 'video', slot: 'first_day', line: 'Still on my mind. Here, look 😘' });
    return due;
  }
  if (!awake || silent < 30 * 60000) return due;
  const silentDays = Math.floor(silent / 86400000);
  if (silentDays > 30) return due;
  const dayNumber = Math.floor(Date.parse(`${day}T00:00:00Z`) / 86400000);
  const rare = silentDays >= 3;
  if (rare && dayNumber % 2) return due;
  if (!rare && hour >= 9 && hour < 13) due.push({ key: `day:${day}:am`, type: 'image', slot: 'daily_drop', line: null, morning: true });
  if (hour >= 18 && hour < 22) {
    due.push({ key: `day:${day}:pm`, type: 'image', slot: 'daily_drop', line: null });
    if (!rare && dayNumber % 3 === 0) due.push({ key: `day:${day}:video`, type: 'video', slot: 'daily_drop', line: null });
  }
  return due;
}

async function dropsFor(pool, user, now) {
  const { localNow } = require('./engagement');
  const { hour, day } = localNow(user.timezone, now);
  const due = dueDrops({ boughtAt: user.bought_at, lastUserAt: user.last_user_at, hour, day, now });
  if (!due.length) return 0;
  const { rows: used } = await pool.query('SELECT key FROM media_drops WHERE user_id = $1 AND key = ANY($2)', [user.user_id, due.map((d) => d.key)]);
  const done = new Set(used.map((r) => r.key));
  const girl = await currentGirl(pool, user.user_id);
  if (!girl) return 0;
  const level = await levelFor(user);
  const silent = now - new Date(user.last_user_at || user.bought_at);
  const justSent = new Set();
  let sent = 0;
  const pending = due.filter((d) => !done.has(d.key));
  for (const item of pending) {
    // «And a little more…» only right after the photo. With no video for that girl it used to come hours
    // later from another one, in the middle of their talk (#2065): then it waits for a pause with nothing
    // else due, and says its own words.
    const follows = !item.follows || justSent.has(item.follows);
    if (!follows && !(pending.length === 1 && hour >= 8 && hour < 22 && silent >= 30 * 60000)) continue;
    if (item.morning) {
      // Her morning note already came with a photo: that was the morning one.
      const { rows: note } = await pool.query(
        `SELECT 1 FROM messages WHERE conversation_id = $1 AND proactive_slot = 'morning_note' AND media_url IS NOT NULL
            AND created_at > $2`, [girl.conversation_id, new Date(now.getTime() - 6 * 3600000)]);
      if (note.length) continue;
    }
    const media = await unseenMedia(pool, { userId: user.user_id, avatarUrl: girl.avatar_url, type: item.type, level });
    // Library captions describe the picture ("a woman on a sofa"): never her words.
    const text = (follows && item.line) || pick(LINES[item.type], dueSeed(user.user_id, item.key));
    if (await drop(pool, { user, girl, key: item.key, media, text, slot: item.slot })) {
      justSent.add(item.key);
      sent++;
    }
  }
  return sent;
}

const dueSeed = (userId, key) => [...`${userId}${key}`].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) | 0, 7);

/** Scheduler entry: every paying user who still lets her write first. */
async function runDrops({ userId = null, now = new Date() } = {}) {
  const pool = getPool();
  const { settingOn } = require('./holidays');
  if (!pool || !(await settingOn(pool, 'media_drops_enabled'))) return 0;
  const { rows } = await pool.query(require('./engagement').PAYERS_SQL, [userId]);
  let sent = 0;
  for (const user of rows) {
    try { sent += await dropsFor(pool, user, now); } catch (err) { console.error(`[drops] user ${user.user_id}:`, err.message); }
  }
  if (sent) console.log(`[drops] sent ${sent}`);
  return sent;
}

/**
 * His 4th, 9th and 16th message of the first paid day gets a file with her reply. When that message
 * is no moment for one (a heavy talk, nothing that suits), the next good message gets it. Returns
 * { url, type } to attach to the reply, or null. `said` — his last words.
 */
async function milestoneMedia(pool, { userId, conversationId, girl, replyText, said = '', platform }) {
  if (HEAVY_RE.test(`${said} ${replyText || ''}`)) return null;
  const { settingOn } = require('./holidays');
  if (!(await settingOn(pool, 'media_drops_enabled'))) return null;
  const { rows: [sub] } = await pool.query(
    `SELECT COALESCE(purchased_at, created_at) AS bought_at FROM subscriptions
      WHERE user_id = $1 AND payment_provider IN ('revenuecat', 'stripe') AND status IN ('active', 'canceling', 'trialing')
      ORDER BY updated_at DESC LIMIT 1`, [userId]);
  if (!sub || Date.now() - new Date(sub.bought_at) > FIRST_DAY_MS) return null;
  const { rows: [count] } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM messages WHERE conversation_id = $1 AND role = 'user' AND created_at >= $2`,
    [conversationId, sub.bought_at]);
  const step = MILESTONES.filter((n) => n <= count.n).pop();
  if (!step) return null;
  const key = `first:msg${step}`;
  if ((await pool.query('SELECT 1 FROM media_drops WHERE user_id = $1 AND key = $2', [userId, key])).rows.length) return null;
  const { getEffectiveImageLevel } = require('./content-levels');
  const { extractTags } = require('./media-chat');
  const level = await getEffectiveImageLevel(platform, userId);
  const type = step === 9 ? 'video' : 'image';
  const tags = extractTags(replyText || '');
  const media = await unseenMedia(pool, { userId, avatarUrl: girl.avatar_url, type, level, tags, spoken: replyText || '' })
    || await unseenMedia(pool, { userId, avatarUrl: girl.avatar_url, type: 'image', level, tags, spoken: replyText || '' });
  if (!media) return null;
  const { rows: [claim] } = await pool.query(
    `INSERT INTO media_drops (user_id, key, media_url) VALUES ($1, $2, $3) ON CONFLICT (user_id, key) DO NOTHING RETURNING id`,
    [userId, key, media.media_url]);
  return claim ? { url: media.media_url, type: media.media_type } : null;
}

module.exports = { drop, dueDrops, runDrops, milestoneMedia, unseenMedia, currentGirl, levelFor };
