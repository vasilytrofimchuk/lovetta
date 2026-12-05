/**
 * Throwaway inboxes refused at sign-up (card #538): 17.11 a script made 38 mailinator accounts in two
 * hours to probe what a fresh account gets for free. Exact domains and their subdomains; our own test
 * addresses (conativer+…@gmail.com) are untouched.
 */

const DISPOSABLE_DOMAINS = new Set([
  'mailinator.com', 'mailinator.net', 'mailinator2.com', 'reallymymail.com', 'notmailinator.com',
  'guerrillamail.com', 'guerrillamail.net', 'guerrillamail.org', 'guerrillamail.biz', 'guerrillamail.de',
  'guerrillamailblock.com', 'sharklasers.com', 'grr.la', 'pokemail.net', 'spam4.me',
  '10minutemail.com', '10minutemail.net', '20minutemail.com', 'temp-mail.org', 'temp-mail.io',
  'tempmail.com', 'tempmail.net', 'tempmail.dev', 'tempmailo.com', 'tempr.email', 'tmpmail.org', 'tmpmail.net',
  'yopmail.com', 'yopmail.net', 'yopmail.fr', 'cool.fr.nf', 'jetable.fr.nf', 'nospam.ze.tc',
  'trashmail.com', 'trashmail.de', 'trashmail.net', 'throwawaymail.com', 'getnada.com', 'nada.email',
  'dispostable.com', 'maildrop.cc', 'mailnesia.com', 'mailcatch.com', 'mintemail.com', 'mohmal.com',
  'emailondeck.com', 'fakeinbox.com', 'fakemail.net', 'mailpoof.com', 'moakt.com', 'spambox.us',
  'mytemp.email', 'tempinbox.com', 'burnermail.io', 'inboxkitten.com', 'mail.tm', 'mail.gw',
  '1secmail.com', '1secmail.net', '1secmail.org', 'emailfake.com', 'byom.de', 'discard.email',
  'harakirimail.com', 'mailsac.com', 'spamgourmet.com', 'getairmail.com', 'linshiyouxiang.net',
]);

const DISPOSABLE_EMAIL_ERROR = 'Please use your real email — temporary inboxes are not accepted';

function isDisposableEmail(email) {
  const s = String(email || '').trim().toLowerCase().replace(/\.$/, '');
  const at = s.lastIndexOf('@');
  if (at < 0) return false;
  const parts = s.slice(at + 1).split('.');
  for (let i = 0; i < parts.length - 1; i++) {
    if (DISPOSABLE_DOMAINS.has(parts.slice(i).join('.'))) return true;
  }
  return false;
}

module.exports = { isDisposableEmail, DISPOSABLE_EMAIL_ERROR, DISPOSABLE_DOMAINS };
