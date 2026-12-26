#!/usr/bin/env node
/**
 * #1809, run inside the production container (docker exec <container> node scripts/apology-1809.js …):
 *   preview <buyerId>            how many people the first wave has; sends nothing
 *   test <address> <userId>      both letters to a test mailbox
 *   wave <buyerId> [limit]       the first wave (the buyer has a letter of his own)
 *   buyer <buyerId>              the free-month offer and his letter
 *   report                       bounces, complaints, opt-outs, came back
 */
if (process.env.HEROKU_ENV_B64) {
  const saved = JSON.parse(Buffer.from(process.env.HEROKU_ENV_B64, 'base64').toString());
  for (const [k, v] of Object.entries(saved)) if (process.env[k] === undefined) process.env[k] = v;
}
const { getPool } = require('../server/src/db');
const mail = require('../server/src/apology-mail');

const GIFT_DAYS = 30;

async function main([cmd, a, b]) {
  const pool = getPool();
  if (cmd === 'preview') return { firstWave: (await mail.firstWave(pool, { exclude: [a] })).length };
  if (cmd === 'test') {
    const { sendEmail } = require('../server/src/email');
    const out = [];
    for (const kind of ['everyone', 'buyer']) out.push(await sendEmail({ to: a, ...mail.letter(kind, b) }));
    return out;
  }
  if (cmd === 'wave') return mail.sendFirstWave({ exclude: [a], limit: Number(b) || 100 });
  if (cmd === 'buyer') {
    const { appStoreOriginalId } = require('../server/src/billing');
    const { renewalState } = require('../server/src/renewal-gifts');
    const state = await renewalState(await appStoreOriginalId(a)); // the promise only once Apple answers us
    if (!state.running) throw new Error('subscription is not running');
    const { rows: [u] } = await pool.query(
      `SELECT u.id AS user_id, COALESCE(u.real_email, u.email) AS email, s.current_period_end
         FROM users u JOIN subscriptions s ON s.user_id = u.id AND s.payment_provider = 'revenuecat'
        WHERE u.id = $1 AND u.deleted_at IS NULL ORDER BY s.id DESC LIMIT 1`, [a]);
    await pool.query(
      `INSERT INTO renewal_gifts (user_id, days, valid_until) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [a, GIFT_DAYS, u.current_period_end]);
    return { state, letter: await mail.sendTo(pool, u, { wave: 'buyer', kind: 'buyer' }) };
  }
  if (cmd === 'report') return mail.report(pool);
  throw new Error('preview | test | wave | buyer | report');
}

main(process.argv.slice(2))
  .then((r) => { console.log(JSON.stringify(r, null, 1)); process.exit(0); })
  .catch((e) => { console.error(e.message); process.exit(1); });
