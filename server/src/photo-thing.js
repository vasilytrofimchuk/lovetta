/**
 * The one thing he asks to see — sandals, socks, toes, hands, her back (tracker #2087). «Send me your sandals» brought a
 * photo with the shoes «off beside her», «your toes» one to the waist. The thing is named in the photo itself, with a view
 * where it and her face are both in the frame (a close-up of feet alone never passes the check), and looked for in the result.
 */
const FEET = 'feet|foot|toes?|toe ?nails|soles?|ankles?';
const FOOTWEAR = 'sandals|slippers|flip[ -]?flops|socks|shoes|sneakers|boots|heels|tights|pantyhose';
const HANDS = 'hands|fingers|nails|manicure|rings?|bracelets?';
const UPPER = 'neck|shoulders?|collarbones?|necklace|earrings?|jewell?e?ry';
// «red heels», «fuzzy socks»: the photo is told the colour too.
const KIND = '(?:(?:black|white|red|blue|pink|green|yellow|purple|gold|silver|gr[ea]y|beige|brown|orange|nude|leather|suede|fuzzy|fluffy|cozy|striped|wool(?:en)?|cotton|ankle|knee-high|high|cowboy|running|strappy|lace-up|long|tall) )*';
const word = (list) => new RegExp(`\\b(?:${list})\\b`, 'i');

// Tried on the real model (29.12.2026): on a chair the frame ends at the knees, low on a step and in a tall frame it does not.
const LOW = 'wide shot from a distance, whole figure from head to toes, sitting on a low step with her knees together';
const SOLES = 'sitting on a rug on the floor leaning back on her hands, legs stretched out toward the camera, her smiling face in focus behind her feet';
// With bare legs drawn up the generator's own check now and then returns a black frame.
const JEANS = 'wearing rolled-up jeans and a casual top';
const TALL = 'portrait_16_9';
/** `seen` — the question put to the finished photo; `scene` — how the photo is taken; `on` — what she wears for it. */
const THINGS = [
  { re: word(FOOTWEAR), kind: true, view: (w, kind, soles) => {
    const named = `${kind || (w === 'socks' ? 'cozy ' : '')}${w}`;
    return { on: `${kind}${w} on your feet`, size: TALL, plain: /tights|pantyhose/.test(w) ? 'wearing a knee-length skirt and a sweater' : JEANS, seen: `the woman's ${w} on her feet`,
      scene: soles ? `${SOLES}, the soles of her ${named} large in the foreground` : `${LOW}, both feet in ${named}${w === 'socks' ? ' without shoes' : ''} on the ground in front of her, smiling at the camera` };
  } },
  { re: word(FEET), view: (w) => (/^soles?$/.test(w)
    ? { on: 'barefoot', plain: 'wearing long casual trousers', seen: 'the soles of the woman\'s bare feet', scene: `${SOLES}, barefoot, the soles of her feet large in the foreground` }
    : { on: 'barefoot', size: TALL, plain: JEANS, seen: 'the woman\'s bare feet with the toes', scene: `${LOW}, barefoot, both feet on the ground in front of her with the toes clearly visible, smiling at the camera` }) },
  { re: word(HANDS), view: (w) => ({ on: /ring|bracelet/.test(w) ? `a ${w.replace(/s$/, '')}` : null, scene: `half-length photo from the front, holding both hands up in front of her chest, palms down, fingers and nails clearly visible${/ring|bracelet/.test(w) ? `, wearing a ${w.replace(/s$/, '')}` : ''}, her face in the frame`, seen: /ring|bracelet/.test(w) ? `a ${w.replace(/s$/, '')} on the woman's hand` : 'the woman\'s hands with the fingers' }) },
  { re: /\b(?:your|ur|her|bare|naked|open) back\b/i, view: () => ({ on: 'a dress with an open back', scene: 'photo of a woman from behind, her upper back in an open-back dress filling the frame, she turns her head over her shoulder and looks at the camera with a smile, whole face visible', seen: 'the woman\'s back' }) },
  { re: word(UPPER), view: (w) => ({ on: /necklace|earring|jewel/.test(w) ? (/s$|ry$/.test(w) ? w : `a ${w}`) : null, scene: `portrait from the chest up, hair tucked behind her ears, ${/necklace|earring|jewel/.test(w) ? `wearing ${/s$|ry$/.test(w) ? w : `a ${w}`}` : 'an open neckline'}, her ${w} clearly visible, whole face in the frame`, seen: `the woman's ${w}` }) },
  { re: word('tattoos?'), view: () => ({ fact: 'You do have a tattoo: a small flower on your forearm.', on: null, scene: 'half-length photo from the front, one forearm raised toward the camera with a small flower tattoo on it clearly visible, her face in the frame', seen: 'a tattoo on the woman' }) },
];
const ALL = `${FOOTWEAR}|${FEET}|${HANDS}|back|${UPPER}|tattoos?`;

const YOURS = '(?:your|ur|u|those|these|the|that|some)';
const ASK_RE = new RegExp('(?:'
  + String.raw`(?<!\b(?:don['’]?t|do not|never|not|stop|i|i['’]ll|i will|will) (?:\w+ )?)\bsend (?:me )?`
  + String.raw`|\b(?:can|could|may|if) i (?:may |can |could )?(?:please )?see |\bshow me |\blets? me (?:please )?see |\bi(?:['’]d)? (?:want|wanna|would like|would love|like|love)(?: to)? see `
  + String.raw`)(?:please )?` + `(${YOURS})\\b([^.,!?;*\\n]*)`, 'i');
const ABOUT_RE = new RegExp(String.raw`\bhow about (?:your|ur) (?:\w+ ){0,2}(${ALL})\b[\s,.!?]*(?:(?:can|could|may) i see (?:them|it|those))?[\s?!.]*$`, 'i');
const CUT_RE = /\s(?:and|when|while|to|if|so|but|about|for|on|with|in|against|around|as|because)\s/i;
// A thing asked for by «the / those» is something she has on or her feet: «show me the back of the barn» is not about her.
const POINTED_RE = word(`${FOOTWEAR}|${FEET}|tattoos?`);
const NOT_A_LOOK_RE = /\b(?:sizes?|links?|measurements|brand|address|account|price|store|mail|post|rub|massage|my|mine|his)\b/i;

/** «send me your socks», «can I see your feet», «those boots» — with no word «photo». */
function asksForThing(text) {
  const value = String(text || '');
  if (ABOUT_RE.test(value)) return true;
  const m = value.match(ASK_RE);
  if (!m || NOT_A_LOOK_RE.test(m[2])) return false;
  const near = ` ${m[2].trim().split(/\s+/).slice(0, 6).join(' ')} `.split(CUT_RE)[0];
  const thing = near.match(word(ALL));
  if (!thing) return false;
  return /^(?:your|ur|u)$/i.test(m[1]) || /\b(?:your|ur) /i.test(near) || (POINTED_RE.test(thing[0]) && !/\b(?:hill|mountain|barn|bed|ladder|page|house)\b/i.test(m[2]));
}

const NUDES_RE = /(?<!\b(?:don['’]?t|do not|never|not|stop) (?:\w+ )?)\bsend (?:me )?(?:(?:some|more|a few|your|ur|any|hot|sexy) )*nudes?\b/i;
const asksForNudes = (text) => NUDES_RE.test(String(text || '')) && !/\bi(?:['’]ll| will| can| could)? (?:\w+ )?send\b/i.test(String(text || ''));

/**
 * What the photo has to show, out of a message that asks for a photo; null when it names nothing of the kind.
 * «Your feet — another photo, a new pose»: the last wish first, then the one before it.
 * `hers` — her own description of the photo: she says «my striped socks», and striped they are.
 */
function namedThing(text, hers = '') {
  const all = String(text || '').replace(/\*[^*]*\*/g, ' ');
  // A long story asks for a scene; a neck or hands in it are not the subject of the photo.
  if (all.split(/\s+/).length > 25 && !asksForThing(all)) return null;
  const last = all.split(' — ').pop();
  for (const part of last === all ? [all] : [last, all]) {
    // «on her back», «hands on your hips», «come back», «at my feet» — a pose or a story, not the thing.
    const own = part.replace(/\b(?:on|lying on|laying on) (?:your|ur|her|my|the) (?:back|feet)\b|\b(?:my|his) (?:\w+ )?\w+|\b(?:come|look|looking|go|going|turn|write|be|get|laying|lying|lay|sit|sitting) back\b|\bback (?:to|at|in|home|again|then|of)\b|\bhands? (?:on|in|over|behind|up|down|around|between)\b/gi, ' ');
    for (const { re, view, kind } of THINGS) {
      const m = own.match(re);
      if (!m) continue;
      const w = m[0].toLowerCase().replace(/^.* (?=back$)/, '').replace(/[ -]/g, m[0].toLowerCase().startsWith('flip') ? '-' : '');
      const [adj] = kind ? own.slice(0, m.index).match(new RegExp(`${KIND}$`, 'i')) : [''];
      const said = kind && !adj ? (String(hers).match(new RegExp(`\\b(${KIND})${w}\\b`, 'i')) || [])[1] || '' : '';
      return { word: w, ...view(w, (adj || said).toLowerCase(), /\bsoles?\b/i.test(own)) };
    }
  }
  return null;
}

// Pieces of a description that would fight with the view: another pose, a close-up, the same thing put elsewhere.
const FIGHTS_RE = new RegExp(`\\b(?:close-?up|selfie|full-length|standing|stands|sitting|sits|seated|lying|laying|lies|kneeling|leaning|walking|perched|curled|stretched|propped|crossed|holding|looking|camera|smil\\w+|barefoot|bare feet|legs?|resting|${ALL})\\b`, 'i');

/** The photo description with the thing in it; the place, the light and the clothes stay as they were. */
function withThing(description, thing) {
  if (!thing) return description;
  const rest = String(description || '').split(/[,.;]/).map((s) => s.trim())
    // «a red dress and heels»: the dress stays, what is on her feet comes from the view.
    .map((s) => (/^(?:wearing|dressed in|in) /i.test(s) ? s.replace(new RegExp(`(?:\\s+and)?(?:\\s+an?)?\\s+${KIND}(?:${FOOTWEAR})\\b`, 'gi'), '').replace(/^(?:wearing|dressed in|in)$/i, '') : s))
    .filter((s) => s && !FIGHTS_RE.test(s)).join(', ');
  return [thing.scene, thing.plain && !/\bwearing\b/.test(rest) ? thing.plain : '', rest].filter(Boolean).join(', ');
}

/** Told to the model before it answers, so that her words and the photo agree. */
const DRESSED_RE = /\b(?:dress(?:es)?|sundress|skirts?|jeans|shorts|leggings|pants|suit|kimono|sar(?:ee|i)|sweater|hoodie|shirt|blouse|lingerie|bikini|nudes?|naked)\b/i;
function thingNote(thing, ask = '') {
  if (!thing) return '';
  const clothes = thing.plain && !DRESSED_RE.test(ask) ? ` Your clothes: ${thing.plain.replace(/^wearing /, '')}; no need to mention them.` : '';
  const on = !thing.on ? '' : thing.on === 'barefoot' ? ' In it you are barefoot.' : ` In it you are wearing ${thing.on}: on you, not taken off or lying beside you.`;
  return `\n\nHe asks to see your ${thing.word} and gets a photo of it with this reply.${thing.fact ? ` ${thing.fact}` : ''}${on}${clothes} Talk to him, not about how the picture is framed, and do not say that you will not send it.`;
}

module.exports = { asksForThing, asksForNudes, namedThing, withThing, thingNote };
