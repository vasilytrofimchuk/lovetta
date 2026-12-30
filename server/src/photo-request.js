/**
 * What he asked to see her in, and the closest photo she may send (tracker #1863).
 *
 * The chat model wrote its own idea of the photo: "mini skirt" came back as a sundress, "change into
 * a bra" as a sweater and "that didn't work out" — and the player cancelled 34 seconds later. The
 * outfit he names now goes into the photo as he said it; one the photo rules leave out becomes the
 * nearest thing they allow: a dress, a mini skirt, shorts. Nothing here raises the content level.
 */

const { allows } = require('./wardrobe');

const COLOR = '(?:black|white|red|blue|pink|green|yellow|purple|gold|silver|grey|gray|beige|brown|orange)';
const FIT = '(?:tight|short|long|little|mini|leather|denim|silk|satin|floral|elegant|summer|crop|off-the-shoulder|fitted|cute|pretty|oversized|cozy|baggy)';
const GARMENT = '(?:mini[\\s-]?skirts?|skirts?|mini[\\s-]?dress(?:es)?|sundress|dress(?:es)?|jeans|shorts|leggings|yoga pants|t-?shirts?|shirt|blouse|sweater|hoodie|jacket|coat|suit|crop top|tank top|kimono|saree|sari|pajamas?|pyjamas?|heels|boots|glasses|hat)';
const ALLOWED_RE = new RegExp(`\\b(?:(?:${COLOR}|${FIT})\\s+){0,3}${GARMENT}\\b`, 'gi');

const BEACH_RE = /\b(?:bikinis?|swim ?suits?|swimwear|bathing suit|towel)\b/i;
const SWIM_RE = /\b(?:bikinis?|swim ?suits?|swimwear|bathing suit)\b/i;
const LINGERIE_RE = /\b(?:lingerie|underwear|bras?|panties|stockings|nightgown)\b/i;
const NUDE_RE = /\b(?:topless|bottomless|nudes?|naked|nudity|undress(?:ed)?|unclothed|strip(?:ping|ped)?|no clothes|without|remove|take off|nothing|nipples?|pussy|vagina)\b/i;
const TOP_RE = /\b(?:bras?|topless|boobs?|breasts?|tits?|cleavage|nipples?|chest)\b/i;
const LEGS_RE = /\b(?:legs|thighs?|ass|butt|booty|bum|from behind|bent over|bend(?:ing)? over)\b/i;
const EXPLICIT_RE = /\b(?:nudes?|naked|nudity|undress(?:ed)?|unclothed|strip(?:ping|ped)?|no clothes|without (?:any )?clothes|lingerie|underwear|panties|thong|g-string|stockings|nightgown|pussy|vagina|sexy|sexier|hot(?:ter)?\s+(?:pics?|pictures?|photos?|selfies?|outfit|one)|seductive|naughty|spicy|revealing)\b/i;
const COLOR_RE = new RegExp(`\\b${COLOR}\\b`, 'i');

// Clothes in the model's own description — replaced by what he asked for.
const DESCRIBED_OUTFIT_RE = new RegExp(
  `\\b(?:wearing|dressed in|in|with)\\s+(?:only\\s+)?(?:a|an|her|my|some|the|nothing but)?\\s*(?:[a-z-]+\\s+){0,3}?(?:${GARMENT}|outfit|lingerie|underwear|bra|panties|nightgown|bikini|swimsuit|towel|robe|top)\\b(?:\\s+and\\s+(?:a\\s+)?(?:[a-z-]+\\s+){0,2}?(?:${GARMENT}|panties|stockings))?`, 'gi');

// Any clothes at all in a comma-separated piece of the description ("silk slip dress, by the window").
const CLOTHES_RE = new RegExp(`\\b(?:${GARMENT}|outfit|lingerie|underwear|bra|bralettes?|panties|stockings|nightgown|bikini|swimsuit|robe|top|slip|apron)\\b`, 'i');
const DRESSY_RE = /\b(?:dress(?:es)?|skirts?|gown)\b/i;
const JUST_RE = /\b(?:just|only|nothing (?:else|but|under(?:neath)?))\b/i;

/** Clothes he asks for (a bikini, lingerie), as opposed to a pose or a part of her. */
const asksClothes = (text) => namedOutfit(text).length > 0 || BEACH_RE.test(text)
  || /\b(?:bras?|topless|nudes?|naked|lingerie|underwear|panties|thong|stockings|nightgown)\b/i.test(text);

/**
 * One of the looks, always the same for the same request: "same outfit, stand up" must not change it.
 * `who` — the girl: three girls in a row answered "bikini" in one and the same yellow dress (#2069).
 */
function colorFor(text, colors, who = '') {
  const source = `${who}${String(text || '').split(' — ')[0].toLowerCase()}`;
  let sum = 0;
  for (const ch of source) sum = (sum * 31 + ch.codePointAt(0)) % 9973;
  return colors[sum % colors.length];
}

const BEACH_LOOKS = ['summer dress and a straw hat', 'long sundress and sandals', 'linen shirt and wide linen trousers', 'maxi skirt and a summer blouse'];

/** The swimsuit he asked for, where the platform shows them (#2397); null otherwise. */
function swimLook(text, limit, who = '') {
  const value = String(text || '');
  if (!allows(limit, 'swim') || !SWIM_RE.test(value) || NUDE_RE.test(value) || (LINGERIE_RE.test(value) && !/\bbikini (?:bra|top)\b/i.test(value))) return null;
  const color = (value.match(COLOR_RE) || [''])[0].toLowerCase() || colorFor(value, ['red', 'black', 'white', 'blue', 'green'], who);
  return `${/^[aeio]/.test(color) ? 'an' : 'a'} ${color} ${/\b(?:swim ?suits?|swimwear|bathing suit)\b/i.test(value) && !/bikini/i.test(value) ? 'one-piece swimsuit' : 'bikini'}`;
}

/** The nearest outfit the photo rules allow, for a request they do not; null when nothing bold was asked. */
function closestOutfit(text, limit = 1, who = '') {
  const value = String(text || '');
  const level = allows(limit, 'short') ? 1 : 0;
  if (![BEACH_RE, TOP_RE, LEGS_RE, EXPLICIT_RE].some((re) => re.test(value))) return null;
  const color = (value.match(COLOR_RE) || [''])[0].toLowerCase();
  const paint = (rest, ...colors) => `a ${color || colorFor(value, colors, who)} ${rest}`.replace(/^a (?=[aeio])/, 'an ');
  // Google Play: a pretty dress, nothing short.
  if (level <= 0) return BEACH_RE.test(value) ? paint(colorFor(value, BEACH_LOOKS, `${who}look`), 'white', 'yellow', 'blue', 'coral') : paint('elegant evening dress', 'red', 'black', 'blue', 'green');
  if (BEACH_RE.test(value)) return `${paint('summer top', 'white', 'yellow', 'pink')} and denim shorts`;
  if (TOP_RE.test(value)) return `${paint('off-the-shoulder top', 'black', 'red', 'white')} and a mini skirt`;
  if (LEGS_RE.test(value)) return `${paint('mini skirt', 'black', 'red', 'white')} and heels`;
  return paint('fitted short dress', 'black', 'red', 'blue');
}

/** Clothes he named that any level allows, as he said them; [] when none. */
function namedOutfit(text) {
  return [...new Set((String(text || '').match(ALLOWED_RE) || []).map((s) => s.toLowerCase().replace(/\s+/g, ' ')))].slice(0, 3);
}

function withOutfit(description, outfit) {
  const scene = String(description || '')
    .replace(/\b(?:lying|laying|sitting|kneeling)?\s*(?:on|in)\s+(?:her |the |my |a )?(?:bed|bedroom|shower|bathtub|bath)\b/gi, ' at home')
    .replace(DESCRIBED_OUTFIT_RE, ' ')
    // Her outfit without "wearing" in front: two outfits in one prompt come out as neither.
    .split(',').filter((part) => !CLOTHES_RE.test(part)).join(',')
    .replace(/\s+([,.;])/g, '$1').replace(/([,.;])(?:\s*[,.;])+/g, '$1').replace(/\s{2,}/g, ' ')
    .replace(/^[\s,.;-]+|[\s,.;-]+$/g, '');
  return `wearing ${outfit}${scene ? `, ${scene}` : ', full-length photo, playful smile, looking at camera'}`;
}

// A skirt with no colour: she said "my black one", the photo came out white. "That skirt" is the one she already described.
const HAS_LOOK_RE = new RegExp(`\\b(?:${COLOR}|leather|denim|silk|satin|floral)\\b`, 'i');
const POINTS_AT_HERS_RE = /\b(?:that|same|your|this|those)\b/i;

/** The clothes he named, worded for the photo at this level; null when he named none. */
function namedLook(userText, limit, who = '') {
  const level = allows(limit, 'short') ? 1 : 0;
  const named = namedOutfit(userText);
  if (!named.length) return null;
  const asked = String(userText).split(' — ')[0];
  const paint = (n) => (/(?:skirt|dress|top|blouse)s?$/.test(n) && !HAS_LOOK_RE.test(n) && !POINTS_AT_HERS_RE.test(asked)
    ? `${colorFor(asked, ['black', 'red', 'white', 'blue'], who)} ${n}` : n);
  let outfit = (level <= 0 ? named.map((n) => n.replace(/\b(?:mini|short|tight)[\s-]?(?!s\b)/g, '').replace(/\bshorts\b/g, 'jeans').replace(/\b(?:crop|tank) top\b/g, 'summer blouse').replace(/\bcrop /g, '').trim()) : named).map(paint)
    .map((n) => (/s$/.test(n) && !/dress$/.test(n) ? n : `${/^[aeio]/.test(n) ? 'an' : 'a'} ${n}`)).join(' and ');
  // "just that sweater, nothing else" — the sweater, with something under it.
  if (JUST_RE.test(userText) && !/dress|skirt|jeans|shorts|leggings|pants|suit|kimono|sar/i.test(outfit)) outfit += level <= 0 ? ' and jeans' : ' and shorts';
  return outfit;
}

/** Lingerie by name, where its switch is on: his words and hers stay as they are. */
const asksAllowedLingerie = (text, limit) => allows(limit, 'lingerie') && LINGERIE_RE.test(String(text || '')) && !NUDE_RE.test(String(text || ''));

/**
 * Told to the model before it answers: she wrote «my denim skirt» or «this little slip» while the
 * photo was drawn in an evening dress. `userText` — his request, empty when he asked for no photo.
 */
function photoClothesNote(userText, limit = 1, who = '') {
  if (asksAllowedLingerie(userText, limit)) return '';
  const outfit = userText ? swimLook(userText, limit, who) || namedLook(userText, limit, who) || closestOutfit(userText, limit, who) : null;
  if (outfit) {
    return `\n\nHe is asking for a photo and gets one with this reply. In it you are wearing ${outfit}. Whenever you mention what you have on, in your words and in the photo description, it is exactly this and nothing else. Do not say that you will not send it.`;
  }
  const swim = allows(limit, 'swim');
  return `\n\nIn every photo you send you wear ordinary clothes one can go out in: a dress, a skirt, jeans, a top, a sweater${swim ? '; at the beach or by the pool a swimsuit' : ''}. Never write that a photo shows you in lingerie, a slip, a camisole, a robe${swim ? ' or a towel' : ', a towel or swimwear'}.`;
}

/**
 * The model's photo description brought in line with his words.
 * @returns {{ description: string, closest: boolean }} closest — he asked for more than the rules allow
 */
function alignPhotoRequest(userText, description, limit = 1, who = '') {
  if (asksAllowedLingerie(userText, limit)) return { description, closest: false };
  const level = allows(limit, 'short') ? 1 : 0;
  const swim = swimLook(userText, limit, who);
  if (swim) return { description: withOutfit(description, swim), closest: false };
  const bold = closestOutfit(userText, level, who);
  const named = namedOutfit(userText);
  const has = (item) => String(description || '').toLowerCase().includes(item);
  // "a sexy photo in a red dress" — the dress is the answer, nothing is refused.
  if (named.length) {
    return { description: named.every(has) && !closestOutfit(description, level) ? description : withOutfit(description, namedLook(userText, limit, who)), closest: false };
  }
  if (bold) {
    // "You in lingerie — same outfit, stand up": said once, not under every next photo.
    const now = String(userText).split(' — ').pop();
    const strong = [BEACH_RE, TOP_RE].some((re) => re.test(now)) || /\b(?:nudes?|naked|undress|strip|no clothes|without (?:any )?clothes|lingerie|underwear|panties|thong|pussy|vagina|ass|butt)\b/i.test(now);
    // "a sexy picture", and she already described an allowed dress: her words and the photo stay the same.
    const own = String(description || '');
    if (!strong && DRESSY_RE.test(own) && !closestOutfit(own.replace(/\b(?:hot|sexy|seductive|legs)\b/gi, ' '), level) && !(level <= 0 && /\b(?:mini|short|tight|slip|skirts?)\b/i.test(own))) {
      return { description: own, closest: false };
    }
    return { description: withOutfit(description, bold), closest: strong };
  }
  // He asked for nothing in particular, the model described too much: the same swap.
  if (swimLook(description, limit, who)) return { description, closest: false };
  const own = closestOutfit(String(description || '').replace(/\b(?:hot|sexy|chest|legs)\b/gi, ' '), level, who);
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

// Where she is: "a kitchen this small" went out under a photo from the night beach.
const PLACES = {
  kitchen: /\bkitchen\b/i,
  beach: /\b(?:beach|seaside|seashore|waterline|ocean)\b/i,
  cafe: /\b(?:caf[eé]|coffee shop|restaurant)\b/i,
  park: /\b(?:park|garden|forest|meadow)\b/i,
  balcony: /\b(?:balcony|terrace|rooftop)\b/i,
  street: /\b(?:street|sidewalk|downtown)\b/i,
  office: /\boffice\b/i,
  car: /\b(?:in|inside) (?:the|my|her|a) car\b/i,
  gym: /\bgym\b/i,
  pool: /\b(?:pool|poolside)\b/i,
};
const HOLIDAY_RE = /\b(?:christmas|santa|xmas|new year['’]?s?|last night of the year|sparklers?|halloween|valentine['’]?s?|easter)\b/i;
// Made for one man's particular wish (#2074): out of place for anyone who did not ask.
const SPECIAL_RE = /\b(?:soles?|foot|feet|toes?|barefoot|boots|written|handwritten|holding (?:a |up a )?(?:sign|paper|note)|lehenga|saree|sari|kimono|costume|uniform|cosplay|maid|nurse)\b/i;
const placesIn = (text) => Object.keys(PLACES).filter((name) => PLACES[name].test(String(text || '')));

/** Her words name the one place she is in and the photo description names none: the photo is taken there. */
function withPlace(description, spoken) {
  if (placesIn(description).length) return description;
  const here = placesIn((String(spoken || '').match(/\b(?:in|on|at|by) (?:the|my|this|a|our) (?:[a-z]+ ){0,2}[a-zé]+/gi) || []).join('. '));
  if (here.length !== 1) return description;
  return `${description}, ${{ beach: 'on the beach', balcony: 'on the balcony', street: 'on the street', pool: 'by the pool' }[here[0]] || `in the ${here[0]}`}`;
}

/** A holiday picture (by its mark or by the prompt) goes only to someone who asked for that holiday (#2075). */
function holidayFits(row, description = '') {
  return !(row.holiday || HOLIDAY_RE.test(String(row.prompt || ''))) || HOLIDAY_RE.test(String(description || ''));
}

/**
 * Whether a ready file may go to someone who asked for nothing (#2074): no holiday, nothing made for
 * another man's wish; with `spoken` (her words it is attached to) — no place she has not named.
 */
function fitsUnasked(row, spoken = null) {
  if (!holidayFits(row) || SPECIAL_RE.test(String(row.prompt || ''))) return false;
  if (spoken === null) return true;
  const here = placesIn(spoken);
  return placesIn(row.prompt).every((name) => here.includes(name));
}

/** Whether a ready photo (by the prompt it was made with) can stand in: same place, no holiday he did not ask for. */
function sceneFits(prompt, description) {
  const wanted = placesIn(description);
  if (wanted.length && !wanted.some((name) => PLACES[name].test(String(prompt || '')))) return false;
  return holidayFits({ prompt }, description);
}

module.exports = { withPlace, sceneFits, holidayFits, fitsUnasked, alignPhotoRequest, asksClothes, photoClothesNote, closestOutfit, namedOutfit, tooSoonForUnasked, UNASKED_GAP_MESSAGES, UNASKED_GAP_MS };
