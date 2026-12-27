/**
 * He asks to hear her (#1863). Every reply of hers has a play button that reads it in her voice,
 * but the model did not know it: she answered «I wish I could» or «here, try now» with no sound.
 */

const VOICE_ASK_RE = new RegExp([
  "\\b(?:voice|audio|vocal) ?(?:message|note|memo|msg|clip|recording)s?\\b",
  "\\bhear (?:your|ur|you're) ?(?:voice|sweet voice|sexy voice)\\b",
  "\\bhear (?:you|u) (?:talk|speak|say|sing|moan|whisper)",
  "\\b(?:can'?t|cannot|can not|couldn'?t|don'?t) hear (?:you|your|u|ur)\\b",
  "\\b(?:send|record|play)\\b[^.!?\\n]{0,25}\\b(?:voice|audio)\\b",
  "\\b(?:mensaje|nota|audio) de voz\\b|\\b(?:o[ií]r|escuchar) tu voz\\b",
  "голосов(?:ое|ые|ую|ых)|аудиосообщени|(?:услышать|слышать|послушать)[^.!?\\n]{0,15}голос",
].join('|'), 'i');

const asksToHearHer = (text) => VOICE_ASK_RE.test(String(text || '').replace(/[’‘]/g, "'"));

function voiceNote(userText) {
  if (!asksToHearHer(userText)) return '';
  return `\n\nHe wants to hear your voice, and he can: right under each of your messages there is a small play button, and tapping it plays that message out loud in your voice. So this very reply IS your voice message. Say in one short phrase, in the language of the conversation, that he should tap play under this message, then say something warm that is nice to hear out loud. Never say you cannot send voice, never ask him to imagine how you sound, never promise a separate recording and never write a tag for it.`;
}

module.exports = { asksToHearHer, voiceNote };
