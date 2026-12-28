/**
 * Background scheduler — runs periodic tasks via setInterval.
 */

const { getPool } = require('./db');
const { getRedis } = require('./redis');
const {
  sendAbandonedPaymentReminder,
  sendWelcomeDay0, sendWelcomeDay1, sendWelcomeDay3,
  sendRenewalReminder,
} = require('./email');
const { runProactiveMessages } = require('./proactive');
const { runDeferredVerification } = require('./verify-later');
const { runRetentionTouches } = require('./retention');
const { startDigestWorker } = require('./daily-digest');

const ONE_HOUR = 60 * 60 * 1000;
const THIRTY_MINUTES = 30 * 60 * 1000;
const FIVE_MINUTES = 5 * 60 * 1000;
const ONE_MINUTE = 60 * 1000;

// -- Email frequency cap (max 2 notification emails per user per day) --

const capKey = (userId) => `email_freq:${userId}`;

async function underEmailFrequencyCap(pool, userId, maxPerDay = 2) {
  const redis = getRedis();
  if (redis) {
    try {
      return Number(await redis.get(capKey(userId)) || 0) < maxPerDay;
    } catch {}
  }
  // Fallback: check email_reminders table
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS count FROM email_reminders
     WHERE user_id = $1 AND sent_at > NOW() - INTERVAL '24 hours'`,
    [userId]
  );
  return (rows[0]?.count || 0) < maxPerDay;
}

async function countEmail(userId) {
  const redis = getRedis();
  if (!redis) return;
  try {
    const count = await redis.incr(capKey(userId));
    if (count === 1) await redis.expire(capKey(userId), 86400);
  } catch {}
}

/**
 * One scheduled letter. The reminder mark and the daily cap are spent only on an accepted letter:
 * a refused one is picked up again by the next pass while its window lasts (#1420).
 */
async function sendReminder(pool, userId, type, send) {
  if (!(await underEmailFrequencyCap(pool, userId))) return false;
  const result = await send();
  if (result?.failed) {
    console.warn(`[scheduler] ${type} not accepted for user ${userId}, will retry`);
    return false;
  }
  // No such mailbox: the letter is closed so it is not tried every hour, but nothing was sent (#1801).
  if (!result?.refused) await countEmail(userId);
  await pool.query(
    'INSERT INTO email_reminders (user_id, reminder_type) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [userId, type]
  );
  return !result?.refused;
}

// -- Abandoned payment reminders (existing) -----------------------

async function runAbandonedPaymentReminders() {
  const pool = getPool();
  if (!pool) return;

  try {
    // Users created 24-48h ago with no subscription and no reminder sent yet; never within 12 hours of another
    // letter: the day-1 letter goes out at 23h, and the two used to arrive together (negotiate #1818)
    // Join most recently active companion for personal email
    const { rows } = await pool.query(`
      SELECT u.id, COALESCE(u.real_email, u.email) AS email, u.display_name,
             comp.name AS companion_name, comp.id AS companion_id
      FROM users u
      LEFT JOIN subscriptions s ON s.user_id = u.id
      LEFT JOIN email_reminders r ON r.user_id = u.id AND r.reminder_type = 'abandoned_payment'
      LEFT JOIN LATERAL (
        SELECT uc.id, uc.name FROM user_companions uc
        LEFT JOIN conversations c ON c.user_id = u.id AND c.companion_id = uc.id
        WHERE uc.user_id = u.id AND uc.is_active = true
        ORDER BY c.last_message_at DESC NULLS LAST, uc.created_at DESC
        LIMIT 1
      ) comp ON true
      WHERE u.created_at BETWEEN NOW() - INTERVAL '48 hours' AND NOW() - INTERVAL '24 hours'
        AND s.id IS NULL
        AND r.id IS NULL
        AND NOT EXISTS (SELECT 1 FROM email_reminders l WHERE l.user_id = u.id AND l.sent_at > NOW() - INTERVAL '12 hours')
        AND u.blocked_at IS NULL
        AND u.email NOT LIKE '%@apple.lovetta.ai'
        AND u.email NOT LIKE '%@example.com'
        AND u.email NOT LIKE '%@test.com'
        AND (u.marketing_unsubscribed IS NULL OR u.marketing_unsubscribed = false)
        AND (u.email_disabled IS NULL OR u.email_disabled = false)
        AND u.email_verified = TRUE
    `);

    let sent = 0;
    for (const user of rows) {
      try {
        if (!(await sendReminder(pool, user.id, 'abandoned_payment',
          () => sendAbandonedPaymentReminder(user.email, user.display_name, user.id, user.companion_name, user.companion_id)))) continue;
        sent++;
        console.log(`[scheduler] Sent abandoned payment reminder to ${user.email}${user.companion_name ? ` from ${user.companion_name}` : ''}`);
      } catch (err) {
        console.error(`[scheduler] Failed to send reminder to ${user.email}:`, err.message);
      }
    }

    if (sent > 0) {
      console.log(`[scheduler] Sent ${sent} abandoned payment reminder(s)`);
    }
  } catch (err) {
    console.error('[scheduler] runAbandonedPaymentReminders error:', err.message);
  }
}

// -- Welcome email series -----------------------------------------

async function runWelcomeEmailSeries() {
  const pool = getPool();
  if (!pool) return;

  try {
    // Day 0: users created in the last 23 hours, no welcome_day0 yet. The pass is hourly, so a refused
    // letter is retried for about a day; it stops before the day 1 window opens.
    const { rows: day0 } = await pool.query(`
      SELECT u.id, COALESCE(u.real_email, u.email) AS email, u.display_name
      FROM users u
      LEFT JOIN email_reminders r ON r.user_id = u.id AND r.reminder_type = 'welcome_day0'
      WHERE u.created_at > NOW() - INTERVAL '23 hours'
        AND r.id IS NULL
        AND u.blocked_at IS NULL
        AND u.email NOT LIKE '%@apple.lovetta.ai'
        AND u.email NOT LIKE '%@example.com'
        AND u.email NOT LIKE '%@test.com'
        AND (u.marketing_unsubscribed IS NULL OR u.marketing_unsubscribed = false)
        AND (u.email_disabled IS NULL OR u.email_disabled = false)
        AND u.email_verified = TRUE
    `);

    for (const user of day0) {
      try {
        if (!(await sendReminder(pool, user.id, 'welcome_day0',
          () => sendWelcomeDay0(user.email, user.display_name, user.id)))) continue;
        console.log(`[scheduler] Sent welcome day 0 to ${user.email}`);
      } catch (err) {
        console.error(`[scheduler] welcome_day0 failed for ${user.email}:`, err.message);
      }
    }

    // Day 1: users created 23-25h ago, no welcome_day1, no user messages sent
    // Join most recently active companion for personal email
    const { rows: day1 } = await pool.query(`
      SELECT u.id, COALESCE(u.real_email, u.email) AS email, u.display_name,
             comp.name AS companion_name, comp.id AS companion_id
      FROM users u
      LEFT JOIN email_reminders r ON r.user_id = u.id AND r.reminder_type = 'welcome_day1'
      LEFT JOIN conversations c2 ON c2.user_id = u.id
      LEFT JOIN messages m ON m.conversation_id = c2.id AND m.role = 'user'
      LEFT JOIN LATERAL (
        SELECT uc.id, uc.name FROM user_companions uc
        LEFT JOIN conversations c ON c.user_id = u.id AND c.companion_id = uc.id
        WHERE uc.user_id = u.id AND uc.is_active = true
        ORDER BY c.last_message_at DESC NULLS LAST, uc.created_at DESC
        LIMIT 1
      ) comp ON true
      WHERE u.created_at BETWEEN NOW() - INTERVAL '25 hours' AND NOW() - INTERVAL '23 hours'
        AND r.id IS NULL
        AND m.id IS NULL
        AND u.blocked_at IS NULL
        AND u.email NOT LIKE '%@apple.lovetta.ai'
        AND u.email NOT LIKE '%@example.com'
        AND u.email NOT LIKE '%@test.com'
        AND (u.marketing_unsubscribed IS NULL OR u.marketing_unsubscribed = false)
        AND (u.email_disabled IS NULL OR u.email_disabled = false)
        AND u.email_verified = TRUE
    `);

    for (const user of day1) {
      try {
        if (!(await sendReminder(pool, user.id, 'welcome_day1',
          () => sendWelcomeDay1(user.email, user.display_name, user.id, user.companion_name, user.companion_id)))) continue;
        console.log(`[scheduler] Sent welcome day 1 to ${user.email}${user.companion_name ? ` from ${user.companion_name}` : ''}`);
      } catch (err) {
        console.error(`[scheduler] welcome_day1 failed for ${user.email}:`, err.message);
      }
    }

    // Day 3: users created 71-73h ago, still on trial, no welcome_day3
    // Join most recently active companion for personal email.
    // NOTE: the status='trialing' join makes this self-limiting now that the
    // 3-day trial is gone (billing.js no longer sets trial_period_days, and
    // the Apple introductory offers were removed) — it keeps serving the
    // legacy in-flight trials and then goes inert on its own. Do not "fix"
    // this by widening the join; the copy is trial-specific.
    const { rows: day3 } = await pool.query(`
      SELECT u.id, COALESCE(u.real_email, u.email) AS email, u.display_name,
             comp.name AS companion_name, comp.id AS companion_id
      FROM users u
      JOIN subscriptions s ON s.user_id = u.id AND s.status = 'trialing'
      LEFT JOIN email_reminders r ON r.user_id = u.id AND r.reminder_type = 'welcome_day3'
      LEFT JOIN LATERAL (
        SELECT uc.id, uc.name FROM user_companions uc
        LEFT JOIN conversations c ON c.user_id = u.id AND c.companion_id = uc.id
        WHERE uc.user_id = u.id AND uc.is_active = true
        ORDER BY c.last_message_at DESC NULLS LAST, uc.created_at DESC
        LIMIT 1
      ) comp ON true
      WHERE u.created_at BETWEEN NOW() - INTERVAL '73 hours' AND NOW() - INTERVAL '71 hours'
        AND r.id IS NULL
        AND u.blocked_at IS NULL
        AND u.email NOT LIKE '%@apple.lovetta.ai'
        AND u.email NOT LIKE '%@example.com'
        AND u.email NOT LIKE '%@test.com'
        AND (u.marketing_unsubscribed IS NULL OR u.marketing_unsubscribed = false)
        AND (u.email_disabled IS NULL OR u.email_disabled = false)
        AND u.email_verified = TRUE
    `);

    for (const user of day3) {
      try {
        if (!(await sendReminder(pool, user.id, 'welcome_day3',
          () => sendWelcomeDay3(user.email, user.display_name, user.id, user.companion_name, user.companion_id)))) continue;
        console.log(`[scheduler] Sent welcome day 3 to ${user.email}${user.companion_name ? ` from ${user.companion_name}` : ''}`);
      } catch (err) {
        console.error(`[scheduler] welcome_day3 failed for ${user.email}:`, err.message);
      }
    }
  } catch (err) {
    console.error('[scheduler] runWelcomeEmailSeries error:', err.message);
  }
}

// -- Subscription renewal reminders --------------------------------

// Who gets the renewal reminder: every paying subscriber whose period ends in
// ~3 days. It does NOT require a confirmed address — a subscriber's card works,
// and the notice about an upcoming charge is owed to them either way. Addresses
// switched off (`email_disabled`, e.g. `invalid_domain`) are still skipped.
const RENEWAL_REMINDER_SQL = `
      SELECT u.id, COALESCE(u.real_email, u.email) AS email, u.display_name, s.current_period_end
      FROM users u
      JOIN subscriptions s ON s.user_id = u.id AND s.status = 'active'
      LEFT JOIN email_reminders r ON r.user_id = u.id AND r.reminder_type = 'renewal_reminder'
      WHERE s.current_period_end BETWEEN NOW() + INTERVAL '71 hours' AND NOW() + INTERVAL '73 hours'
        AND r.id IS NULL
        AND u.blocked_at IS NULL
        AND u.email NOT LIKE '%@apple.lovetta.ai'
        AND u.email NOT LIKE '%@example.com'
        AND u.email NOT LIKE '%@test.com'
        AND (u.email_disabled IS NULL OR u.email_disabled = false)
`;

async function runRenewalReminders() {
  const pool = getPool();
  if (!pool) return;

  try {
    // Active subscriptions renewing in ~3 days (71-73h window)
    const { rows } = await pool.query(RENEWAL_REMINDER_SQL);

    for (const user of rows) {
      try {
        if (!(await sendReminder(pool, user.id, 'renewal_reminder',
          () => sendRenewalReminder(user.email, user.display_name, user.current_period_end)))) continue;
        console.log(`[scheduler] Sent renewal reminder to ${user.email}`);
      } catch (err) {
        console.error(`[scheduler] renewal_reminder failed for ${user.email}:`, err.message);
      }
    }
  } catch (err) {
    console.error('[scheduler] runRenewalReminders error:', err.message);
  }
}

// -- Online snapshots (every 1 min) ---------------------------------

async function runOnlineSnapshot() {
  const pool = getPool();
  if (!pool) return;

  try {
    await pool.query(`
      INSERT INTO online_snapshots (visitors_online, users_online, users_web, users_ios)
      SELECT
        (SELECT COUNT(*) FROM visitors WHERE last_activity >= NOW() - INTERVAL '5 minutes'),
        COUNT(*),
        COUNT(*) FILTER (WHERE NOT ((user_agent LIKE '%iPhone%' OR user_agent LIKE '%iPad%') AND user_agent NOT LIKE '%Safari/%')),
        COUNT(*) FILTER (WHERE (user_agent LIKE '%iPhone%' OR user_agent LIKE '%iPad%') AND user_agent NOT LIKE '%Safari/%')
      FROM users
      WHERE last_activity >= NOW() - INTERVAL '5 minutes'
    `);

    // Purge snapshots older than 48h
    await pool.query(`DELETE FROM online_snapshots WHERE ts < NOW() - INTERVAL '48 hours'`);

    // Report to central tracker (non-blocking)
    const { rows: [{ count: usersOnline }] } = await pool.query(`SELECT COUNT(*)::int AS count FROM users WHERE last_activity >= NOW() - INTERVAL '5 minutes'`);
    fetch('https://selectic.games/api/heartbeat', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Token': process.env.TRACKER_TOKEN || '' }, body: JSON.stringify({ projectId: 'lovetta', usersOnline }) }).catch(() => {});
  } catch (err) {
    console.error('[scheduler] runOnlineSnapshot error:', err.message);
  }
}

// -- Hourly letters ------------------------------------------------

async function runLetters() {
  await runWelcomeEmailSeries();
  await runAbandonedPaymentReminders();
  await runRenewalReminders();
}

// -- Scheduler startup --------------------------------------------

function startScheduler() {
  if (process.env.NODE_ENV === 'test') return;

  console.log('[scheduler] Starting background scheduler');

  // Letters — hourly, one kind after another, so that each sees what the previous one has just sent
  setInterval(runLetters, ONE_HOUR);
  setTimeout(runLetters, 60 * 1000);

  // Proactive companion messages — every 30 min
  setInterval(() => runDeferredVerification().catch((e) => console.error('[verify-later]', e.message)), 5 * ONE_MINUTE);

  setInterval(runProactiveMessages, THIRTY_MINUTES);

  // Spending alarms go down by themselves when the day is back under the limits
  const clearSpendAlarms = () => require('./spend').clearAlarms().catch((e) => console.error('[scheduler] spend alarms:', e.message));
  setInterval(clearSpendAlarms, THIRTY_MINUTES);
  setTimeout(clearSpendAlarms, ONE_MINUTE);
  setTimeout(runProactiveMessages, 2 * 60 * 1000);

  // Payer retention notes (cancelled auto-renew / quiet on day 2) — every 30 min
  setInterval(() => runRetentionTouches().catch(() => {}), THIRTY_MINUTES);
  setTimeout(() => runRetentionTouches().catch(() => {}), 3 * 60 * 1000);

  // Morning note to paying users and the 30-day gift (#1477) — every 30 min
  const { runMorningNotes, runAnniversaryGifts } = require('./engagement');
  const runEngagement = () => runMorningNotes()
    .then(() => runAnniversaryGifts())
    .catch(err => console.error('[engagement]', err.message));
  setInterval(runEngagement, THIRTY_MINUTES);
  setTimeout(runEngagement, 4 * ONE_MINUTE);

  // Store payments the webhook may have missed (#1465) — hourly
  const runReconcile = () => require('./billing-guard').reconcileBilling()
    .catch(err => require('./billing-guard').alertBilling(`payment check failed: ${err.message}`));
  setInterval(runReconcile, ONE_HOUR);
  setTimeout(runReconcile, 5 * ONE_MINUTE);

  // A promised free month: the App Store payment moves once auto-renew is back on (#1809)
  const runRenewalGifts = () => require('./renewal-gifts').applyRenewalGifts()
    .catch(err => console.error('[renewal-gift]', err.message));
  setInterval(runRenewalGifts, 10 * ONE_MINUTE);
  setTimeout(runRenewalGifts, 4 * ONE_MINUTE);

  // Online user snapshots — every 1 min
  setInterval(runOnlineSnapshot, ONE_MINUTE);
  setTimeout(runOnlineSnapshot, 15 * 1000);

  // Photos/videos left «on their way» (a restart mid-generation) get her line and an error (#809)
  const runStaleMedia = () => require('./chat-api').resolveStaleMediaPending(getPool())
    .catch(err => console.error('[scheduler] stale media sweep error:', err.message));
  setInterval(runStaleMedia, 10 * ONE_MINUTE);
  setTimeout(runStaleMedia, 3 * ONE_MINUTE);

  // Anything shown in a chat that the media library does not have yet (#1525)
  const runLibrary = () => require('./library').sweepLibrary(getPool())
    .catch(err => console.error('[scheduler] library sweep error:', err.message));
  setInterval(runLibrary, ONE_HOUR);
  setTimeout(runLibrary, 2 * ONE_MINUTE);

  // Every file gets its check, also the ones nobody has picked yet (#1639)
  let checking = false;
  const runChecks = () => {
    if (checking) return;
    checking = true;
    require('./media-gate').sweepChecks(getPool())
      .catch(err => console.error('[scheduler] media check error:', err.message))
      .finally(() => { checking = false; });
  };
  setInterval(runChecks, ONE_MINUTE);
  setTimeout(runChecks, ONE_MINUTE);

  // Holiday looks and what she sends unasked (#1529, #1530) — each does nothing until switched on
  const every = (label, ms, run, first) => {
    const safe = () => run().catch(err => console.error(`[scheduler] ${label}:`, err.message));
    setInterval(safe, ms);
    setTimeout(safe, first);
  };
  every('holiday pictures', 10 * ONE_MINUTE, () => require('./holidays').prepareHoliday(), 3 * ONE_MINUTE);
  every('holiday delivery', THIRTY_MINUTES, () => require('./holidays').deliverToPayers(), 6 * ONE_MINUTE);
  every('holiday letters', ONE_HOUR, () => require('./holiday-mail').runHolidayMail(), 8 * ONE_MINUTE);
  every('media drops', 2 * ONE_MINUTE, () => require('./drops').runDrops(), 5 * ONE_MINUTE);

  // Daily admin digest — checks hourly, sends at 9:00 UTC
  startDigestWorker();
}

module.exports = { startScheduler, RENEWAL_REMINDER_SQL, runWelcomeEmailSeries, runLetters };
