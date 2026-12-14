/**
 * Address checks before we mail it (tracker #972): invented addresses bounce and hurt the shared sender.
 * - typo domains (gmial.com) -> refuse with a "did you mean" hint;
 * - names the big providers cannot have (Gmail needs 6+ chars, no double dots...);
 * - per-address cap on verification mails.
 */

const TYPO_DOMAINS = {
  'gmial.com': 'gmail.com', 'gmai.com': 'gmail.com', 'gmal.com': 'gmail.com', 'gamil.com': 'gmail.com',
  'gnail.com': 'gmail.com', 'gmail.co': 'gmail.com', 'gmail.con': 'gmail.com', 'gmail.cm': 'gmail.com',
  'gmail.om': 'gmail.com', 'gmaill.com': 'gmail.com', 'gmeil.com': 'gmail.com', 'gimail.com': 'gmail.com',
  'gmail.comm': 'gmail.com', 'gmail.vom': 'gmail.com', 'fmail.com': 'gmail.com', 'gmaul.com': 'gmail.com',
  'gmil.com': 'gmail.com', 'gemail.com': 'gmail.com', 'ggmail.com': 'gmail.com',
  'yaho.com': 'yahoo.com', 'yahooo.com': 'yahoo.com', 'yahoo.co': 'yahoo.com', 'yahoo.con': 'yahoo.com',
  'yhoo.com': 'yahoo.com', 'yahou.com': 'yahoo.com',
  'hotmial.com': 'hotmail.com', 'hotmal.com': 'hotmail.com', 'hotmail.co': 'hotmail.com', 'hotmail.con': 'hotmail.com',
  'outlok.com': 'outlook.com', 'outlook.co': 'outlook.com', 'outlook.con': 'outlook.com',
  'iclould.com': 'icloud.com', 'icloud.co': 'icloud.com', 'icloud.con': 'icloud.com', 'icoud.com': 'icloud.com',
  'iclod.com': 'icloud.com', 'icluod.com': 'icloud.com',
};

const GMAIL = new Set(['gmail.com', 'googlemail.com']);

function split(email) {
  const s = String(email || '').trim().toLowerCase();
  const at = s.lastIndexOf('@');
  return at < 0 ? null : { local: s.slice(0, at), domain: s.slice(at + 1).replace(/\.$/, '') };
}

/** { ok: true } or { ok: false, error, suggestion? } — pure, no network. */
function checkEmailShape(email) {
  const p = split(email);
  if (!p || !p.local || !p.domain) return { ok: false, error: 'Please enter a valid email address' };
  const fix = TYPO_DOMAINS[p.domain];
  if (fix) {
    const suggestion = `${p.local}@${fix}`;
    return { ok: false, error: `Did you mean ${suggestion}?`, suggestion };
  }
  if (GMAIL.has(p.domain)) {
    const base = p.local.split('+')[0];
    if (!/^[a-z0-9.]+$/.test(base) || base.length < 6 || base.length > 30 ||
        base.startsWith('.') || base.endsWith('.') || base.includes('..')) {
      return { ok: false, error: "This Gmail address can't exist — check it for a typo" };
    }
  }
  return { ok: true };
}

// Verification mails per address: at most 3 per hour (memory is enough — it only blunts repeats).
const sent = new Map();
const WINDOW_MS = 60 * 60 * 1000;
const MAX_PER_WINDOW = 3;

/** Counts an attempt; false when the address already got its share. */
function allowVerificationMail(email) {
  const key = String(email || '').trim().toLowerCase();
  const now = Date.now();
  const list = (sent.get(key) || []).filter((t) => now - t < WINDOW_MS);
  if (list.length >= MAX_PER_WINDOW) { sent.set(key, list); return false; }
  list.push(now);
  sent.set(key, list);
  if (sent.size > 5000) for (const [k, v] of sent) if (!v.some((t) => now - t < WINDOW_MS)) sent.delete(k);
  return true;
}

module.exports = { checkEmailShape, allowVerificationMail, TYPO_DOMAINS };
