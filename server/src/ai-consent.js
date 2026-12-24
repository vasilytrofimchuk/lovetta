/**
 * Consent to send data to the AI providers (#1482, Apple 5.1.1(i)/5.1.2(i)).
 *
 * New accounts see the screen that names the providers before anything is sent. People who agreed
 * to «third-party AI services» at sign-up before that screen existed are not asked again (#1495),
 * unless they have since said no.
 */

const { getPool } = require('./db');

const NAMED_SCREEN_SINCE = '2026-12-24T05:57:45Z'; // when the screen went live

/** SQL condition on users alias `u`. */
const consentSql = (u = 'u') => `(${u}.ai_named_consent_at IS NOT NULL
  OR (${u}.ai_consent_declined_at IS NULL AND ${u}.ai_consent_at < '${NAMED_SCREEN_SINCE}'))`;

async function hasConsent(userId) {
  const pool = getPool();
  if (!pool) return false;
  const { rows } = await pool.query(`SELECT ${consentSql()} AS ok FROM users u WHERE u.id = $1`, [userId]);
  return !!rows[0]?.ok;
}

async function setConsent(userId, granted) {
  const pool = getPool();
  await pool.query(
    granted
      ? 'UPDATE users SET ai_named_consent_at = NOW(), ai_consent_declined_at = NULL WHERE id = $1'
      : 'UPDATE users SET ai_named_consent_at = NULL, ai_consent_declined_at = NOW() WHERE id = $1',
    [userId]
  );
}

/** Route middleware, after authenticate. */
async function requireAiConsent(req, res, next) {
  try {
    if (await hasConsent(req.userId)) return next();
    return res.status(403).json({ error: 'Allow AI data sharing to continue', code: 'ai_consent_required' });
  } catch (err) {
    console.error('[ai-consent] check error:', err.message);
    return res.status(500).json({ error: 'Failed to check consent' });
  }
}

module.exports = { requireAiConsent, hasConsent, consentSql, setConsent };
