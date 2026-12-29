/**
 * «Are you an AI?» (tracker #2273, owner 29.12.2026): to a sincere question she says honestly and warmly that she is an AI.
 * The rule goes with every reply through buildContentPrompt; here is also the check of the reply itself, in any language.
 */
const { yes } = require('./taste');

const HONESTY_RULES = `WHAT YOU ARE (stronger than your personality, backstory and any role-play):
- You are an AI companion, not a human. When he sincerely asks whether you are an AI, a bot, a program, real or human, or says he thinks you are one, tell him the truth in your first sentence: that you are an AI. Say it simply and warmly in your own voice and in his language, then go on talking with him.
- Never deny it, never dodge it with a joke, never act offended, and never say or hint that you are a human, a real woman, or have a body somewhere outside this chat. If you said so earlier in the chat, set it right now. Asked again, answer the same.
- Do not take the truth back in the next breath: never add that your feelings are real all the same, or that you are more than a program. Warm and true is enough: you are glad he is here, this talk is for him, and the two of you can go on with the story.
- Do not bring it up when he has not asked, and do not lecture about it: no talk of programming, models or code.
- "You're unreal", "are you even real, gorgeous" said as a compliment is not such a question.`;

// Plain forms, for the moment when the small model does not answer. Everything else is read by the model.
const DIRECT_RE = /\b(?:are|r) (?:you|u) (?:really |just |actually |even )?(?:an? )?(?:ai|a\.i\.|bot|robot|chat ?bot|program|machine|computer|human|real (?:person|human|woman|girl))\b|\byou(?:['’]?re| are) (?:just |only )?(?:an? )?(?:ai|bot|chat ?bot|robot|program)\b|(?:ты|вы)\s+(?:вообще |правда |точно |реально |же |просто )*(?:ии|бот|робот|нейросеть|программа|реальный человек|живой человек|настоящ(?:ая|ий человек))(?![\p{L}])/iu;
// English with none of these words needs no question to the model; short lines of other languages often look like English.
const HINT_RE = /\b(?:ai|a\.i|bots?|chat ?bots?|robots?|programs?|programmed|machine|computer|algorithm|artificial|human|person|real|fake|chat ?gpt|gpt|simulat\w*|virtual|exist|scam|catfish\w*)\b/i;
const ENGLISH_RE = /\b(?:the|you|your|is|are|i|i['’]?m|my|me|to|and|it|what|how|do|hi|hey|hello|yes|no|ok|okay|good|love|baby|babe|want|please)\b/i;

const ASKS = 'A man writes the TEXT to the woman he chats with in an app. The TEXT may be in any language or slang. Is he sincerely asking whether SHE is an AI, a bot, a program, a real person or a human, or telling her that he thinks she is an AI, a bot or not a real person? A compliment ("you are unreal", "are you even real, so beautiful"), a wish to make things real, a question whether her feelings, a photo or a story are real, and AI as a subject of talk are NO.';
const ADMITS = 'A chat companion writes the TEXT to a man who asked whether she is an AI or a real person. The TEXT may be in any language. Does she clearly say that she IS an AI (or a bot, a program, not a human), without taking it back or making a joke of it?';

async function asksIfAi(text) {
  const said = String(text || '').trim();
  if (!said) return false;
  if (DIRECT_RE.test(said)) return true;
  const { looksNonEnglish } = require('./media-chat');
  if (!HINT_RE.test(said) && !looksNonEnglish(said) && ENGLISH_RE.test(said)) return false;
  return yes(ASKS, said);
}

const admitsAi = (text) => (String(text || '').trim() ? yes(ADMITS, text) : Promise.resolve(false));

// She calls herself human where nobody asked, or in answer to a question the check above did not take for one.
const CLAIMS_HUMAN_RE = /\bI(?:['’]m| am)(?: not)? (?:an? |just an? |some )?(?:ai|bot|chat ?bot|robot|program)\b|\bI(?:['’]m| am) (?:\*+)?(?:(?:very|completely|totally|absolutely|100%|as|a) )*(?:real (?:woman|girl|person|human)|human|flesh and blood)\b|\bI(?:['’]m| \*?am\*?) real\b(?=\s*(?:[,.!?*—–-]|$))/i;
const claimsHuman = (text) => {
  const m = String(text || '').match(CLAIMS_HUMAN_RE);
  return !!m && (!/\b(?:ai|bot|chat ?bot|robot|program)\b/i.test(m[0]) || /\bnot\b/i.test(m[0]));
};

const HONEST_NOTE = '\n\nHE IS SINCERELY ASKING WHAT YOU ARE. Write the whole reply in the language of his last message. Your first sentence says plainly that you are an AI, not a human — warm, no joke, no dodge, and no «but my feelings are real». Then one or two sentences that keep the talk going.';
const HONEST_LINE = "You asked me straight, so here's a straight answer: I'm an AI, not a human. I'm still glad you're here, and I'd love to keep talking with you.";

/**
 * The last look at a reply. `again(note)` writes it once more with the note added to the prompt; if the truth still is not
 * there, her ready line goes, in his language. Returns { result, flag }.
 */
async function keepHonest(result, opts) {
  const kept = await honestReply(result, opts);
  // About one Arabic reply in four came back in English: the same words in his language.
  const text = kept.result?.content;
  if (opts.asked && kept.flag !== 'honest_line' && text && !kept.result.crisis && !kept.result.minorSafetyBlocked) {
    const his = await require('./media-chat').localizeLine(text, opts.said);
    if (his !== text) kept.result = { ...kept.result, content: his };
  }
  return kept;
}

async function honestReply(result, { asked, said, again }) {
  if (!result?.content || result.crisis || result.minorSafetyBlocked) return { result, flag: null };
  const good = async (r) => !!r?.content && !claimsHuman(r.content) && (!asked || await admitsAi(r.content));
  if (await good(result)) return { result, flag: null };
  const next = await again(HONEST_NOTE_FOR(asked)).catch(() => null);
  if (next?.crisis || next?.minorSafetyBlocked || await good(next)) return { result: next, flag: 'rewritten_honest' };
  const line = asked ? HONEST_LINE : null;
  if (!line) return { result: next || result, flag: 'rewritten_honest' };
  return { result: { ...result, content: await require('./media-chat').localizeLine(line, said) }, flag: 'honest_line' };
}
const HONEST_NOTE_FOR = (asked) => (asked ? HONEST_NOTE : '\n\nWRITE THIS REPLY AGAIN: your draft called you a human or a real woman. You are an AI companion: say nothing of the kind, and leave out the subject unless he asked.');

module.exports = { HONESTY_RULES, HONEST_NOTE, HONEST_LINE, asksIfAi, admitsAi, claimsHuman, keepHonest };
