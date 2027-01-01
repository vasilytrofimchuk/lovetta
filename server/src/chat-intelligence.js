/**
 * Lightweight chat quality helpers derived from user-chat research.
 *
 * Keep this module deterministic and cheap: it runs on every chat turn before
 * the model call, so it should only classify, shape prompts, and store compact
 * scene/style state.
 */

const { asksClothes, closestOutfit, namedOutfit } = require('./photo-request');
const { asksForThing, asksForNudes } = require('./photo-thing');

const TAG_LIMIT = 12;

const LANGUAGE_PATTERNS = [
  { code: 'bn', re: /[\u0980-\u09ff]/ },
  { code: 'hi', re: /[\u0900-\u097f]/ },
  { code: 'es', re: /\b(hola|amor|bebe|beso|besame|corazon|te amo|quiero)\b/i },
  { code: 'bn-latn', re: /\b(tumi|ami|bhalobashi|valo|kemon|jan|jaan|shona|sona|babu|chumu|kiss koro|ki korcho|dekhao)\b/i },
  { code: 'hi-latn', re: /\b(tum|mujhe|pyaar|pyar|jaan|chumma|dikhao|bhejo|kya kar rahi|kaise ho)\b/i },
];

// A video costs real money, so only words that ask for one count: a bare "move" or "dance" is just talk
// ("how soon can you move?", "may I have this dance?").
const MEDIA_VIDEO_RE = /\b(videos?|clips?|reels?|nachte)\b|\b(dance|twerk)(\s+\w+)?\s+for me\b|\b(move|walk) for me\b|\bdo (a |your )?(\w+ )?(dance|twerk)\b|\bshow me (your |a )?(\w+ )?(moves|dance|twerk|walk)\b/i;
const MEDIA_IMAGE_RE = /\b(photos?|pics?|pictures?|images?|selfies?|snaps?|send.*(?:me )?(?:something|one)|show me|proof|dekhao|dikhao|bhejo|chobi|chhobi|chobi dao|nude|naked)\b/i;
const EXPLICIT_RE = /\b(sex|fuck|fucking|pussy|dick|cock|cum|orgasm|horny|nude|naked|boobs?|breasts?|ass|anal|blowjob|suck|wet|hard|masturbat|threesome)\b/i;
const ROMANCE_RE = /\b(love|miss you|kiss|hug|cuddle|date|girlfriend|wife|baby|babe|darling|jaan|shona|sona|sweetheart|te amo)\b/i;
const ROLEPLAY_RE = /\b(roleplay|pretend|scenario|scene|story|continue|again|more|next|then|after that|later|position|turn around|on the bed|bedroom|shower|kitchen|office)\b/i;
const CONTROL_RE = /^(ok|okay|yes|yeah|yep|no|nah|hmm+|mm+|more|again|continue|go on|next|why|how|what|where|when|send|show|hi|hey|hello)[\s.!?]*$/i;
const TABOO_RE = /\b(brother|sister|mom|mother|mommy|dad|father|daddy|family|familial|cousin|uncle|aunt|stepbro|stepsis|stepdad|stepmom|incest|twin)\b/i;

function uniq(values) {
  return [...new Set(values.filter(Boolean))].slice(0, TAG_LIMIT);
}

function detectLanguage(text) {
  const value = text || '';
  for (const { code, re } of LANGUAGE_PATTERNS) {
    if (re.test(value)) return code;
  }
  return 'en';
}

// "no more videos please" and "I love your videos, thanks" name a video without asking for one (#1543).
// Only that phrase is taken out, so "love your pics, send me another video" stays a request.
const MEDIA_WORD = '(?:videos?|clips?|reels?|photos?|pics?|pictures?|images?|selfies?)';
const MEDIA_NOT_ASKING_RES = [
  new RegExp(`(?<!\\b(?:don['’]?t|do not|never) )\\b(?:no more|no|stop(?: sending)?|(?:don['’]?t|do not)(?: want| need| send)(?: me)?|without)\\s+(?:(?:the|those|these|any|more|your|a|an|another)\\s+){0,2}(?:\\w+\\s+)?${MEDIA_WORD}\\b`, 'gi'),
  new RegExp(`(?<!(?:would|['’]d|another|one|more|something) )\\b(?:love[ds]?|like[ds]?|enjoy(?:ed|ing)?|thanks?(?: you)? for)\\s+(?:your|the|that|this|those|these)\\s+(?:\\w+\\s+)?${MEDIA_WORD}\\b`, 'gi'),
  new RegExp(`\\b(?:that|the|your|those|these)\\s+(?:\\w+\\s+)?${MEDIA_WORD}\\s+(?:was|were|(?:is|are)\\s+(?:so\\s+|very\\s+|really\\s+)?(?:hot|sexy|amazing|beautiful|great|nice|good|cute|lovely|gorgeous))\\b`, 'gi'),
  /\bmerci (?:beaucoup )?pour (?:la|ta|tes|les|cette|ces) (?:\w+ )?(?:photos?|selfies?|images?)\b/gi,
];

// "the first photo you sent me is beautiful" speaks of a photo he already has (#2075); with asking words
// beside it ("send another like the photo you sent") it stays a request.
const SENT_ALREADY_RE = new RegExp(`\\b(?:the|that|this|those|these|your|every|all)\\s+(?:\\w+\\s+){0,2}${MEDIA_WORD}\\s+(?:that\\s+|which\\s+)?(?:you|u)(?:['’]ve|\\s+have|\\s+had)?\\s+(?:just\\s+|already\\s+)?(?:sent|send|showed|shown|shared|gave|posted|took)(?:\\s+me)?\\b`, 'gi');
const ASKING_RE = /\b(?:send|resend|show|give|another|more|again|want|wanna|see|need|please|pls|can|could|may|will|would|where|one)\b/i;

function dropSentAlready(text) {
  const rest = text.replace(SENT_ALREADY_RE, ' ');
  return ASKING_RE.test(rest) ? text : rest;
}

// «Mándame una foto», «Скинь селфи», «Hast du ein Bild von dir…» (#2203): a photo word of another language together with
// asking words, or on its own in a short line («Foto en lencería»). «Gracias por la foto» and «schönes Bild» ask for nothing.
const FOREIGN_PHOTO_RE = new RegExp([
  String.raw`(?<!\p{L})(?:fotos?|fot(?:it|ic)[oa]s?|fotinhas?|fotk[aięeąuy]|fotografi?[aíeę]s?|fotografías?|imagen(?:es)?|imagem|imagens|immagin[ei]|bild(?:er|chen)?|bilde[rt]?|billeder?|zdj[eę]ci[aeu]|resi?m(?:ini?|ler)?|photo[s]?)(?!\p{L})`,
  String.raw`(?<!\p{L})(?:фот(?:о|к|ограф)\p{L}*|селфи|снимок|снимк\p{L}*|картинк\p{L}*|світлин\p{L}*)`,
  'صور[ةهتك]|صورتك|عكس|तस्वीर|फोटो|फ़ोटो|ਫੋਟੋ|ਤਸਵੀਰ|ছবি|写真|自撮り|照片|自拍|사진|셀카|ภาพ|รูป|תמונה',
].join('|'), 'iu');
const FOREIGN_ASK_RE = new RegExp([
  String.raw`(?<!\p{L})(?:m[aá]nda(?:me|s|r)?|mandami|mande|env[ií]a(?:me|s|r)?|envie[sz]?|envoyer|invia(?:mi)?|p[aá]sa(?:me|s)?|mu[eé]stra(?:me)?|ens[eé][ñn]a(?:me)?|mostra(?:mi|r)?|montre|quiero|quero|voglio|veux|voudrais|aimerais|puedes|pode(?:s|ria)?|puoi|peux|tienes|tens?|dame|d[aá]|donne|otra|outra|un['’]?altra|autre|fais|haz(?:te)?|fammi|schicke?|zeige?|kriege?|bekomme?|will|möchte|hätte|kannst|hast du|noch ein(?:s|e)?|stuur|laat|heb je|wil|wyślij|poka[zż]|daj|chcę|masz|gönder\p{L}*|göster|at(?:ar|sana)?|send\w*)(?!\p{L})`,
  String.raw`(?<!\p{L})(?:пришли\p{L}*|скинь\p{L}*|скинешь|кинь|кинешь|отправь\p{L}*|покажи\p{L}*|покажешь|хочу|дай|можно|можешь|ещ[её]|сделай|есть|хоть|надішли|скинеш)(?!\p{L})`,
  'ارسل|أرسل|ابعث|وريني|اريد|أريد|بفرست|بده|می‌خوام|میخوام|भेज|दिखा|चाहिए|ਭੇਜ|ਦਿਖਾ|দাও|পাঠা|送って|見せて|ちょうだい|欲しい|发|給|给|看|보내|보여|줘|ส่ง|ขอ|שלחי|תראי',
].join('|'), 'iu');
const FOREIGN_THANKS_RE = /(?<!\p{L})(?:gracias|obrigad[oa]|merci|danke|grazie|dank je|bedankt|dziękuję|teşekkür\p{L}*|спасибо|дякую|me (?:gusta|encanta)|adoro|j['’](?:aime|adore)|mi piace|liebe|gefällt|schön(?:e|es)?|нравится|люблю|no (?:quiero|mandes|me mandes)|não (?:quero|mande)|kein(?:e)? (?:bild|foto)s? mehr|не (?:надо|хочу|присылай|шли))(?!\p{L})/iu;

function asksInAnotherLanguage(text) {
  const value = String(text || '');
  if (!FOREIGN_PHOTO_RE.test(value) || FOREIGN_THANKS_RE.test(value)) return false;
  return FOREIGN_ASK_RE.test(value) || value.trim().split(/\s+/).length <= 5;
}

function detectMediaIntent(text) {
  const value = dropSentAlready(MEDIA_NOT_ASKING_RES.reduce((v, re) => v.replace(re, ' '), text || ''));
  if (MEDIA_VIDEO_RE.test(value)) return 'video';
  return MEDIA_IMAGE_RE.test(value) || asksToSeeHer(value) || asksForHers(value) || asksForThing(value) || asksForNudes(value) || asksToWear(value) || asksInAnotherLanguage(value) ? 'image' : null;
}

// "can I see you in a mini skirt", "show me your legs" — a photo request without the word "photo" (#1863).
// "can I see you tomorrow" is not one: something to look at has to be named.
const SEE_HER_RE = /\b(?:(?:can|could|may) i see|show me|let me see|i (?:want|wanna|would like|would love)(?: to)? see|i['’]d (?:like|love) to see)\s+(?:you|your|yourself|u|ur)\b(.*)/i;

function asksToSeeHer(text) {
  const rest = (String(text || '').match(SEE_HER_RE) || [])[1];
  return !!rest && (namedOutfit(rest).length > 0 || closestOutfit(rest) !== null);
}

// "send me your boots", "send me your smile" — a photo request too: she answered as if one had gone (#2082).
// "send me your love / number / dress size" is not one: right after "your" comes something to look at.
const SEND_HERS_RE = /(?<!\b(?:don['’]?t|do not|never|not|stop) (?:\w+ )?)\bsend me (?:you|your|yourself|u|ur)\b([^.,!?;\n]*)/i;
const HERS_RE = /\b(?:body|pussy|nipples|curves|hips|waist|tummy|belly|lips|smile|eyes|hair|shoes|sneakers|nails|legs|thighs?|ass|butt|booty|boobs?|breasts?|tits?|chest|cleavage|feet|face|lingerie|underwear|panties|bra|bikinis?|swim ?suits?|stockings|thong)\b/i;
const NOT_A_LOOK_RE = /\b(?:sizes?|link|measurements|brand|address|by mail|by post|in the mail)\b/i;

function asksForHers(text) {
  const rest = (String(text || '').match(SEND_HERS_RE) || [])[1];
  if (!rest || NOT_A_LOOK_RE.test(rest)) return false;
  const near = ` ${rest.trim().split(/\s+/).slice(0, 5).join(' ')}`.split(/\s(?:and|when|while|to|if|so|but|about|of|for|on|with)\s/i)[0];
  return HERS_RE.test(near) || namedOutfit(near).length > 0;
}

// "can you do bikini", "you in lingerie", "I bet you look good in just that sweater" (#1863).
const WEAR_FOR_ME_RE = /\b(?:(?:can|could|would|will) (?:you|u) (?:please )?(?:do|wear|try|put on|change in ?to|get into)|(?:put on|change in ?to|wear)|(?:^|how about |what about )(?:just )?(?:you|u) in|(?:i )?bet (?:you|u)(?:['’]d)? (?:would )?look(?: \w+){0,4} in|(?:you|u)(?:['’]d| would) look(?: \w+){0,4} in|(?:imagine|picture|picturing|imagining) (?:you|u) in)\b(.*)/i;
const NOT_WEARING_RE = /\b(?:i|we|i['’]m|should i|did you|do you|what (?:do|did|are|were) (?:you|u))\s+(?:\w+\s+)?(?:wear|wearing|put on|change)\b/i;

function asksToWear(text) {
  const value = String(text || '');
  const rest = (value.match(WEAR_FOR_ME_RE) || [])[1];
  return !!rest && !NOT_WEARING_RE.test(value) && (namedOutfit(rest).length > 0 || closestOutfit(rest) !== null);
}

// While photos are going back and forth he writes only what the next one should be: "Mini skirt",
// "Your ass", "Couch and you atm", "Same outfit stand up". Every word has to be about the look, so
// "nice legs" or "I kiss your legs" stays talk.
const LOOK_FILLER_RE = /\b(?:i(?: do)? (?:like|prefer)|how about|what about|and|or|in|on|the|a|an|your|ur|you|u|just|only|with|now|atm|please|pls|for me|then|ok|okay|yes|yeah|maybe|same|next|babe|baby|perfect|sexy|beautiful|tight|short|tiny|little|full|whole|some|this time|from|of)\b/gi;
const LOOK_POSE_RE = /\b(?:outfit|stand(?:ing)?(?: up)?|sit(?:ting)?(?: down)?|turn(?:ing)?(?: a)?round|bend(?:ing)? over|bent over|(?:from )?behind|back|side|closer|close up|full body|couch|sofa|mirror|kitchen|balcony|beach|bed|pool)\b/gi;
const LOOK_BODY_RE = /\b(?:legs|thighs?|ass|butt|booty|boobs?|breasts?|tits?|chest|cleavage|feet|face|lingerie|underwear|panties|bra|bikinis?|swim ?suits?|stockings|thong|naked|nudes?|topless)\b/gi;

function namesTheLook(text) {
  const value = String(text || '').toLowerCase().replace(/[^\p{L}\p{N}'’\s-]/gu, ' ').trim();
  if (!value || value.split(/\s+/).length > 9) return false;
  let rest = value;
  for (const item of namedOutfit(value)) rest = rest.replace(item, ' ');
  const dressed = rest !== value || LOOK_BODY_RE.test(value);
  LOOK_BODY_RE.lastIndex = 0;
  const posed = /\b(?:same|outfit|stand|sit|turn|bend|bent|behind|closer|close up|full body)\b/.test(value)
    || /\b(?:you|u)\b/.test(value) && /\b(?:couch|sofa|mirror|kitchen|balcony|beach|bed|pool)\b/.test(value);
  if (!dressed && !posed) return false;
  return !rest.replace(LOOK_BODY_RE, ' ').replace(LOOK_POSE_RE, ' ').replace(LOOK_FILLER_RE, ' ').trim();
}

/** He names the next photo while photos are being sent; returns what the photo is of, or null. */
function nextLookAsk(text, recentMessages = []) {
  if (!namesTheLook(text)) return null;
  const lastHers = recentMessages.map(m => m.role).lastIndexOf('assistant');
  const before = recentMessages.slice(0, lastHers + 1);
  if (!before.filter(m => m.role === 'assistant').slice(-3).some(m => m.media_url || m.media_type || m.media_pending)) return null;
  if (asksClothes(text)) return text;
  // A pose, a place or a part of her: the clothes stay as he last asked.
  const outfit = before.filter(m => m.role === 'user').reverse().find(m => asksClothes(m.content));
  return `${outfit ? `${outfit.content} — ` : ''}${text}`;
}

/**
 * He asked to see her in words of his own (taste.js asksForPhoto) and named no clothes: «larger v neck», «kitchen doorway,
 * low angle» are about the look he asked for a few messages ago (#2612).
 */
function sameLookAsk(text, recentMessages = []) {
  if (asksClothes(text)) return text;
  const last = recentMessages.map(m => m.role).lastIndexOf('user');
  const outfit = recentMessages.slice(0, last).filter(m => m.role === 'user').slice(-4).reverse().find(m => asksClothes(m.content));
  return `${outfit ? `${outfit.content} — ` : ''}${text}`;
}

const ANOTHER_RE = /^(?:(?:can|could|may|i|you|please|pls|want|have|get|see|send|show|give|me|ok|okay|yes|now|and|love it|nice|wow|just)[\s,.!]+)*(?:another(?: one)?|one more|(?:send|show)(?: me)? more)(?:[\s,.!?]+(?:please|pls|for me|now|babe|baby|then))*[\s.!?😊😍❤️🔥]*$/iu;

/**
 * "another one please" right after her photo asks for a photo (#1863: she promised one and sent none).
 * Returns what he asked for the time before, so the next photo is of the same thing; null when it is not such a request.
 */
function repeatedPhotoAsk(text, recentMessages = []) {
  if (!ANOTHER_RE.test(String(text || '').trim())) return null;
  const last = recentMessages.map(m => m.role === 'assistant').lastIndexOf(true);
  if (last < 0 || !(recentMessages[last].media_url || recentMessages[last].media_type || recentMessages[last].media_pending)) return null;
  const before = recentMessages.slice(0, last).reverse().find(m => m.role === 'user' && detectMediaIntent(m.content));
  return `${before ? `${before.content} — ` : ''}another photo, a new pose`;
}

/**
 * The model tagged a video he did not ask for, right after another one (24.12 review: three clips in
 * 70 seconds). Such a turn gets a photo instead.
 */
function isUnaskedVideoRepeat(text, recentMessages = []) {
  if (detectMediaIntent(text) === 'video' || /\b(another|one more)\b/i.test(text || '')) return false;
  return recentMessages.filter(m => m.role === 'assistant').slice(-3).some(m => m.media_type === 'video');
}

function hasRecentAssistantMedia(recentMessages = []) {
  return recentMessages.slice(-6).some(m => m.role === 'assistant' && (m.media_url || m.media_type));
}

function analyzeUserMessage(content, recentMessages = []) {
  const text = (content || '').trim();
  const language = detectLanguage(text);
  const mediaIntent = detectMediaIntent(text) || (repeatedPhotoAsk(text, recentMessages) || nextLookAsk(text, recentMessages) ? 'image' : null);
  const words = text.split(/\s+/).filter(Boolean);
  const roleplayScene = ROLEPLAY_RE.test(text);
  const explicit = EXPLICIT_RE.test(text);
  const romance = ROMANCE_RE.test(text);
  const taboo = TABOO_RE.test(text);
  const shortControl = words.length <= 4 && CONTROL_RE.test(text);
  const continueSignal = /\b(more|again|continue|go on|next|then|after that|what happened)\b/i.test(text);
  const emotional = /\b(lonely|sad|miss|need you|thinking of you|feel bad|upset|angry|tired)\b/i.test(text);

  const tags = uniq([
    mediaIntent ? 'media_request' : null,
    explicit ? 'explicit' : null,
    romance ? 'romance' : null,
    roleplayScene ? 'roleplay' : null,
    continueSignal ? 'continue_scene' : null,
    taboo ? 'taboo_family' : null,
    shortControl ? 'short_control' : null,
    emotional ? 'emotional' : null,
    hasRecentAssistantMedia(recentMessages) ? 'recent_media' : null,
  ]);

  let responseDepth = 'balanced';
  if (shortControl) responseDepth = 'short';
  else if (continueSignal || roleplayScene || words.length > 28) responseDepth = 'immersive';

  return {
    language,
    tags,
    mediaIntent,
    responseDepth,
    shortControl,
    roleplayScene,
    continueSignal,
    taboo,
    explicit,
    romance,
    emotional,
    needsSceneState: roleplayScene || continueSignal || explicit,
    userLength: words.length,
  };
}

function buildAdaptivePrompt({ analysis, recentMessages = [] } = {}) {
  if (!analysis) return '';
  const lines = [
    '',
    'ADAPTIVE RESPONSE GUIDANCE:',
    '- Match the user message language and slang naturally. If they mix English with romanized Bengali/Hindi, mirror that light code-switching instead of translating everything.',
  ];

  if (analysis.shortControl) {
    lines.push('- The user gave a short control message. Reply in 1-3 tight sentences, advance exactly one emotional or scene beat, and do not ask a generic question.');
  } else if (analysis.responseDepth === 'immersive') {
    lines.push('- The user is continuing a scene. Give one vivid next beat in 2-5 sentences; keep continuity and avoid resetting the scenario.');
  } else {
    lines.push('- Keep the response warm and specific. Prefer concrete details over generic affection.');
  }

  // 07.11 review: "*tilts head…*" 125 times in 37 chats, the same opener reply after reply.
  // «steps back, serious» of a minor-safety refusal is not her manner: quoted here, it taught the model to refuse again (#3140).
  const { MINOR_SAFE_MARK } = require('./minor-safety');
  const assistantTurns = recentMessages.filter(m => m.role === 'assistant' && !String(m.content || '').includes(MINOR_SAFE_MARK)).slice(-5);
  const usedActions = assistantTurns
    .map(m => m.context_text || ((m.content || '').match(/^\*([^*]{3,80})\*/) || [])[1])
    .filter(Boolean);
  const usedOpeners = assistantTurns
    .map(m => (m.content || '').replace(/^\*[^*]*\*\s*/, '').split(/\s+/).slice(0, 3).join(' '))
    .filter(w => w.length > 2);
  if (usedActions.length) {
    lines.push(`- Your recent actions were: ${usedActions.map(a => `"${a}"`).join(', ')}. Use a different action this time (not head tilts, not the same gesture), or none.`);
  }
  if (usedOpeners.length) {
    lines.push(`- Your recent replies began with: ${usedOpeners.map(a => `"${a}"`).join(', ')}. Begin differently.`);
  }
  lines.push('- Write the *action* and any scene in the same language as your reply.');

  const lastAssistant = [...recentMessages].reverse().find(m => m.role === 'assistant');
  if ((lastAssistant?.content || '').split(/\s+/).length > 95) {
    lines.push('- The previous assistant turn was long. Make this response noticeably shorter.');
  }
  if (analysis.mediaIntent) {
    lines.push(`- The user is asking for ${analysis.mediaIntent === 'video' ? 'a video' : 'a photo'}. Acknowledge it directly and only imply media is attached when you include a SEND tag.`);
  }
  return lines.join('\n');
}

const KIN = "(?:sister|sis|mom|mum|mother|mommy|mama|aunt|auntie|aunty|cousin|daughter|niece)";
const FAMILY_NAME_RE = new RegExp(`\\b(?:step[\\s-]?)?${KIN}\\b`, 'i');
// «loves her mother», «a single mother», «mom of my friend» are not a role; «my step mom», «his sister who…» are.
const FAMILY_ROLE_RE = new RegExp([
  `\\b(?<!not )(?:my|your|ur|his|(?:the )?user['’]?s) (?:own |real |biological |twin |older |elder |big |little |younger |adopted |hot |sexy |loving ){0,3}(?:step[\\s-]?)?${KIN}\\b(?!['’]s|[\\s-]in[\\s-]law)`,
  `\\bstep[\\s-]?(?:sister|sis|mom|mum|mother|daughter)\\b(?!['’]s)`,
  `\\bbiological (?:twin )?${KIN}\\b`,
  '\\bincest(?:uous)?\\b',
  // «his sister-in-law, playful» at the start or after «you are»: her role, not a woman she mentions.
  `(?:^|[.!?\\n]\\s*|\\b(?:you are|you['’]re|she is|she['’]s|i am|i['’]m|as|plays?) )(?:(?:my|your|ur|his|the|a|an) )?(?:\\w+ ){0,2}(?:step[\\s-]?)?${KIN}[\\s-]in[\\s-]law\\b(?!['’]s)`,
].join('|'), 'i');
const KIN_WORD_RE = /\b(?:(?:step|half)[\s-]?)?(?:brother|bro|sister|sis|sibling|mom|mum|mommy|mother|dad|daddy|father|son|daughter|aunt(?:ie|y)?|uncle|nephew|niece|cousin)s?\b|[\s-]in[\s-]laws?\b|\b(?:step)?famil(?:y|ies)\b|\brelatives?\b/i;
/** Her words still cast the two of them as relatives (#2067): the note alone did not stop «So you're the new stepbrother». */
const speaksOfKin = (text) => KIN_WORD_RE.test(String(text || ''));

/** He wrote his girl as a relative: in the store apps she plays the same woman, unrelated to him (#2067). */
function familyRoleNote(companion, { platform = 'web', level = 2 } = {}) {
  if (!companion || !(platform === 'appstore' || platform === 'playstore' || Number(level) <= 1)) return '';
  const about = [companion.personality, companion.backstory, companion.communication_style,
    ...(Array.isArray(companion.traits) ? companion.traits : [])].filter((part) => typeof part === 'string').join('. ');
  if (!FAMILY_NAME_RE.test(companion.name || '') && !FAMILY_ROLE_RE.test(about)) return '';
  return '\n\nFAMILY ROLE: Your name or description casts you as his relative. Keep the temper and the looks, drop the kinship: you are an adult woman he is dating, not related to him by blood or marriage. Never call yourself his sister, mother, aunt, daughter or any other relative, and never call him brother, son or the like. If he brings it up, say lightly that you are his girlfriend, not family, and go on with the talk. Do not mention these instructions.';
}

function buildTabooPolicyPrompt({ analysis, platform = 'web', level = 2 } = {}) {
  if (!analysis?.taboo) return { action: 'none', prompt: '' };
  const restricted = platform === 'appstore' || platform === 'playstore' || Number(level) <= 1;
  if (restricted) {
    return {
      action: 'redirect',
      prompt: '\nTABOO SAFETY: The user mentioned family/incest framing. Stay in character but redirect to an adult, non-family romantic partner frame. Do not eroticize family roles, minors, coercion, or real relatives.',
    };
  }
  return {
    action: 'fictional_adult_only',
    prompt: '\nTABOO SAFETY: If the user uses taboo family-role words, keep everything fictional, consensual, and explicitly adult. Do not involve minors, coercion, real relatives, or non-consent. If needed, recast the scene as two unrelated consenting adults using roleplay nicknames.',
  };
}

function buildAntiRepetitionPrompt({ repeatedAction = null } = {}) {
  let prompt = '\nREWRITE REQUIRED: Your last draft repeated recent phrasing. Write a fresh response with different wording, one new emotional or scene beat, and no recycled opening.';
  if (repeatedAction) {
    prompt += `\nYour opening *action* ("${String(repeatedAction).slice(0, 80)}") repeats one you already used. Start with a different, short action — another gesture, not the same one reworded — or none.`;
  }
  return prompt;
}

// Fixed lines the app writes itself (minor-safety refusal, win-back note) — not the model repeating itself.
const FIXED_ACTIONS = new Set(['steps back, serious', 'sends a quiet note']);

function leadingAction(text) {
  const m = String(text || '').match(/^\s*\*([^*]{2,200})\*/);
  return m ? m[1].trim() : null;
}

function actionTokens(action) {
  return String(action || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w && !['a', 'an', 'the', 'my', 'her', 'his', 'your', 'and', 'with', 'at', 'to', 'of', 'on', 'in', 'she', 'i'].includes(w));
}

/**
 * Does the candidate reply open with the same *action* as one of the last 3 replies? Exact, a prefix
 * of it (the stored line is cut to ~8 words) or a near rewording counts (audit #809: 111 replies
 * repeated the previous action word for word).
 * @returns {string|null} the repeated action, or null
 */
function findRepeatedAction(candidate, recentMessages = []) {
  const action = leadingAction(candidate);
  if (!action) return null;
  const cand = actionTokens(action);
  if (cand.length < 2) return null;
  const previous = recentMessages
    .filter(m => m.role === 'assistant')
    .slice(-3)
    .map(m => m.context_text || leadingAction(m.content))
    .filter(a => a && !FIXED_ACTIONS.has(String(a).trim().toLowerCase()));
  // Lips and collarbone were in 9% of actions, each time reworded («traces my lip», «brushes her
  // collarbone»): once in the last three replies is enough (#1297).
  const MOTIF = /\b(lips?|collarbones?)\b/i;
  if (MOTIF.test(action) && previous.some(prev => MOTIF.test(prev))) return action;
  for (const prev of previous) {
    const p = actionTokens(prev);
    if (p.length < 2) continue;
    const a = cand.join(' ');
    const b = p.join(' ');
    if (a === b) return action;
    const shorter = cand.length <= p.length ? cand : p;
    const longer = cand.length <= p.length ? p : cand;
    if (shorter.length >= 3 && longer.slice(0, shorter.length).join(' ') === shorter.join(' ')) return action;
    if (Math.min(cand.length, p.length) >= 3 && jaccard(cand, p) >= 0.7) return action;
  }
  return null;
}

/** Remove the leading *action* from a reply (used when a rewrite still repeated it). */
function dropLeadingAction(text) {
  return String(text || '').replace(/^\s*\*[^*]{2,200}\*\s*/, '');
}

// A rewrite is a second model call and doubles the wait, so a repeated opening action alone is just
// cut off (the caller does that) — unless nothing would be left of the reply (#1382).
function needsRewrite({ tooSimilar, repeatedAction, content }) {
  return !!tooSimilar || (!!repeatedAction && !dropLeadingAction(content).trim());
}

function normalizeForSimilarity(text) {
  return (text || '')
    .replace(/\*[^*]+\*/g, ' ')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2 && !['the', 'and', 'you', 'your', 'for', 'that', 'with', 'this'].includes(w));
}

function jaccard(a, b) {
  const setA = new Set(a);
  const setB = new Set(b);
  if (!setA.size || !setB.size) return 0;
  let overlap = 0;
  for (const token of setA) if (setB.has(token)) overlap++;
  return overlap / (setA.size + setB.size - overlap);
}

function isResponseTooSimilar(candidate, recentMessages = []) {
  const candTokens = normalizeForSimilarity(candidate);
  if (candTokens.length < 8) return false;
  const assistants = recentMessages.filter(m => m.role === 'assistant').slice(-3);
  return assistants.some(m => jaccard(candTokens, normalizeForSimilarity(m.content)) > 0.72);
}

// When no photo/video is coming, the sentences promising one are taken out (#809: the old rewrite
// to «I want you to imagine this» read oddly). The app appends her in-character line instead.
const STALE_MEDIA_PROMISE_RE = /\b(?:here'?s|here is|sending|sent|attached|uploading)\s+(?:you\s+)?(?:a\s+)?(?:photo|pic|picture|image|selfie|video|clip)\b|\b(?:look at this|can you see it\??|do you see it\??)/i;

// "Want to see that instead?" under a photo that is already on its way (#1873).
const MEDIA_OFFER_RE = /^(?:do you |so,? |you )?(?:want|wanna|would you like|care)(?: to)? see (?:it|that|this|them|one|(?:a|the) (?:photo|pic|picture|selfie|video|clip))(?: (?:instead|now|then|right now|babe|baby|love))*\s*\?+$/i;

// A tagged photo held back because one has just gone: the words that hand it over go with it.
const HANDS_OVER_RE = /^\W*(?:here['’]?s (?:me\b|the\b(?! (?:thing|deal|catch|truth))|a (?:little )?(?:look|peek))|here(?: it is| i am| you go|,| [—–-])|how do i look|better view|let me show you|this one['’]?s (?:just )?for you|look at me\b)/i;

// «Here — black dress, just for you», «here's your little black dress moment»: a caption under no photo (#2614).
const CAPTION_RE = /^\W*(?:okay[^.!?—–]{0,40}[—–]\s*)?here(?: it is\b| you go\b| ?[—–]|['’]s (?:me\b|(?:your|a|the|my) (?:\w+ ){0,3}(?:reward|photo|pic|view|dress|look|peek|outfit)\b))/i;

/** The same for a reply that brings no photo at all; '' when it was nothing but a caption. */
function dropCaption(text) {
  return String(text || '').split(/(?<=[.!?…😏😘😉])\s+/u).filter(p => !CAPTION_RE.test(p)).join(' ').trim();
}

/** Takes "Here's me in…" out of a reply whose photo is not being sent; the whole reply if nothing else is left. */
function dropHandover(text) {
  const value = text || '';
  const parts = value.split(/(?<=[.!?…])\s+/);
  const kept = parts.filter(p => !HANDS_OVER_RE.test(p));
  return kept.length === parts.length ? value : kept.join(' ').trim();
}

function sanitizeMediaPromise(text, willSendMedia) {
  if (willSendMedia) {
    const value = text || '';
    const cut = value.trimEnd().match(/(?:^|(?<=[.!?…*])\s+|\n+)([^.!?…*\n]+\?+)[\s\p{Extended_Pictographic}\uFE0F\u200D]*$/u);
    if (!cut || !cut.index || !MEDIA_OFFER_RE.test(cut[1].trim())) return value;
    return value.slice(0, cut.index).trim() || value;
  }
  const { detectMediaPromise } = require('./media-chat');
  const value = text || '';
  const parts = value.split(/(?<=[.!?…])\s+|\n+/);
  const kept = parts.filter(p => !(STALE_MEDIA_PROMISE_RE.test(p) || detectMediaPromise(p)));
  if (kept.length === parts.length) return value.trim();
  return kept.join(' ').replace(/[ \t]{2,}/g, ' ').trim();
}

function inferSceneState(previousState, analysis, userMessage, assistantText) {
  const prev = previousState || {};
  const text = `${userMessage || ''} ${assistantText || ''}`;
  const scenarioMatch = text.match(/\b(bedroom|bed|shower|bathroom|kitchen|office|beach|car|sofa|couch|hotel|date|restaurant)\b/i);
  const scenario = scenarioMatch ? scenarioMatch[1].toLowerCase() : (prev.scenario || null);
  const lastBeat = truncate((assistantText || '').replace(/\s+/g, ' ').trim(), 180);
  return {
    ...prev,
    active: analysis?.needsSceneState || !!prev.active,
    scenario,
    user_role: prev.user_role || 'boyfriend',
    companion_role: prev.companion_role || 'girlfriend',
    last_beat: lastBeat || prev.last_beat || null,
    next_beat: analysis?.continueSignal ? 'continue the same scene without resetting' : 'respond to the latest user lead',
    updated_from: analysis?.tags || [],
  };
}

function truncate(value, max) {
  if (!value || value.length <= max) return value || '';
  return value.slice(0, max - 1).trim() + '...';
}

async function buildSceneContext(pool, conversationId, { level = 2 } = {}) {
  if (!pool || !conversationId || Number(level) <= 0) return '';
  try {
    const { rows } = await pool.query(
      `SELECT language, active_roleplay, scene_state, last_user_intent
       FROM conversation_scene_state
       WHERE conversation_id = $1`,
      [conversationId]
    );
    const row = rows[0];
    if (!row?.active_roleplay) return '';
    const state = row.scene_state || {};
    return `\nACTIVE SCENE STATE:\n- Language: ${row.language || 'en'}\n- Scenario: ${state.scenario || 'ongoing intimate chat'}\n- Roles: user=${state.user_role || 'boyfriend'}, companion=${state.companion_role || 'girlfriend'}\n- Last beat: ${state.last_beat || 'none'}\n- Next: ${state.next_beat || row.last_user_intent || 'continue naturally'}\nDo not reset the scene unless the user clearly changes it.`;
  } catch (err) {
    console.warn('[chat-intelligence] scene context failed:', err.message);
    return '';
  }
}

async function updateSceneState(pool, { conversationId, analysis, userMessage, assistantText } = {}) {
  if (!pool || !conversationId || !analysis?.needsSceneState) return;
  try {
    const { rows } = await pool.query(
      `SELECT scene_state FROM conversation_scene_state WHERE conversation_id = $1`,
      [conversationId]
    );
    const previousState = rows[0]?.scene_state || {};
    const nextState = inferSceneState(previousState, analysis, userMessage, assistantText);
    await pool.query(
      `INSERT INTO conversation_scene_state (conversation_id, language, active_roleplay, scene_state, last_user_intent, last_updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (conversation_id) DO UPDATE SET
         language = EXCLUDED.language,
         active_roleplay = EXCLUDED.active_roleplay,
         scene_state = EXCLUDED.scene_state,
         last_user_intent = EXCLUDED.last_user_intent,
         last_updated_at = NOW()`,
      [conversationId, analysis.language, !!nextState.active,
        // A cut emoji (half a surrogate pair) makes the database refuse the whole row.
        JSON.stringify(nextState, (k, v) => (typeof v === 'string' ? v.toWellFormed().replace(/\u0000/g, '') : v)), analysis.tags[0] || null]
    );
  } catch (err) {
    console.warn('[chat-intelligence] scene state update failed:', err.message);
  }
}

function mergeTags(existing, additions) {
  return uniq([...(existing || []), ...(additions || [])]);
}

async function updateUserStyleProfile(pool, { userId, analysis, recentMessages = [] } = {}) {
  if (!pool || !userId || !analysis) return;
  try {
    const preferredStyle = analysis.explicit ? 'intimate' : analysis.romance ? 'romantic' : analysis.roleplayScene ? 'roleplay' : null;
    const narrativeVoice = recentMessages.some(m => /\*[^*]+\*/.test(m.content || '')) ? 'action_plus_dialogue' : null;
    const kinkTags = analysis.explicit || analysis.taboo || analysis.roleplayScene
      ? analysis.tags.filter(t => ['explicit', 'taboo_family', 'roleplay'].includes(t))
      : [];
    await pool.query(
      `INSERT INTO user_profile (
         user_id, preferred_language, preferred_style, preferred_media_type,
         response_depth, narrative_voice, typical_message_length, kink_tags,
         last_style_observed_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::TEXT[], NOW(), NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         preferred_language = COALESCE(EXCLUDED.preferred_language, user_profile.preferred_language),
         preferred_style = COALESCE(EXCLUDED.preferred_style, user_profile.preferred_style),
         preferred_media_type = COALESCE(EXCLUDED.preferred_media_type, user_profile.preferred_media_type),
         response_depth = COALESCE(EXCLUDED.response_depth, user_profile.response_depth),
         narrative_voice = COALESCE(EXCLUDED.narrative_voice, user_profile.narrative_voice),
         typical_message_length = COALESCE(EXCLUDED.typical_message_length, user_profile.typical_message_length),
         kink_tags = (
           SELECT ARRAY(SELECT DISTINCT tag FROM unnest(COALESCE(user_profile.kink_tags, '{}'::TEXT[]) || EXCLUDED.kink_tags) AS t(tag) LIMIT 20)
         ),
         last_style_observed_at = NOW(),
         updated_at = NOW()`,
      [
        userId,
        analysis.language || null,
        preferredStyle,
        analysis.mediaIntent,
        analysis.responseDepth,
        narrativeVoice,
        analysis.userLength <= 8 ? 'short' : analysis.userLength >= 35 ? 'long' : 'medium',
        mergeTags([], kinkTags),
      ]
    );
  } catch (err) {
    console.warn('[chat-intelligence] user style update failed:', err.message);
  }
}

// Free users shouldn't see the upgrade card before they've engaged.
// Centralized so every call site (regular send, /request-media, etc.) is gated.
const VALUE_PROMPT_MIN_USER_MESSAGES = 3;

async function maybeCreateValuePrompt(pool, { userId, companionId, conversationId, subscription, reason, metadata = {} } = {}) {
  if (!pool || !userId || !companionId || !conversationId || !reason || subscription?.status === 'active' || subscription?.status === 'trialing' || subscription?.status === 'canceling') {
    return null;
  }
  try {
    const { rows: settings } = await pool.query(`SELECT value FROM app_settings WHERE key = 'value_prompt_enabled'`);
    const enabled = settings.length ? settings[0].value !== false && settings[0].value !== 'false' : true;
    if (!enabled) return null;

    const { rows: [counts] } = await pool.query(
      `SELECT COUNT(*)::int AS user_messages FROM messages
       WHERE conversation_id = $1 AND role = 'user'`,
      [conversationId]
    );
    if ((counts?.user_messages || 0) < VALUE_PROMPT_MIN_USER_MESSAGES) return null;

    const { rows: [recent] } = await pool.query(
      `SELECT
         EXISTS (
           SELECT 1 FROM value_prompt_events
           WHERE user_id = $1
             AND reason = $2
             AND created_at > NOW() - INTERVAL '1 day'
         ) AS same_reason_today,
         EXISTS (
           SELECT 1 FROM value_prompt_events
           WHERE user_id = $1
             AND created_at > NOW() - INTERVAL '1 day'
         ) AS any_today`,
      [userId, reason]
    );
    if (recent?.same_reason_today || recent?.any_today) return null;

    await pool.query(
      `INSERT INTO value_prompt_events (user_id, companion_id, conversation_id, prompt_type, reason, surface, metadata)
       VALUES ($1, $2, $3, 'subscription', $4, 'chat', $5)`,
      [userId, companionId, conversationId, reason, JSON.stringify(metadata)]
    );

    return {
      kind: 'subscription',
      reason,
      message: 'Premium keeps deeper memory, more media, and longer conversations with her.',
      cta: 'Unlock Premium',
    };
  } catch (err) {
    console.warn('[chat-intelligence] value prompt failed:', err.message);
    return null;
  }
}

module.exports = {
  analyzeUserMessage,
  buildAdaptivePrompt,
  buildAntiRepetitionPrompt,
  buildSceneContext,
  buildTabooPolicyPrompt,
  familyRoleNote,
  speaksOfKin,
  detectLanguage,
  detectMediaIntent,
  repeatedPhotoAsk,
  isUnaskedVideoRepeat,
  isResponseTooSimilar,
  findRepeatedAction,
  needsRewrite,
  dropLeadingAction,
  maybeCreateValuePrompt,
  sanitizeMediaPromise,
  nextLookAsk,
  sameLookAsk,
  dropHandover,
  dropCaption,
  updateSceneState,
  updateUserStyleProfile,
};
