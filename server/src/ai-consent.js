/**
 * Consent to send data to the AI providers, named on screen (#1482, Apple 5.1.1(i)/5.1.2(i)).
 *
 * Anything he asks for in the app needs the named consent. Her own notes (proactive, retention,
 * e-mail) also go to people who agreed to «third-party AI services» at sign-up before the named
 * screen existed, unless they have since said no.
 */

const { getPool } = require('./db');

const NAMED_SCREEN_SINCE = '2026-12-24T12:00:00Z';

/** SQL condition on users alias `u` for background AI work. */
const backgroundAllowedSql = (u = 'u') => `(${u}.ai_named_consent_at IS NOT NULL
  OR (${u}.ai_consent_declined_at IS NULL AND ${u}.ai_consent_at < '${NAMED_SCREEN_SINCE}'))`;

async function hasNamedConsent(userId) {
  const pool = getPool();
  if (!pool) return false;
  const { rows } = await pool.query('SELECT ai_named_consent_at FROM users WHERE id = $1', [userId]);
  return !!rows[0]?.ai_named_consent_at;
}

async function backgroundAllowed(userId) {
  const pool = getPool();
  if (!pool) return false;
  const { rows } = await pool.query(`SELECT ${backgroundAllowedSql()} AS ok FROM users u WHERE u.id = $1`, [userId]);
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
    if (await hasNamedConsent(req.userId)) return next();
    return res.status(403).json({ error: 'Allow AI data sharing to continue', code: 'ai_consent_required' });
  } catch (err) {
    console.error('[ai-consent] check error:', err.message);
    return res.status(500).json({ error: 'Failed to check consent' });
  }
}

module.exports = { requireAiConsent, hasNamedConsent, backgroundAllowed, backgroundAllowedSql, setConsent };
