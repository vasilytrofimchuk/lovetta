/**
 * The New Year letter (#1530): her holiday picture to those who are not paying now, a small batch
 * an hour, the most recently seen first. Only confirmed addresses that did not opt out.
 * The bulk route has a daily limit shared by all apps, so the batch stays small enough to leave room
 * for welcome and "come back" letters; a refused letter gives its claim back and ends the batch (#1664).
 */
const { getPool } = require('./db');
const { holidayOn, settingOn } = require('./holidays');

const PER_HOUR = 8;

async function runHolidayMail({ now = new Date(), send, limit = PER_HOUR } = {}) {
  const pool = getPool();
  const holiday = holidayOn(require('./engagement').localNow(null, now).day);
  if (!pool || !holiday || !(await settingOn(pool, 'holiday_mail_live'))) return 0;
  const { isHiddenAppleAddress, winbackMailPaused } = require('./proactive');
  const { isCompanionEmailDeliverable } = require('./email-deliverability');
  if (await winbackMailPaused(pool)) return 0;
  const { rows } = await pool.query(
    `SELECT u.id AS user_id, COALESCE(u.real_email, u.email) AS email, u.email AS account_email, u.real_email,
            u.email_disabled, u.marketing_unsubscribed, u.email_type,
            g.id AS companion_id, g.name, g.media_url
       FROM users u
       JOIN LATERAL (
         SELECT uc.id, uc.name, cm.media_url FROM user_companions uc
           JOIN user_companions same ON same.avatar_url = uc.avatar_url
           JOIN companion_media cm ON cm.companion_id = same.id AND cm.holiday = $1 AND cm.content_level IS NOT NULL AND ${require('./wardrobe').fileFitsSql('cm', 0)}
          WHERE uc.user_id = u.id AND uc.is_active
          ORDER BY uc.created_at DESC, cm.holiday_scene LIMIT 1
       ) g ON TRUE
      WHERE u.deleted_at IS NULL AND u.blocked_at IS NULL AND u.email_verified = TRUE
        AND COALESCE(u.marketing_unsubscribed, FALSE) = FALSE AND COALESCE(u.email_disabled, FALSE) = FALSE
        AND NOT EXISTS (SELECT 1 FROM media_drops d WHERE d.user_id = u.id AND d.key = $2)
        AND NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = u.id AND s.status IN ('active','canceling','trialing') AND s.current_period_end > NOW())
      ORDER BY u.last_activity DESC NULLS LAST
      LIMIT $3`,
    [holiday.key, `mail:${holiday.key}`, limit * 3]);
  let sent = 0;
  for (const row of rows) {
    if (sent >= limit) break;
    const { rows: [claim] } = await pool.query(
      `INSERT INTO media_drops (user_id, key, media_url) VALUES ($1, $2, $3) ON CONFLICT (user_id, key) DO NOTHING RETURNING id`,
      [row.user_id, `mail:${holiday.key}`, row.media_url]);
    // The claim also marks the addresses we will never write to, so they do not fill every batch.
    if (!claim || !isCompanionEmailDeliverable(row) || isHiddenAppleAddress(row.email)) continue;
    const result = await (send || sendLetter)(row);
    if (result?.failed) {
      // Not sent: give the claim back so she writes him another time, and stop at the day's limit.
      await pool.query('DELETE FROM media_drops WHERE id = $1', [claim.id]);
      if (result.limit) break;
      continue;
    }
    if (result?.refused) continue; // no such mailbox: the claim stays, we do not try again
    sent++;
  }
  if (sent) console.log(`[holiday-mail] sent ${sent}`);
  return sent;
}

async function sendLetter(row) {
  const { sendEmail, unsubscribeLink, unsubscribeHeaders, companionEmailAddress } = require('./email');
  const site = process.env.SITE_URL || 'https://lovetta.ai';
  const url = `${site}/my/chat/${row.companion_id}?utm_source=email&utm_campaign=newyear`;
  const name = String(row.name).replace(/[<>&"]/g, '');
  const body = `Hi, it's ${name}. I got dressed up for the holidays and saved the first photo for you.\nCome see it before New Year's Eve 💕`;
  const off = unsubscribeLink(row.user_id);
  return sendEmail({
    from: `${name} <${companionEmailAddress(row.name, row.companion_id)}>`,
    to: row.email,
    subject: `${name} has a New Year photo for you 🎄`,
    text: `${body}\n\nSee my photo: ${url}\n\nUnsubscribe: ${off}`,
    html: `<p>${body.replace('\n', '<br>')}</p>
<p><a href="${url}"><img src="${row.media_url}" alt="${name}" width="360" style="max-width:100%;border-radius:12px"></a></p>
<p><a href="${url}" style="display:inline-block;background:#d6336c;color:#fff;padding:12px 24px;border-radius:24px;text-decoration:none">See my photo</a></p>
<p style="color:#999;font-size:13px;margin-top:24px">Don't want these emails? <a href="${off}" style="color:#999">Unsubscribe</a></p>`,
    headers: unsubscribeHeaders(row.user_id),
  });
}

module.exports = { runHolidayMail, sendLetter };
