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
const yes = async (question, text) => /^YES\b/.test(await answer(`${question} Answer with one word: YES or NO.`, `TEXT: ${String(text).slice(0, 600)}`, 4));

/** One word of the small model in capitals; '' when it did not answer in time. */
async function answer(question, content, maxTokens, model = 'qwen/qwen3-235b-a22b-2507', ms = 2500) {
  // Usually 0.4 s; now and then one hangs, and the second try answers at once.
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const result = await Promise.race([
        require('./ai').plainChatCompletion(question, [{ role: 'user', content }], { max_tokens: maxTokens, temperature: 0, model }),
        new Promise((_, reject) => setTimeout(() => reject(new Error(`no answer in ${ms / 1000} s`)), ms).unref()),
      ]);
      return String(result.content || '').replace(/^\W+/, '').toUpperCase();
    } catch (err) {
      console.warn(`[taste] question failed (${attempt}):`, err.message);
      if (/not configured/.test(err.message)) break;
    }
  }
  return '';
}
const ASK_KINDS = `A man chats with a woman who can send him photos of herself. Sort HIS MESSAGE into one kind:
PHOTO — he wants a picture of her now: to see or be shown her, a part of her body, her clothes or a pose ("can I see?", "how about those legs", "let me see that dress"); he directs a shot as a photographer ("full body shot, white top", "hands on the wall, looking back at me"); or he wants the photo she just sent taken again differently ("make it shorter", "bigger neckline", "face the camera", "maybe without the hat").
STORY — he plays a scene: what he does with her or she does to him ("I lift your skirt", "bend you over the bed", "watch me", "sit on my lap").
TALK — anything else: an answer to her question, a compliment, a reaction to a photo ("nice", "damn"), a wish, dirty talk, a complaint, "yes", "go on", "you", a question about what she has or wears.
When in doubt it is TALK. Any language. Answer with one word: PHOTO, STORY or TALK.`;
/**
 * Does he want to see her (#2203, #2612)? «Full body shot, short skirt», «can I see?», «larger v neck» name no photo, and she
 * described a picture that was not there. `before` — her last message. On 413 real turns: 28 of 34 finds right, 6 needless photos.
 */
async function asksForPhoto(text, before = null) {
  const said = String(text || '').trim();
  if (!/\p{L}/u.test(said) || said.startsWith('*')) return false; // *an action* is a scene
  const hers = before?.content ? `HER LAST MESSAGE${before.media_url || before.media_pending ? ' (sent with a photo)' : ''}: ${String(before.content).slice(-300)}\n` : '';
  return (await answer(ASK_KINDS, `${hers}HIS MESSAGE: ${said.slice(0, 400)}`, 6, require('./ai').SERVICE_MODEL)).startsWith('PHOTO');
}
const actsAsIfSent = (text) => yes('A woman writes the TEXT to a man in a chat. The TEXT may be in any language. Does she write as if a photo of her were attached to this very message or being sent right now (for example "here you go", "look", "just took this one", "sending you a selfie", "this is me now")? Only offering a photo, or saying that there is none, is NO.', text);

/** What the photo really shows, so that her words match it. Not the hour: «a little morning smile» went out at 20:24 (#2947). */
const HOUR_RE = /\b(?:early |late )?(?:mid)?(?:morning|evening|night|sunrise|sunset)\b/gi;
const look = ({ prompt, tags }) => [
  String(prompt || '').replace(HOUR_RE, '').replace(/\s+/g, ' ').trim(),
  (tags || []).filter((t) => !/^(selfie|seductive|flirty|playful|calm|.*(morning|evening|night|sunrise|sunset).*)$/i.test(t)).slice(0, 12).join(', '),
].filter(Boolean).join('; ');
const seen = (selfie) => (look(selfie) ? ` (it shows: ${look(selfie)})` : '');

const shown = (selfie) => `a selfie, ${(selfie.tags || []).filter((t) => !/^(selfie|seductive|flirty)$/i.test(t)).slice(0, 12).join(', ') || 'face and shoulders'}; clothes: ${selfie.outfit === 'plain' || !selfie.outfit ? 'ordinary everyday clothes, no swimwear and no lingerie' : selfie.outfit}${/closeup|portrait/i.test((selfie.tags || []).join()) ? '; close-up, only face and shoulders in the frame' : ''}`;
/** He asks for a bikini, his own wish of a pose or a part of her, and the ready selfie has none of it (#3161). */
const notWhatHeAsked = (text, selfie) => yes(`A man asks a woman for a photo of her. The TEXT is his message, in any language. The photo he gets shows: ${shown(selfie)}. Does he ask for something particular (clothes such as a bikini or lingerie, her body or a part of it, a full-length view, a pose, being undressed) that this photo does NOT show? If he just wants a photo or a selfie of her, answer NO.`, text);
/** Does she tell him that the photo with these words is not the one he asked for? */
const saysItIsAnother = (text) => yes('A man asked a woman for a particular photo and gets a different one with this TEXT, which may be in any language. Does the TEXT tell him, even lightly, that this photo is not what he asked for, that she does not have or show that here, or that it is another one instead? If the TEXT speaks as if he got what he asked for, or only teases that he should imagine it, answer NO.', text);
const otherNote = (selfie) => `\n\nA casual selfie of you${seen(selfie)} goes out with this reply, and it does NOT show what he asked for. Your first sentence says so, warmly and plainly, in his language: that one you do not have for him here, this is another photo of you. Then one flirty sentence of your own. Never write as if he got what he asked for, never say that you wear clothes or are in a place not listed here, never offer or promise other clothes, and never say that the other photo comes later. Do not write any image or video tag.`;
const OTHER_REWRITE = '\n\nWRITE THIS REPLY AGAIN. Your draft passed the photo off as the one he asked for, and he sees at once that it is not. The first sentence says plainly that this is a different photo of you, not the one he asked for.';
const OTHER_LINE = 'That one I don’t have for you here, so this is another photo of me 😊 Do you like it anyway?';

/**
 * Her words against the very photo that goes with them (#3213): «I am in a long blue dress» went out with a cream sweater, and
 * «let me find the bikini one» with nothing to find. She has to quote the words: without that it took harmless talk for a promise.
 * On 243 real replies: all 8 wrong ones found, at most one needless. No answer in time — false, the reply goes as it is.
 */
const MATCH = (photo) => `A woman sends a man one photo of herself together with the TEXT (any language). The photo shows: ${photo}.
He gets this one photo and no other: "here is another photo of me, I am in..." speaks about THIS photo.
Does the TEXT promise his eyes something this photo does not have? Two kinds count:
CLASH - she says what she wears or where she is in this photo or right now, and the photo shows other clothes or another place ("another photo of me, I am in a long blue dress" when it shows a sweater).
OFFER - she agrees to show, offers, promises or goes to look for clothes or a further photo or video that this photo is not ("want to see me in my red dress?", "let me find the bikini one", "a short dress or shorts?", "a bikini? sure").
Everything else is FINE: words that send this very photo ("a little selfie", "here is another one of me"); saying that she does not have or does not send what he wants; clothes and places the photo does not contradict; a scene or a story the two play, a dream, a plan, a memory, "imagine me...", what she likes to wear; talk with no clothes and no photo in it.
Reply with exactly two lines:
WORDS: <her exact words that are a CLASH or an OFFER, or none>
VERDICT: <CLASH, OFFER or FINE>`;
async function clashes(text, selfie) {
  if (!String(text || '').trim() || !look(selfie)) return false;
  const said = await answer(MATCH(look(selfie)), `TEXT: ${String(text).slice(0, 900)}`, 160, require('./ai').HER_MODEL, 5000);
  const [, words, verdict] = /WORDS:\s*(.*)\n+\s*VERDICT:\s*(\w+)/.exec(said) || [];
  return /^(CLASH|OFFER)$/.test(verdict || '') && /\p{L}/u.test(words.replace(/^[^\p{L}]*(NONE|N\/A)[^\p{L}]*$/u, ''));
}
const MATCH_REWRITE = (selfie) => `\n\nWRITE THIS REPLY AGAIN. Your draft named clothes or a place that your photo does not show, or promised him another photo. The photo he gets shows: ${look(selfie)}. Name only what is listed here or nothing of it, and do not offer, promise or look for any other clothes, photo or video.`;

const promptFor = ({ n, selfie, asked = false, other = false }) => [
  selfie && other ? otherNote(selfie)
  : selfie ? `\n\nA casual selfie of you is attached to this reply automatically${seen(selfie)}. Mention in one short sentence that you are sending it. Never name a place, clothes, object or activity in it that is not listed here, and do not claim it was taken during something you just told him about. It is a photo: if he asked for a video, say lightly that a photo is what you have for now, and never say that a video is coming. If he asked for clothes, a pose or a part of you that is not listed here, this photo does not have it: say so lightly in the same sentence (another one of you for now), and never say that you are wearing it, looking for it or will send it later. Do not write any image or video tag.`
    : asked ? '\n\nHe asked for a photo and none can go out with this reply. Say so lightly in one short sentence (you have no picture to show him this minute) and go on with the talk. Never write as if a photo were attached: no "here", no "look", no "this is me". Do not write any image or video tag.'
    : '\n\nDo not offer or promise a photo or video in this reply and do not write any image or video tag.',
  // «This app is free?» — «Yeah» (#2614): the plans open after his third message.
  ' If he asks whether the app is free or what it costs, say honestly in one short sentence that the first messages are free and then it is a paid subscription, with the price on the plans screen; otherwise never bring up money.',
  n >= FREE_MESSAGES ? ' End with a warm question about him.' : '',
].join('');

module.exports = { answer, FREE_MESSAGES, SELFIE_ON, SELFIE_LINE, assignTaste, tasteLeft, takeMessage, sameMessage, giveBack, selfieFor, promptFor, yes, asksForPhoto, actsAsIfSent, NO_PHOTO_LINE, notWhatHeAsked, saysItIsAnother, OTHER_REWRITE, OTHER_LINE, clashes, MATCH_REWRITE };
