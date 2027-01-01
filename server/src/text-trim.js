/**
 * Short action / scene lines shown above a message ("*leans closer*", "Rain on the window").
 */

// Words a cut-off phrase must not end on: "behind my", "a cup of", "with the", "ripple through me like".
const DANGLING = new Set(['a', 'an', 'the', 'my', 'your', 'her', 'his', 'their', 'its', 'our', 'this', 'these', 'those',
  'of', 'to', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'into', 'onto', 'behind', 'over', 'under', 'through',
  'across', 'against', 'around', 'along', 'toward', 'towards', 'near', 'beside', 'between', 'upon', 'about', 'like',
  'than', 'without', 'within', 'beneath', 'below', 'above', 'past', 'inside', 'outside', 'and', 'or', 'but', 'nor',
  'as', 'that', 'while', 'so', 'then', 'when', 'until', 'before', 'after', 'because', 'if', 'all', 'both', 'each',
  'every', 'some', 'one', 'two', 'three', 'four', 'five', 'just', 'still', 'very', 'too', 'more', 'most', 'is', 'are',
  'was', 'were', 'be']);
// A noun phrase is opened by these: when one sits in the last two words of a hard cut, its noun was cut off
// ("with a slow", "edge of a red", "against the glowing").
const DETERMINERS = new Set(['a', 'an', 'the', 'my', 'your', 'her', 'his', 'their', 'its', 'our', 'this', 'these',
  'those', 'all', 'both', 'each', 'every', 'some']);
// Words that open a new clause or phrase — a good place to cut before when there is no punctuation.
const CLAUSE_STARTERS = new Set(['with', 'as', 'while', 'and', 'then', 'before', 'until', 'after', 'when', 'but',
  'so', 'because', 'like', 'letting', 'feeling', 'watching', 'waiting']);

const bare = (w) => String(w || '').toLowerCase().replace(/[^a-z']/g, '');

// "with a slow", "gives you a soft" — a describing word left without its noun.
const TRAILING_ADJ = new Set(['slow', 'soft', 'small', 'little', 'quick', 'gentle', 'warm', 'faint', 'sly', 'shy', 'long',
  'deep', 'sweet', 'playful', 'teasing', 'knowing', 'lazy', 'wicked', 'wide', 'low', 'light', 'tender', 'slight',
  'big', 'bright', 'quiet', 'shaky', 'lingering', 'mischievous', 'curious', 'dreamy', 'sleepy', 'flirty', 'coy',
  'red', 'glowing', 'fresh', 'heavy', 'hot', 'cold', 'loose', 'stray', 'single', 'final', 'last', 'first', 'second']);

function dropDangling(words, { hardCut = false } = {}) {
  const cut = [...words];
  // Incomplete noun phrase after a hard cut: back off to before its determiner.
  if (hardCut) {
    for (let k = cut.length - 1; k >= Math.max(1, cut.length - 2); k--) {
      if (DETERMINERS.has(bare(cut[k]))) { cut.length = k; break; }
    }
  }
  // Determiner + describing word at the very end ("with a slow"): the noun is missing.
  const n = cut.length;
  if (n > 3 && TRAILING_ADJ.has(bare(cut[n - 1])) && DETERMINERS.has(bare(cut[n - 2]))) cut.length = n - 2;
  while (cut.length > 2 && DANGLING.has(bare(cut[cut.length - 1]))) cut.pop();
  return cut;
}

/**
 * Shorten an action / scene line to about maxWords without leaving it hanging mid-phrase
 * ("breath catching like", "with a slow" — audit #809: 71 such lines).
 * 1. Up to maxWords: unchanged. A complete line up to maxWords + half again is kept whole too.
 * 2. Longer: cut at the last natural break (comma, dash, semicolon, period) within that length.
 * 3. No break: cut before the last word that opens a new clause ("with", "as", "while", "and"…).
 * 4. Otherwise a hard cut at maxWords, dropping an unfinished noun phrase and dangling words.
 */
function truncateNatural(text, maxWords) {
  const value = String(text || '').trim();
  const words = value.split(/\s+/).filter(Boolean);
  const soft = maxWords + Math.ceil(maxWords / 2);
  if (words.length <= soft) {
    const clean = dropDangling(words);
    return clean.length === words.length ? value : clean.join(' ').replace(/[,;:\-–—]+$/, '');
  }

  const limit = Math.min(words.length - 1, soft);
  for (let i = limit - 1; i >= 1; i--) {
    if (/[,;.\-–—]$/.test(words[i])) {
      return words.slice(0, i + 1).join(' ').replace(/[,;.\-–—]+$/, '');
    }
  }
  for (let j = limit - 1; j >= 3; j--) {
    if (CLAUSE_STARTERS.has(bare(words[j]))) {
      return dropDangling(words.slice(0, j)).join(' ').replace(/[,;:\-–—]+$/, '');
    }
  }
  return dropDangling(words.slice(0, maxWords), { hardCut: true }).join(' ').replace(/[,;:\-–—]+$/, '');
}

/**
 * A greeting the model put between asterisks ("*Good morning, sunshine.* What's up?") is speech, not
 * an action: give it back to the line (#1801).
 * @returns {{action: string|null, text: string}}
 */
function splitSpokenAction(action, text) {
  if (!action || !/^(good (morning|afternoon|evening|night)|hello|hi there|hey there)\b/i.test(action)) return { action, text };
  const spoken = /[.!?…,]$/.test(action) ? action : `${action}.`;
  return { action: null, text: `${spoken} ${text}`.trim() };
}

// What the model says instead of a scene: «I can't continue this conversation. The exchange involves…» stood under her
// photo (#3144). A scene is never about «I», and a whole answer is read, not the eight words that are kept.
const NOT_A_SCENE_RE = /^\W*(?:i|i['’](?:m|ll|d|ve)|sorry|as an)\b|\b(?:this|the) (?:conversation|exchange|request|chat)\b|\b(?:explicit|sexual) (?:content|images?|requests?)\b/i;
/** Her scene line out of the model's answer, or null when it is not one. */
function sceneLine(answer) {
  const text = String(answer || '').trim();
  if (!text || NOT_A_SCENE_RE.test(text) || require('./age-guard').detectRefusal(text).refused) return null;
  const scene = text.split('\n')[0].replace(/^["'\[\(-]|["'\]\)]$/g, '').replace(/[.!]$/, '').trim();
  return truncateNatural(scene, 8) || null;
}

module.exports = {
  sceneLine, splitSpokenAction, truncateNatural };

/**
 * Drop a blunt refusal opener: "No. Nothing involving nudity — I like mystery…" → "I like mystery…".
 * Used on replies after a rewrite failed, and on old replies before they go back to the model, so it
 * stops copying the shape from its own history.
 */
function stripLectureOpener(text) {
  const s = String(text || '');
  const m = s.match(/^(\s*(?:\*[^*]*\*\s*)?)no\.\s+(?:nothing involving[^—–.!?]*[—–.!?]\s*)?/i);
  if (!m) return s;
  const rest = s.slice(m[0].length).trim();
  if (rest.length < 10) return s;
  return m[1] + rest.charAt(0).toUpperCase() + rest.slice(1);
}

module.exports.stripLectureOpener = stripLectureOpener;

// «Actions off» must cut *giggles*, not emphasis: «says *no* to», «stays *within the* rules» lost
// their words (card #1376). Emphasis is at most 3 words and either starts with a non-verb word or
// sits inside a sentence.
const EMPHASIS_WORDS = new Set(('no not never nothing you your yours me my mine we us our i so very too really only just '
  + 'all this that is am are do does did want need yes always ever one more much now here there within every').split(' '));
function stripActions(text) {
  return String(text || '').replace(/\*([^*]+)\*/g, (m, inner, at, all) => {
    const words = inner.trim().split(/\s+/);
    if (words.length > 3) return '';
    if (EMPHASIS_WORDS.has(bare(words[0]))) return inner;
    const inline = /\p{L}[ \t]+$/u.test(all.slice(0, at)) && /^[ \t]+\p{Ll}/u.test(all.slice(at + m.length));
    return inline && !/(s|ing|ly)$/i.test(words[0]) ? inner : '';
  }).replace(/[ \t]{2,}/g, ' ').trim();
}

module.exports.stripActions = stripActions;
