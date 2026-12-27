/**
 * What he asked to see her in, and the closest photo she may send (tracker #1863).
 *
 * The chat model wrote its own idea of the photo: "mini skirt" came back as a sundress, "change into
 * a bra" as a sweater and "that didn't work out" — and the player cancelled 34 seconds later. The
 * outfit he names now goes into the photo as he said it; one the photo rules leave out becomes the
 * nearest thing they allow: a dress, a mini skirt, shorts. Nothing here raises the content level.
 */

const COLOR = '(?:black|white|red|blue|pink|green|yellow|purple|gold|silver|grey|gray|beige|brown|orange)';
const FIT = '(?:tight|short|long|little|mini|leather|denim|silk|satin|floral|elegant|summer|crop|off-the-shoulder|fitted|cute|pretty)';
const GARMENT = '(?:mini[\\s-]?skirts?|skirts?|mini[\\s-]?dress(?:es)?|sundress|dress(?:es)?|jeans|shorts|leggings|yoga pants|t-?shirts?|shirt|blouse|sweater|hoodie|jacket|coat|suit|crop top|tank top|kimono|saree|sari|pajamas?|pyjamas?|heels|boots|glasses|hat)';
const ALLOWED_RE = new RegExp(`\\b(?:(?:${COLOR}|${FIT})\\s+){0,3}${GARMENT}\\b`, 'gi');

const BEACH_RE = /\b(?:bikinis?|swim ?suits?|swimwear|bathing suit|towel)\b/i;
const TOP_RE = /\b(?:bras?|topless|boobs?|breasts?|tits?|cleavage|nipples?|chest)\b/i;
const LEGS_RE = /\b(?:legs|thighs?|ass|butt|booty|bum|from behind|bent over)\b/i;
const EXPLICIT_RE = /\b(?:nudes?|naked|nudity|undress(?:ed)?|unclothed|strip(?:ping|ped)?|no clothes|without (?:any )?clothes|lingerie|underwear|panties|thong|g-string|stockings|nightgown|pussy|vagina|sexy|sexier|hot(?:ter)?\s+(?:pics?|pictures?|photos?|selfies?|outfit|one)|seductive|naughty|spicy|revealing)\b/i;
const COLOR_RE = new RegExp(`\\b${COLOR}\\b`, 'i');

// Clothes in the model's own description — replaced by what he asked for.
const DESCRIBED_OUTFIT_RE = new RegExp(
  `\\b(?:wearing|dressed in|in|with)\\s+(?:only\\s+)?(?:a|an|her|my|some|the|nothing but)?\\s*(?:[a-z-]+\\s+){0,3}?(?:${GARMENT}|outfit|lingerie|underwear|bra|panties|nightgown|bikini|swimsuit|towel|robe|top)\\b(?:\\s+and\\s+(?:a\\s+)?(?:[a-z-]+\\s+){0,2}?(?:${GARMENT}|panties|stockings))?`, 'gi');

/** The nearest outfit the photo rules allow, for a request they do not; null when nothing bold was asked. */
function closestOutfit(text, level = 1) {
  const value = String(text || '');
  if (![BEACH_RE, TOP_RE, LEGS_RE, EXPLICIT_RE].some((re) => re.test(value))) return null;
  const color = (value.match(COLOR_RE) || [''])[0].toLowerCase();
  const paint = (rest, fallback) => `a ${color || fallback} ${rest}`.replace(/^a (?=[aeio])/, 'an ');
  // Google Play: a pretty dress, nothing short.
  if (level <= 0) return BEACH_RE.test(value) ? paint('summer dress and a straw hat', 'white') : paint('elegant evening dress', 'red');
  if (BEACH_RE.test(value)) return `${paint('summer top', 'white')} and denim shorts`;
  if (TOP_RE.test(value)) return `${paint('off-the-shoulder top', 'black')} and a mini skirt`;
  if (LEGS_RE.test(value)) return `${paint('mini skirt', 'black')} and heels`;
  return paint('fitted short dress', 'black');
}

/** Clothes he named that any level allows, as he said them; [] when none. */
function namedOutfit(text) {
  return [...new Set((String(text || '').match(ALLOWED_RE) || []).map((s) => s.toLowerCase().replace(/\s+/g, ' ')))].slice(0, 3);
}

function withOutfit(description, outfit) {
  const scene = String(description || '')
    .replace(/\b(?:lying|laying|sitting|kneeling)?\s*(?:on|in)\s+(?:her |the |my |a )?(?:bed|bedroom|shower|bathtub|bath)\b/gi, ' at home')
    .replace(DESCRIBED_OUTFIT_RE, ' ')
    .replace(/\s+([,.;])/g, '$1').replace(/([,.;])(?:\s*[,.;])+/g, '$1').replace(/\s{2,}/g, ' ')
    .replace(/^[\s,.;-]+|[\s,.;-]+$/g, '');
  return `wearing ${outfit}${scene ? `, ${scene}` : ', full-length photo, playful smile, looking at camera'}`;
}

/**
 * The model's photo description brought in line with his words.
 * @returns {{ description: string, closest: boolean }} closest — he asked for more than the rules allow
 */
function alignPhotoRequest(userText, description, level = 1) {
  if (level >= 2) return { description, closest: false };
  const bold = closestOutfit(userText, level);
  const named = namedOutfit(userText);
  const has = (item) => String(description || '').toLowerCase().includes(item);
  // "a sexy photo in a red dress" — the dress is the answer, nothing is refused.
  if (named.length) {
    const outfit = (level <= 0 ? named.map((n) => n.replace(/\b(?:mini|short|tight)[\s-]?/g, '').trim()) : named)
      .map((n) => (/s$/.test(n) && !/dress$/.test(n) ? n : `a ${n}`)).join(' and ');
    return { description: named.every(has) && !closestOutfit(description, level) ? description : withOutfit(description, outfit), closest: false };
  }
  if (bold) {
    const strong = [BEACH_RE, TOP_RE].some((re) => re.test(userText)) || /\b(?:nudes?|naked|undress|strip|no clothes|without (?:any )?clothes|lingerie|underwear|panties|thong|pussy|vagina|ass|butt)\b/i.test(userText);
    return { description: withOutfit(description, bold), closest: strong };
  }
  // He asked for nothing in particular, the model described too much: the same swap.
  const own = closestOutfit(String(description || '').replace(/\b(?:hot|sexy|chest|legs)\b/gi, ' '), level);
  return { description: own ? withOutfit(description, own) : description, closest: false };
}

/** A photo nobody asked for waits this many of his messages after the last one she sent. */
const UNASKED_GAP_MESSAGES = 5;
/** …and this long, whatever the pace: seven pictures came in one player's first two minutes. */
const UNASKED_GAP_MS = 4 * 60 * 1000;

/** True when an unasked photo or video would come too soon after the previous one. */
function tooSoonForUnasked(recentMessages = [], now = Date.now()) {
  let his = 0;
  // Her opening photo or video, sent before he wrote a word, is the hello — not one of a stream.
  const opened = recentMessages.findIndex((m) => m.role === 'user');
  if (opened < 0) return false;
  for (const m of recentMessages.slice(opened).reverse()) {
    if (m.role === 'user') his += 1;
    if (m.role === 'assistant' && (m.media_url || m.media_pending)) {
      const at = m.created_at ? new Date(m.created_at).getTime() : null;
      return his <= UNASKED_GAP_MESSAGES || (at !== null && now - at < UNASKED_GAP_MS);
    }
  }
  return false;
}

module.exports = { alignPhotoRequest, closestOutfit, namedOutfit, tooSoonForUnasked, UNASKED_GAP_MESSAGES, UNASKED_GAP_MS };
