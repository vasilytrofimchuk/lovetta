/**
 * What she may wear in photos and videos, by kind of clothes and by platform (#2397). It used to be
 * one number, 0–3, in which a swimsuit and lingerie were the same thing.
 * plain — everyday clothes; short — shorts, a mini skirt, a crop top, cleavage; swim — swimwear;
 * lingerie — underwear, nightwear, see-through, only a towel; nude — never allowed, no switch.
 *
 * A limit is { level, outfits, unrated }: `level` still caps how suggestive the pose is
 * (media-check), `unrated` is the level a file may have while nobody has read its clothes yet.
 * A plain number is accepted as well: 0 everyday clothes, 1 short ones, 2 and up — no limit.
 */
const OUTFITS = ['plain', 'short', 'swim', 'lingerie', 'nude'];
const SWITCHES = ['short', 'swim', 'lingerie'];
const isOutfit = (value) => OUTFITS.includes(value);

function limitFrom({ short = false, swim = false, lingerie = false } = {}) {
  const level = lingerie ? 2 : short || swim ? 1 : 0;
  return {
    level,
    outfits: ['plain', short && 'short', swim && 'swim', lingerie && 'lingerie'].filter(Boolean),
    // A file rated 1 may be a swimsuit or a mini skirt: until it is read, only where both are fine.
    unrated: short && swim ? level : 0,
  };
}

function photoLimit(value) {
  if (value && typeof value === 'object') return value;
  const n = Number(value) || 0;
  if (n >= 2) return { level: n, outfits: OUTFITS, unrated: n };
  return n === 1 ? { level: 1, outfits: ['plain', 'short'], unrated: 1 } : { level: 0, outfits: ['plain'], unrated: 0 };
}

const allows = (limit, outfit) => photoLimit(limit).outfits.includes(outfit);

/** May this file be shown under this limit? */
function fileFits(limit, { level, outfit }) {
  const l = photoLimit(limit);
  return outfit ? l.outfits.includes(outfit) && (level ?? 0) <= l.level : (level ?? 0) <= l.unrated;
}

/** The same rule as a condition on companion_media; a file with no level counts as 2 (made before v71). */
function fileFitsSql(alias, limit) {
  const l = photoLimit(limit);
  const kinds = l.outfits.filter(isOutfit).map((o) => `'${o}'`).join(',');
  return `(CASE WHEN ${alias}.outfit IS NULL THEN COALESCE(${alias}.content_level, 2) <= ${Number(l.unrated)}
            ELSE ${alias}.outfit IN (${kinds}) AND COALESCE(${alias}.content_level, 2) <= ${Number(l.level)} END)`;
}

/**
 * The check often calls a mini skirt or shorts «plain» (seen on the stand, #2397): a file made with
 * those words is at least «short», one made as a swimsuit photo at least «swim».
 */
const outfitSql = (seen, prompt) => `(CASE
  WHEN ${seen} IN ('plain', 'short') AND ${prompt} ~* '\\m(bikinis?|swim ?suits?|swimwear)\\M' THEN 'swim'
  WHEN ${seen} = 'plain' AND ${prompt} ~* '\\m(shorts|mini[- ]?(skirts?|dress(es)?)|short dress|crop top)\\M' THEN 'short'
  ELSE ${seen} END)`;

module.exports = { outfitSql, OUTFITS, SWITCHES, isOutfit, limitFrom, photoLimit, allows, fileFits, fileFitsSql };
