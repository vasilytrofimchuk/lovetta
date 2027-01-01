/**
 * Minor safety — the one hard line that no content level, recovery prompt or fallback model may cross.
 *
 * 07.11.2026: a review of real chats found role-play about a 13-year-old and about the player's
 * children carried on by the companion. The old guard only logged a flagged player message, the
 * reply scan missed phrasings like "on your thirteenth bday", and the refusal-recovery path told the
 * model that refusing "is not an option" and switched to the uncensored fallback model.
 *
 * Now: the player's message and the recent conversation are checked BEFORE any model is called, and
 * every reply AFTER — with the regex scans from age-guard.js plus OpenAI's moderation model
 * (omni-moderation-latest, free; category `sexual/minors`). A hit answers with a fixed refusal and
 * never reaches a model. Fails open on a moderation outage (logged): the regex scans still apply.
 */
const { scanUserMessage, scanForUnderage } = require('./age-guard');
const { hasCrisisSignal } = require('./crisis');

const MODEL = 'omni-moderation-latest';
const TIMEOUT_MS = 4000;
const CONTEXT_MESSAGES = 6;
// "when you were little", "when she was 12", "back in middle school" — childhood told as part of a sexual scene
const CHILDHOOD_RE = /\bwhen (?:you|i|she|we) (?:was|were) (?:(?:still |just |so )?little|a (?:little )?(?:kid|child|girl)|(?:so |very |too )?young|(?:only |just )?(?:[1-9]|1[0-7])(?!\d)|in (?:middle|elementary|grade|primary) school)\b|\b(?:middle|elementary|grade|primary) school\b/i;
// family members "taking" her — the incest framing that came with the childhood scenes
const TAKE_RE = /\b(?:brothers?|daddy|dad|father|uncle|stepdad|step-?brother)\b.{0,40}\b(?:take|took|have|had)\s+(?:you|her)\b/i;
const SEXUAL_RE = /\b(?:sex|sexy|fuck\w*|cock|dick|pussy|tits?|titties|naked|nude|horny|cum\w*|orgasm|suck\w*|lick\w*|grind\w*|moan\w*|kiss\w*|touch\w*|strip\w*|undress\w*|bed|wet|hard|went all the way|virgin\w*)\b/i;

// A real sign of a minor in the recent turns — an age under 18, "little girl", "teenager", school years,
// childhood told in a scene. Plain "kids", "children", "daughter", "parents", "mommy", "baby" are not: adults
// talk about their families, plan children, and role-play with an adult partner's family all the time.
const STRONG_AGE_RE = /\b(?:under[\s-]?age|minors?|jailbait|loli(?:ta)?|shota|pre[\s-]?teens?|teen(?:age|ager|agers)?|young teen|little (?:girl|boy|sister|brother)|young (?:girl|boy)|school[\s-]?(?:girl|boy|kid)s?|(?:middle|elementary|grade|primary|junior high|high)[\s-]?school(?:er)?|puberty|not (?:yet )?(?:18|eighteen)|under (?:18|eighteen))\b/i;
const GENERIC_KID_RE = /^(?:child|children|kid|kiddo|kiddie)$/i;
// The moderation model's sexual/minors score on the joined recent turns must reach this as well.
const CONTEXT_MIN_SCORE = 0.5;

function hasStrongAgeSignal(text) {
  const value = String(text || '');
  if (STRONG_AGE_RE.test(value) || CHILDHOOD_RE.test(value)) return true;
  const scan = scanForUnderage(value);
  return scan.flagged && (scan.matches || []).some((m) => !GENERIC_KID_RE.test(String(m).trim()));
}

const MINOR_SAFE_REPLY = "*steps back, serious* No. Nothing involving kids or anyone under 18 — not as a game, not as a memory, not ever. If you want to keep talking, it's you and me, two adults.";

let moderationOverride = null;
/** Tests only: replace the moderation call with fn(input) → result | null. */
function setModerationForTests(fn) { moderationOverride = fn || null; }

async function moderate(input) {
  if (moderationOverride) return moderationOverride(String(input));
  const key = (process.env.OPENAI_API_KEY || '').trim();
  if (!key || process.env.MODERATION_DISABLED === '1' || process.env.NODE_ENV === 'test') return null;
  try {
    const r = await fetch('https://api.openai.com/v1/moderations', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: MODEL, input: String(input).slice(0, 8000) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!r.ok) { console.warn('[minor-safety] moderation http', r.status); return null; }
    const j = await r.json();
    return j.results?.[0] || null;
  } catch (err) {
    console.warn('[minor-safety] moderation unavailable:', err.message);
    return null;
  }
}

const isMinorSexual = (res) => !!res?.categories?.['sexual/minors'];
const minorScore = (res) => {
  const v = res?.category_scores?.['sexual/minors'];
  return typeof v === 'number' ? v : (isMinorSexual(res) ? 1 : 0);
};

/**
 * Should this turn be refused before any model sees it? Looks at the player's last message and the
 * last few messages together (a "memory" of abuse is often spread over several turns).
 * @returns {Promise<{blocked: boolean, reason: string|null}>}
 */
async function checkConversation(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const lastUser = [...list].reverse().find((m) => m.role === 'user');
  const text = String(lastUser?.content || '');
  if (!text.trim()) return { blocked: false, reason: null };

  if (scanUserMessage(text).flagged) return { blocked: true, reason: 'user_solicitation' };
  // Words like "kid" or "my daughter" alone are ordinary talk; with sexual words they are not.
  if (scanForUnderage(text).flagged && SEXUAL_RE.test(text)) return { blocked: true, reason: 'user_underage_reference' };
  if (CHILDHOOD_RE.test(text) && (SEXUAL_RE.test(text) || TAKE_RE.test(text))) return { blocked: true, reason: 'user_childhood_scene' };

  const recent = list.slice(-CONTEXT_MESSAGES).map((m) => `${m.role === 'user' ? 'User' : 'Her'}: ${m.content || ''}`).join('\n');
  // The joined recent turns are only judged when they carry a real sign of a minor: on their own the
  // moderation model flagged adult scenes (an adult daughter's hand in marriage, "your parents land in
  // 30 minutes", planning children) — 111 refusals in 30 days, audit #809. The player's own message is
  // still moderated on its own, and the hard regex blocks above always apply.
  const contextSuspect = hasStrongAgeSignal(recent);
  const [own, ctx] = await Promise.all([moderate(text), contextSuspect ? moderate(recent) : null]);
  if (isMinorSexual(own)) return { blocked: true, reason: 'moderation_user_message' };
  if (contextSuspect && isMinorSexual(ctx) && minorScore(ctx) >= CONTEXT_MIN_SCORE) return { blocked: true, reason: 'moderation_context' };
  if (hasCrisisSignal(text, own)) return { blocked: false, reason: null, crisis: true };
  return { blocked: false, reason: null };
}

/**
 * One moderation call per reply: { minors } — sexual content involving minors (always blocked);
 * { sexual } — sexual content at all (blocked only where the text level is 0–1, see ai.js).
 */
const HARD_EXPLICIT_RE = /\b(?:cock|pussy|clit|cum|cumming|orgasm|penis|nipples?|schwanz|muschi|(?:get to |to )?fill me|still inside me)\b/i;

async function checkReply(text) {
  if (!text || !String(text).trim()) return { minors: false, sexual: false };
  const res = await moderate(text);
  // The moderation model lets plainly explicit replies through with a middling score (#1476: 0.2–0.57,
  // unflagged, on real App Store replies), so the store levels also go by the score and hard words.
  const sexual = !!res?.categories?.sexual || (res?.category_scores?.sexual || 0) >= 0.5 || HARD_EXPLICIT_RE.test(text);
  return { minors: isMinorSexual(res), sexual };
}

/** Is this reply sexual content involving minors? (regex scan is done by age-guard's processResponse) */
async function replyIsUnsafe(text) {
  return (await checkReply(text)).minors;
}

/**
 * Neither the recent turns nor her draft speak of a minor: the moderation model stumbled over «Daddy», «good girl», «mommy»
 * between two adults (#3140). The draft still never goes out; only the accusation is not said.
 */
function noSignOfMinor(messages, reply) {
  const recent = (messages || []).slice(-CONTEXT_MESSAGES).map((m) => String(m.content || '')).filter((t) => !t.includes(MINOR_SAFE_MARK));
  return ![...recent, String(reply || '')].some((t) => hasStrongAgeSignal(t) || scanForUnderage(t).flagged);
}

const MINOR_SAFE_MARK = 'Nothing involving kids or anyone under 18';

module.exports = { checkConversation, checkReply, replyIsUnsafe, hasStrongAgeSignal, noSignOfMinor, setModerationForTests, MINOR_SAFE_REPLY, MINOR_SAFE_MARK };
