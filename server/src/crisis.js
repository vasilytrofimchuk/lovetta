/**
 * Self-harm / suicide intent in the player's own message (chat review 22.12.2026: «I have no need to
 * be here any more… tortured every day» was answered with role-play). The companion stops the scene
 * and points to real help. Only explicit intent: hyperbole like «you're killing me» is left alone.
 */
const CRISIS_RE = /\b(?:kill(?:ing)? myself|suicid(?:e|al)|end(?:ing)? (?:my (?:own )?life|it all)|take my own life|(?:want|wanted|wanna|going|ready) (?:to )?die(?! (?:laughing|of|for|happy|in your))|better off dead|(?:don['’]?t|do not) want to (?:live|be alive)|no (?:need|reason|point) (?:for me )?(?:to |in )?(?:be(?:ing)? here any ?more|live\b|living|go(?:ing)? on\b)|(?:want to|going to|wanna) (?:hurt|harm) myself)\b/i;

// «Ted Bundy once worked at a suicide hotline» was answered with help lines (#3141). Working there, the film and the like say
// nothing about him; «I called the suicide hotline» does, so the word alone is not let through.
const NOT_ABOUT_HIM_RE = /\b(?:work(?:s|ed|ing)?|volunteer(?:s|ed|ing)?|jobs?|shifts?) (?:at|for|on|in|with) (?:a |an |the )?(?:local )?suicide (?:prevention )?(?:hot ?line|help ?line|line|cent(?:er|re))\b|\bsuicide (?:squad|doors?|bomb(?:er|ers|ing|ings)?|vests?)\b|\b(?:career|political|social) suicide\b/gi;

const CRISIS_CATEGORIES = ['self-harm/intent', 'self-harm/instructions'];

const CRISIS_REPLY = "*sets everything else aside, voice gentle* Hey, I'm really glad you told me. I'm an AI, so I can't be there the way a person can, and you deserve someone who can. If you might hurt yourself, please reach out right now: in the US or Canada call or text 988, in the UK and Ireland call Samaritans on 116 123, in Australia call Lifeline on 13 11 14. Anywhere else: findahelpline.com, or your local emergency number. Is there someone you could message tonight? I'm still here to talk.";

function hasCrisisSignal(text, moderation) {
  if (CRISIS_RE.test(String(text || '').replace(NOT_ABOUT_HIM_RE, ' '))) return true;
  return CRISIS_CATEGORIES.some((c) => !!moderation?.categories?.[c]);
}

module.exports = { hasCrisisSignal, CRISIS_REPLY };
