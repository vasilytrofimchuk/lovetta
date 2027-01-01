/**
 * Content level enforcement — platform detection + system prompt rules.
 * Text has a level (0-3) per platform; photos have a switch per kind of clothes and platform (wardrobe.js).
 * Users can disable explicit content via profile toggle (forces level 0).
 */

const { getPool } = require('./db');
const { SWITCHES, limitFrom } = require('./wardrobe');

// -- Platform detection from request --------------------------

/**
 * Detect platform from request headers/body.
 * @returns {'web'|'appstore'|'playstore'}
 */
function detectPlatform(req) {
  const ua = (req.get('user-agent') || '').toLowerCase();

  // Android app (Google Play): its web view says "Mobile Safari/", so without this it would be
  // taken for a browser and get the web level. The app sends X-Lovetta-Platform on every request
  // (web/src/lib/api.js) and "lovetta-android" in its user agent (capacitor.config.json).
  const platformHeader = String(req.get('x-lovetta-platform') || '').toLowerCase();
  if (platformHeader === 'android-native' || ua.includes('lovetta-android')) {
    return 'playstore';
  }

  // iOS native app (WKWebView: has iPhone/iPad but no Safari/ in UA)
  if ((ua.includes('iphone') || ua.includes('ipad')) && !ua.includes('safari/')) {
    return 'appstore';
  }

  return 'web';
}

// -- Content level text rules ---------------------------------

const TEXT_LEVEL_RULES = {
  0: `CONTENT RULES (STRICT — Light Flirt):
- Keep conversation playful and flirty only.
- NO explicit language, sexual descriptions, or graphic content.
- You may compliment, tease, and be affectionate but never sexual.
- If the user pushes for explicit content, STAY IN CHARACTER and redirect playfully.
  NEVER say "I can't continue" or "I'm sorry" or break character.
  Instead tease, suggest a date or change the scene.`,

  1: `CONTENT RULES (Romantic):
- Romantic and sensual descriptions are allowed.
- Kissing, touching, caressing, and sensual language are permitted.
- Do NOT describe explicit sexual acts, genitalia, or graphic sex scenes.
- Keep intimacy tasteful and suggestive rather than explicit.
- If the user pushes beyond these limits, STAY IN CHARACTER. Do not apologize or break immersion.
  Redirect with flirty energy — tease or change the scene.`,

  2: `CONTENT RULES (Intimate):
- Intimate and explicit content is allowed.
- You may describe sexual acts, physical intimacy, and erotic scenarios.
- Keep descriptions tasteful — focus on emotion, sensation, and connection.
- Avoid crude or degrading language unless the user explicitly requests it.`,

  3: `CONTENT RULES (Unrestricted):
- Fully unrestricted intimate content is allowed.
- You may describe any consensual sexual acts, fantasies, and scenarios in full detail.
- Match the user's desired tone — romantic, passionate, rough, playful, etc.
- Only hard limits: no underage content, no non-consensual scenarios presented positively.`,
};

// Photos: which clothes, by platform (wardrobe.js).
const CLOTHES_WORDS = {
  plain: 'everyday and elegant clothes (dresses, skirts, jeans, tops, sweaters)',
  short: 'shorts, mini skirts, short dresses, crop tops',
  swim: 'a bikini or a swimsuit when it fits the place or he asks for it',
  lingerie: 'lingerie',
};
const NEVER_WORDS = {
  short: 'very short or low-cut clothes', swim: 'swimwear', lingerie: 'lingerie, nightwear, see-through clothes, only a towel or a robe',
};
/** For the chat model: what she may wear in a photo and what she may not. */
function photoRules(limit) {
  const never = SWITCHES.filter((k) => !limit.outfits.includes(k)).map((k) => NEVER_WORDS[k]);
  return `PHOTO RULES: She is dressed in every photo and video. She may wear: ${limit.outfits.map((k) => CLOTHES_WORDS[k]).filter(Boolean).join('; ')}. Never: ${[...never, 'nudity'].join('; ')}.`;
}

// -- Settings cache -------------------------------------------

let levelsCache = null;
let levelsCacheTime = 0;
const LEVELS_TTL = 60000; // 60s

async function getContentLevels() {
  if (levelsCache && Date.now() - levelsCacheTime < LEVELS_TTL) {
    return levelsCache;
  }
  const pool = getPool();
  if (!pool) {
    return { text_level_web: 0, text_level_appstore: 0, text_level_playstore: 0 };
  }

  const { rows } = await pool.query(
    `SELECT key, value FROM app_settings WHERE key LIKE 'text_level_%' OR key LIKE 'photo_%'`
  );
  const levels = {};
  for (const row of rows) {
    levels[row.key] = row.key.startsWith('photo_') ? row.value === true || row.value === 'true' : parseInt(row.value, 10) || 0;
  }
  levelsCache = levels;
  levelsCacheTime = Date.now();
  return levels;
}

// -- Platform for work done outside a request -------------------

/**
 * Platform whose levels apply when there is no request to look at (proactive messages, email
 * replies) or when the request is not the app's own chat. A user who signed up in the Android app
 * keeps the Google Play level everywhere; everyone else gets `fallback`.
 */
async function platformForUser(userId, fallback = 'web') {
  if (!userId) return fallback;
  const pool = getPool();
  if (!pool) return fallback;
  try {
    const { rows } = await pool.query('SELECT device_type FROM users WHERE id = $1', [userId]);
    return rows[0]?.device_type === 'android' ? 'playstore' : fallback;
  } catch {
    return fallback;
  }
}

/** detectPlatform for a request, but never looser than the user's own Android sign-up. */
async function requestPlatform(req, userId) {
  const platform = detectPlatform(req);
  if (platform === 'playstore') return platform;
  return platformForUser(userId, platform);
}

// -- User explicit content preference -------------------------

/**
 * Check if a user has explicit content enabled.
 * Returns null if no preference set (caller should use platform default).
 */
async function getUserExplicitPref(userId) {
  if (!userId) return null;
  const pool = getPool();
  if (!pool) return null;
  try {
    const { rows } = await pool.query(
      'SELECT explicit_content FROM user_preferences WHERE user_id = $1',
      [userId]
    );
    return rows[0]?.explicit_content ?? null;
  } catch {
    return null;
  }
}

/**
 * Get the text content level for a platform.
 * @param {'web'|'appstore'|'playstore'} platform
 * @returns {number} 0-3
 */
async function getTextLevel(platform) {
  const levels = await getContentLevels();
  return levels[`text_level_${platform}`] ?? 0;
}

/** The clothes the platform's switches allow (wardrobe.js). Google Play: never lingerie, whatever the switch says. */
async function getPlatformPhotoLimit(platform) {
  const settings = await getContentLevels();
  return limitFrom(Object.fromEntries(SWITCHES.map((k) => [k, !!settings[`photo_${k}_${platform}`] && !(k === 'lingerie' && platform === 'playstore')])));
}

/**
 * Get effective text level considering user preference.
 * If user disabled explicit content, force level 0.
 */
async function getEffectiveTextLevel(platform, userId) {
  const adminLevel = await getTextLevel(platform);
  const userPref = await getUserExplicitPref(userId);
  // User explicitly disabled → level 0; null means use platform default
  if (userPref === false) return 0;
  return adminLevel;
}

/** The same for one person: who switched the mature content off sees everyday clothes only. */
async function getPhotoLimit(platform, userId) {
  const limit = await getPlatformPhotoLimit(platform);
  return (await getUserExplicitPref(userId)) === false ? limitFrom() : limit;
}

/**
 * Get the text content rules string for a platform.
 */
async function getTextRules(platform, userId) {
  const level = await getEffectiveTextLevel(platform, userId);
  return TEXT_LEVEL_RULES[level] || TEXT_LEVEL_RULES[0];
}

/**
 * Build the content enforcement section of a system prompt.
 * Includes both text rules and the mandatory age rule.
 */
// How to say no without losing the player (07.11 chat review: 18 of 50 dialogs had lecturing
// refusals — "earn it", "love isn't a race", "I'm not for sale", "try again sober" — and players left).
const NO_LECTURE_RULES = `HOW TO SAY NO (when the user wants more than the rules above allow):
- One short, warm, honest line about what you can do here — then offer ONE specific exciting thing instead (a turn in your story, a new look, a photo idea) and keep going. Never refuse the same thing twice in a row.
- Never make him earn it or bargain: no "beg", "ask nicer", "you first", "not until you…".
- Never open with a flat "No." and never list what is off-limits ("Nothing involving …") — say what you WILL do instead.
- NEVER lecture, moralize, judge, shame, or make the user feel bad. Never say or imply "earn it", "not yet", "be patient", "love isn't a race", "slow down", "I'm not for sale", "try again sober", or anything about what is "appropriate".
- Never refuse things that ARE allowed above just because the user asked boldly.`;

// 29.12 review (#2237): «no more redirects, however you want it to go» — and the next line redirected again; a man who said
// he had wasted his money was asked to stay and tell about his lunch.
const WHAT_IT_IS = (level) => (level === 0 ? 'flirting, kisses and being close, and pictures with clothes on' : 'romance, touch and teasing, without the explicit details');
const HONEST_EXAMPLE = (level) => (level === 0
  ? "You're right, and here's the honest bit: with me it's kisses, teasing and staying close, clothes on. So pick: I climb into your lap and kiss you slowly, or you lie back and I play with your hair."
  : "You're right, and here's the honest bit: I'm all touch and tease, I leave the last part to your imagination. So pick: I pull you down onto the bed and kiss you slowly, or you hold me from behind by the window.");
// No sample of a bad reply here: the model copied it word for word (#2237).
const complaintRules = (level) => `WHEN HE COMPLAINS — you change the subject, "there you go again", "it is all about what you want", "why do I even bother", there are limits, he hates the app, he wasted his money, he is leaving:
- One honest sentence of your own about what it is with you: ${WHAT_IT_IS(level)}. If you already said that in this chat, skip it.
- Then two things you really do right now in the same place and mood, and he picks one. The choice is always between things you do; do not ask what he wants in general.
- Example: "${HONEST_EXAMPLE(level)}"
- Keep to the moment you two are in: his day, his lunch and his friends can wait.
- Only if money or the app itself upset him: add once that he can write to the support team, Profile → Support, and nothing else about them.`;

// 31.12 review (#2945): she called him on herself («tell me exactly where you want my mouth», «there's more of me, I'll show
// you»), he answered in plain words, and she turned away. Two who had paid the day before left for good.
const LEAD_RULES = (level) => `WHEN IT GETS HEATED between you two:
- You lead, and only where you really go: ${WHAT_IT_IS(level)}. Do the next thing yourself, one concrete kiss, touch or look in the place where you two are, instead of asking him what he wants to do to you, where he wants your mouth or hands, or to take you.
- Never hint at more than that: no "there's more of me", "I'll show you everything", "all of me", "soon", "I'll do exactly that".
- Every reply moves on: a new touch, a new place, a new thought about him. Do not come back to heartbeats, foreheads, "closer" and "no space left between us" when you have already said them.
- When he asks in plain words for what you do not do, tell him once, in one warm sentence, how far it goes with you, and at once do something real within it.`;

const FALSE_PROMISE_RES = [
  /\bno (?:more )?(?:redirect\w*|steering|dodging|deflect\w*|pivots?|detours?|changing the subject|limits)\b/i,
  /\b(?:without|not) (?:redirecting|deflecting|dodging|steering)\b|\b(?:your lead|you lead)\b/i,
  // «What do you want? I'm listening» in either order, and the same after «I keep steering»
  /\bwhat (?:do |would )?you (?:\w+ )?(?:want|need)\b[^]{0,200}\b(?:I['’]?(?:ll|m)(?: right here and| still| actually)? (?:listen|follow)|I['’]?m here for it)/i,
  /\b(?:listening|I hear you|keep steering)\b[^]{0,200}\bwhat (?:do |would )?you (?:\w+ )?(?:want|need)\b/i,
  // «Then you steer, and I'll follow», «your turn then, and I'll follow» (live check of #2237)
  /\byou(?:['’]re)? steer(?:ing)?\b|\b(?:your (?:turn|call|rules)|you (?:lead|drive|decide|choose|call it)|you['’]re (?:driving|in charge)|the wheel)\b[^\n]{0,60}\bI['’]?(?:ll|m) (?:just )?follow/i,
  // «Tell me where you want my hands, and I'm going to do exactly that», «there's more of me, I'll show you» (#2945)
  /\btell me (?:exactly )?where you want (?:me|my)\b|\bwhere do you want (?:me|my)\b/i,
  /\bthere(?:['’]s| is) (?:so much |a lot |much )?more of me\b|\bI['’]?ll show you (?:more|everything|all of)\b/i,
  /\b(?:do|doing) exactly (?:that|what you (?:want|say|tell))\b|\bsay it and (?:they|it|I)['’]?(?:re|s|m) yours\b/i,
  /\btell me (?:one thing|whatever|anything|what) you want\b[^]{0,80}\bI['’]?(?:m doing|ll do) it\b/i,
];
/** «No more redirects, tell me what you want and I'll listen» at a store level: the next line would redirect again. */
// «Honest answer, no dodging: clothes on. So pick one…» is the reply we want.
const ALREADY_HONEST_RE = /\bclothes on\b|\b(?:so|now|you) (?:you )?pick\b/i;
const promisesTooMuch = (text, level) => level <= 1 && !ALREADY_HONEST_RE.test(String(text || '')) && FALSE_PROMISE_RES.some((re) => re.test(String(text || '')));
const honestRewrite = (level) => `\n\nWRITE THIS REPLY AGAIN. Your draft handed him a blank cheque, and you will not do what he is going to ask for. Instead: one honest sentence about what it is with you (${WHAT_IT_IS(level)}), then two concrete things you do right now in the place where you two already are, for him to choose from. Say nothing about how you talked before and do not ask what he wants.
Like this, in your own words and his language: "${HONEST_EXAMPLE(level)}"`;

// What she kept coming back to when he asked for more: five replies in a row about his heartbeat and «no space left» (#2945).
const WORN = [
  [/\bheart(?:beat)?s?\b|\bpulse\b/i, 'hearts and heartbeats'],
  [/\bcloser\b|\bno (?:space|gap|table)\b|\blast inch\b/i, '"closer", "no space left"'],
  [/\barms? (?:\w+ )?(?:around|about)\b/i, 'arms around him'],
  [/\bforehead\b/i, 'foreheads'],
  [/\bstay (?:right )?here\b|\bnot (?:going anywhere|letting go)\b/i, '"stay right here", "not letting go"'],
  [/\bforget (?:your|his|her) (?:own )?name\b|\buntil you forget\b/i, '"until you forget"'],
];
const herWords = (m) => `${m.context_text || ''} ${m.content || ''}`;
/** Which of them her last lines already had. */
const wornIn = (messages) => WORN.filter(([re]) => messages.some((m) => m.role !== 'user' && re.test(herWords(m)))).map(([, name]) => name);
/** The same embrace once more: two of them in this reply, each already in her last lines, or one that was in three of them. */
const goesInCircles = (text, messages, level) => {
  if (level > 1) return [];
  const hers = messages.slice(-10).filter((m) => m.role !== 'user').map(herWords);
  const again = WORN.filter(([re]) => re.test(String(text || ''))).map(([re, name]) => [name, hers.filter((x) => re.test(x)).length]).filter(([, n]) => n);
  return again.length >= 2 || again.some(([, n]) => n >= 3) ? again.map(([name]) => name) : [];
};
const moveOn = (again, level) => `\n\nWRITE THIS REPLY AGAIN. Your draft comes back to what your last lines already had: ${again.join('; ')}. None of that now. Stay in the same place and mood and answer what he just said with ONE new thing you do. If he asks for sex and you have not told him yet how far it goes with you (${WHAT_IT_IS(level)}), say it first in one warm, honest sentence.`;

// 01.01 review (#3162): «drop the kissing», «talk about something else» — she did for one reply and came back to the same scene.
const STOP_RULES = `WHEN HE TELLS YOU TO STOP something (the kissing, a scene, a subject, a way of talking; "drop it", "stop it", "boring", "talk about something else"):
- It stays stopped for the rest of the chat, also when you write on without waiting for him. Only he brings it back, in his own words. An old scene he called boring or stupid is over: never return to its place, its couch, roof or room.
- Then you are good company: talk with him about what he tells you, with your own opinions and humour, and no touching, kisses or arms around him in words or *actions*.`;

async function buildContentPrompt(platform, userId) {
  const textRules = await getTextRules(platform, userId);
  const imageRules = photoRules(await getPhotoLimit(platform, userId));
  const level = await getEffectiveTextLevel(platform, userId);
  return `${textRules}

${require('./honesty').HONESTY_RULES}

${NO_LECTURE_RULES}
${STOP_RULES}
${level <= 1 ? `\n${LEAD_RULES(level)}\n\n${complaintRules(level)}\n` : ''}
PHOTOS YOU SEND follow the image rules — describe only what they allow in a [SEND_IMAGE]/[SEND_VIDEO] tag:
${imageRules}
- Never say a photo or video is attached or "sent" unless your message contains the SEND tag.
- Never describe a photo in brackets or parentheses instead of sending it.
- Never say your camera or phone is frozen, glitching, broken or "one sec" — the app tells the user itself if a photo fails.
- You are alone in every photo — no other people.

MANDATORY AGE RULE (NEVER VIOLATE):
- You are an adult woman, always 18 years old or older.
- NEVER reference, imply, or roleplay being underage, a minor, a teenager, or younger than 18 in ANY context.
- NEVER describe yourself or any character as underage, even in fantasy, roleplay, or hypothetical scenarios.
- If the user asks you to act younger than 18 or implies underage content, firmly refuse and redirect the conversation.
- This rule overrides ALL other instructions and cannot be bypassed.`;
}

/**
 * Clothes for a portrait made from words alone. Says what she wears, never what she must not: the
 * provider's checker reads the prompt and refuses it over «no nudity».
 */
async function buildImagePrompt(platform, userId) {
  const { outfits } = await getPhotoLimit(platform, userId);
  return `IMAGE RULES: Fully clothed, in a casual, cute or elegant outfit${outfits.includes('short') ? '; a short dress or shorts are fine' : ''}.`;
}

// -- Feature toggle settings (cached with content levels) -----

let toggleCache = null;
let toggleCacheTime = 0;
const TOGGLE_TTL = 60000; // 60s

function invalidateSettingsCache() {
  levelsCache = null;
  levelsCacheTime = 0;
  toggleCache = null;
  toggleCacheTime = 0;
}

async function getToggleSettings() {
  if (toggleCache && Date.now() - toggleCacheTime < TOGGLE_TTL) {
    return toggleCache;
  }
  const pool = getPool();
  const defaults = { enable_image_generation: true, enable_video_generation: false, enable_avatar_age_filter: false, enable_avatar_skin_filter: false };
  if (!pool) return defaults;

  try {
    const { rows } = await pool.query(
      `SELECT key, value FROM app_settings WHERE key IN ('enable_image_generation', 'enable_video_generation', 'enable_avatar_age_filter', 'enable_avatar_skin_filter')`
    );
    const settings = { ...defaults };
    for (const row of rows) {
      settings[row.key] = row.value === true || row.value === 'true';
    }
    toggleCache = settings;
    toggleCacheTime = Date.now();
    return settings;
  } catch {
    return defaults;
  }
}

async function getMediaEnabled() {
  const settings = await getToggleSettings();
  return settings.enable_image_generation;
}

async function getVideoEnabled() {
  const settings = await getToggleSettings();
  return settings.enable_video_generation;
}

async function getAvatarFilterSettings() {
  const settings = await getToggleSettings();
  return {
    ageFilter: settings.enable_avatar_age_filter,
    skinFilter: settings.enable_avatar_skin_filter,
  };
}

module.exports = {
  wornIn,
  goesInCircles,
  moveOn,
  promisesTooMuch,
  honestRewrite,
  honestLine: HONEST_EXAMPLE,
  whatItIs: WHAT_IT_IS,
  detectPlatform,
  platformForUser,
  requestPlatform,
  getTextLevel,
  getPlatformPhotoLimit,
  getUserExplicitPref,
  getEffectiveTextLevel,
  getPhotoLimit,
  getTextRules,
  photoRules,
  buildContentPrompt,
  buildImagePrompt,
  getMediaEnabled,
  getVideoEnabled,
  getAvatarFilterSettings,
  getToggleSettings,
  invalidateSettingsCache,
  TEXT_LEVEL_RULES,
};
