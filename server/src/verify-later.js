/**
 * The "confirm your address" mail goes out only after the person has written to a girl (or paid),
 * not at signup (tracker #1342): ~95% of email signups never do anything and one in eight of their
 * addresses bounces, which was most of this app's bounce rate. Nothing in the app requires a
 * confirmed address; confirming only unlocks the letters.
 */

const { getPool } = require('./db');
const { generateVerifyToken } = require('./jwt');
const { sendVerificationEmail } = require('./email');

async function runDeferredVerification({ send = sendVerificationEmail, pool = getPool() } = {}) {
  if (!pool) return 0;
  // Claimed in one statement, so two runs never mail the same person.
  const { rows } = await pool.query(`
    UPDATE users u SET verify_sent_at = NOW()
     WHERE u.auth_provider = 'email' AND u.email_verified = FALSE AND u.verify_sent_at IS NULL
       AND COALESCE(u.email_disabled, FALSE) = FALSE AND u.deleted_at IS NULL AND u.blocked_at IS NULL
       AND (EXISTS (SELECT 1 FROM conversations c JOIN messages m ON m.conversation_id = c.id
                     WHERE c.user_id = u.id AND m.role = 'user')
            OR EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = u.id))
    RETURNING u.id, u.email`);
  for (const user of rows) {
    try {
      const token = generateVerifyToken(user.email);
      await pool.query('UPDATE users SET verify_token = $1 WHERE id = $2', [token, user.id]);
      await send(user.email, token);
    } catch (err) {
      console.error('[verify-later] failed for', user.id, err.message);
    }
  }
  return rows.length;
}

module.exports = { runDeferredVerification };
