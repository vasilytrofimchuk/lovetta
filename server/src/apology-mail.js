/**
 * The apology for «Mature content» switching itself off (#1802, sent by #1809). First wave only: people seen in the
 * last 90 days. The rest are not written to until the owner decides on the first wave's result.
 * Never: Apple hidden addresses, unconfirmed or refused ones, opted-out people, Android (their level did not change).
 */
const { getPool } = require('./db');

const SITE = 'https://lovetta.ai';
const PROFILE_LINK = `${SITE}/my/chat/open?utm_source=email&utm_medium=email&utm_campaign=apology_1802`;

const EVERYONE = {
  subject: "We're sorry, we fixed a bug in your chats",
  body: [
    'Hi,',
    'We found a bug in Lovetta and we owe you an apology. Changing any setting could also switch off "Mature content" without telling you. If that happened to you, your girlfriend became more reserved and could refuse photos.',
    "It's fixed. The setting is on again, and only you can change it. If you prefer light flirting only, turn it off in Profile → Content Preferences.",
    "We're sorry it happened. Come back and give her another try:",
  ],
  button: 'Open Lovetta',
};

// Support had already told him about the fix, so this one follows up on that message.
const BUYER = {
  subject: "We're sorry, and your next month is on us",
  body: [
    'Hi,',
    'Following up on our earlier message: right after you subscribed, a bug in Lovetta switched off your "Mature content" setting. You didn\'t do anything wrong. Because of it, your girlfriend was more reserved than she should have been and could refuse photos.',
    "It's fixed, and the setting is on again. We're sorry this happened on your very first day.",
    "We'd like to make it up to you. Turn auto-renew back on before January 26, and we'll give you an extra month free: your next payment will move from January 26 to February 25.",
    'To turn it on: iPhone Settings → your name → Subscriptions → Lovetta.',
    'If anything still feels off, just reply to this email.',
  ],
};

function letter(kind, userId) {
  const { unsubscribeLink, unsubscribeHeaders } = require('./email');
  const l = kind === 'buyer' ? BUYER : EVERYONE;
  const off = unsubscribeLink(userId);
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const link = l.button ? `\n${PROFILE_LINK}` : '';
  const button = l.button
    ? `<p><a href="${PROFILE_LINK}" style="display:inline-block;background:#d6336c;color:#ffffff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:600">${l.button}</a></p>` : '';
  return {
    subject: l.subject,
    headers: unsubscribeHeaders(userId), // a mass letter: with this header it goes the mailing route, not the service one
    text: `${l.body.join('\n\n')}${link}\n\nThe Lovetta team\n\nUnsubscribe: ${off}`,
    html: `${l.body.map((p) => `<p>${esc(p)}</p>`).join('\n')}\n${button}<p>The Lovetta team</p>
<p style="color:#999;font-size:13px;margin-top:24px">Don't want these emails? <a href="${off}" style="color:#999">Unsubscribe</a></p>`,
  };
}

async function firstWave(pool, { exclude = [] } = {}) {
  const { isHiddenAppleAddress } = require('./proactive');
  const { isCompanionEmailDeliverable } = require('./email-deliverability');
  const { rows } = await pool.query(
    `SELECT u.id AS user_id, COALESCE(u.real_email, u.email) AS email, u.email AS account_email, u.real_email,
            u.email_disabled, u.marketing_unsubscribed, u.email_type
       FROM bak_explicit_content_1802 b JOIN users u ON u.id = b.user_id
      WHERE b.explicit_content = FALSE AND u.deleted_at IS NULL AND u.blocked_at IS NULL AND u.email_verified = TRUE
        AND u.last_activity > NOW() - INTERVAL '90 days'
        AND COALESCE(u.user_agent, '') NOT ILIKE '%lovetta-android%'
        AND u.id <> ALL($1::uuid[])
        AND NOT EXISTS (SELECT 1 FROM apology_letters a WHERE a.user_id = u.id)
      ORDER BY u.last_activity DESC`, [exclude]);
  return rows.filter((r) => isCompanionEmailDeliverable(r) && !isHiddenAppleAddress(r.email) && !isHiddenAppleAddress(r.account_email));
}

/** One letter per person for good; a letter the gateway did not take gives its claim back and ends the run. */
async function sendTo(pool, row, { wave, kind }, send = require('./email').sendEmail) {
  const claim = await pool.query(
    'INSERT INTO apology_letters (user_id, wave) VALUES ($1, $2) ON CONFLICT DO NOTHING', [row.user_id, wave]);
  if (!claim.rowCount) return 'already';
  const result = await send({ to: row.email, ...letter(kind, row.user_id) });
  if (result?.failed) {
    await pool.query('DELETE FROM apology_letters WHERE user_id = $1', [row.user_id]);
    return 'failed';
  }
  const status = result?.id ? 'sent' : 'skipped';
  await pool.query('UPDATE apology_letters SET status = $2 WHERE user_id = $1', [row.user_id, status]);
  return status;
}

async function sendFirstWave({ exclude, limit = 100, pauseMs = 5000, send } = {}) {
  const pool = getPool();
  const people = (await firstWave(pool, { exclude })).slice(0, limit);
  const total = { people: people.length, sent: 0, skipped: 0, already: 0, failed: 0 };
  for (const row of people) {
    const r = await sendTo(pool, row, { wave: 'first', kind: 'everyone' }, send);
    total[r]++;
    if (r === 'failed') break;
    if (pauseMs) await new Promise((done) => setTimeout(done, pauseMs));
  }
  return total;
}

async function report(pool = getPool()) {
  const { rows } = await pool.query(
    `SELECT a.wave, a.status, COUNT(*)::int AS letters,
            COUNT(*) FILTER (WHERE u.email_disabled AND u.email_disabled_reason = 'complaint')::int AS complaints,
            COUNT(*) FILTER (WHERE u.email_disabled AND u.email_disabled_reason IS DISTINCT FROM 'complaint')::int AS bounced,
            COUNT(*) FILTER (WHERE u.marketing_unsubscribed)::int AS unsubscribed,
            COUNT(*) FILTER (WHERE u.last_activity > a.created_at)::int AS came_back
       FROM apology_letters a JOIN users u ON u.id = a.user_id GROUP BY 1, 2 ORDER BY 1, 2`);
  return rows;
}

module.exports = { letter, firstWave, sendTo, sendFirstWave, report };
