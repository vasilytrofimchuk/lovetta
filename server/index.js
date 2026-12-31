if (process.env.NODE_ENV !== 'test') {
  try {
    if (typeof process.loadEnvFile === 'function') {
      process.loadEnvFile('.env');
    }
  } catch {}
}

// Sentry must initialize before other imports
const Sentry = require('@sentry/node');
const SENTRY_ENABLED = Boolean(process.env.SENTRY_DSN)
  && (process.env.NODE_ENV === 'production' || process.env.SENTRY_ENABLE_NON_PROD === 'true');
if (SENTRY_ENABLED) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV || 'development',
    tracesSampleRate: 0.1,
  });
  console.log('[lovetta] Sentry initialized');
}

const express = require('express');
const crypto = require('crypto');
const cookieParser = require('cookie-parser');
const path = require('path');
const fs = require('fs');
const { migrate } = require('./src/migrate');
const trackingApi = require('./src/tracking-api');

const adminApi = require('./src/admin-api');
const authApi = require('./src/auth-api');
const billingApi = require('./src/billing-api');
const companionApi = require('./src/companion-api');
const chatApi = require('./src/chat-api');
const ttsApi = require('./src/tts-api');
const userApi = require('./src/user-api');
const referralApi = require('./src/referral-api');
const supportApi = require('./src/support-api');

const app = express();
const PORT = process.env.PORT || 3900;
app.set('trust proxy', 1);

function getAudioExtension(contentType = '') {
  const lower = String(contentType).toLowerCase();
  if (lower.includes('wav')) return 'wav';
  if (lower.includes('aac')) return 'aac';
  if (lower.includes('m4a')) return 'm4a';
  if (lower.includes('mp4')) return 'mp4';
  if (lower.includes('mp3') || lower.includes('mpeg')) return 'mp3';
  return 'webm';
}

// Allow Capacitor native app origin
app.use((req, res, next) => {
  const origin = req.headers.origin || '';
  if (origin === 'capacitor://localhost' || origin === 'http://localhost') {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
  }
  next();
});

// Card payments are off (2026-11-04): the old card-payment webhook only answers that it is gone.
app.post('/api/webhooks/stripe', (_req, res) => res.status(410).json({ error: 'Card payments are not available' }));

// RevenueCat webhook for iOS in-app purchases
app.post('/api/webhooks/revenuecat', express.json(), async (req, res) => {
  try {
    const { handleRevenueCatWebhook } = require('./src/billing');
    const authHeader = req.headers['authorization'];
    await handleRevenueCatWebhook(req.body, authHeader);
    res.json({ received: true });
  } catch (err) {
    console.error('[revenuecat-webhook]', err.message);
    res.status(400).json({ error: err.message });
  }
});

// STT needs raw body — mount before express.json()
app.post('/api/chat/stt',
  express.raw({ type: ['audio/*', 'application/octet-stream'], limit: '10mb' }),
  async (req, res) => {
    try {
      const { authenticate } = require('./src/auth-middleware');
      await new Promise((resolve, reject) => authenticate(req, res, (err) => err ? reject(err) : resolve()));
      // Voice input is an AI call: the same paywall as a message (card #538). This is the live STT route —
      // the one in tts-api.js is never reached, express.raw here answers first.
      const { paidFeatureAccess } = require('./src/access-gate');
      const gate = await paidFeatureAccess(req.userId, 'stt');
      if (gate.blocked) return res.status(403).json({ error: 'Subscribe to talk to her by voice', code: gate.code });
      const bodyLen = req.body ? req.body.length : 0;
      console.log(`[stt] Received ${bodyLen} bytes, content-type: ${req.headers['content-type']}`);
      if (!req.body || bodyLen < 500) {
        return res.status(400).json({ error: 'Recording too short', received: bodyLen });
      }
      const { transcribeSpeech } = require('./src/ai');
      const ct = req.headers['content-type'] || 'audio/webm';
      const ext = getAudioExtension(ct);
      const { text, durationSec, costUsd } = await transcribeSpeech(req.body, `voice.${ext}`);
      res.json({ text });
      // Count its cost like every AI call, so it shows in the admin and the free caps (card #538: it was not counted).
      require('./src/consumption').trackConsumption({
        userId: req.userId, provider: 'openai', model: 'gpt-4o-mini-transcribe', callType: 'stt', costUsd,
        metadata: { chars: (text || '').length, audioBytes: bodyLen, durationSec },
      }).catch((e) => console.warn('[stt] consumption tracking failed:', e.message));
    } catch (err) {
      console.error('[stt] error:', err.message);
      if (!res.headersSent) res.status(400).json({ error: 'Could not transcribe audio' });
    }
  }
);

// Inbound mail carries whole letters (HTML, attachments) — the default 100 KB lost them with a 413.
app.use('/api/inbound', express.json({ limit: '25mb' }));
app.use(express.json());
app.use(cookieParser());
app.use(require('./src/app-links'));
// The web app is for the iOS app only (2026-11-04): browsers get the App Store page instead.
app.use(require('./src/app-only')({ appStoreUrl: 'https://apps.apple.com/app/id6760726614', playStoreUrl: 'https://play.google.com/store/apps/details?id=ai.lovetta.app' }));
app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'] }));

// API routes
app.use('/api', trackingApi);

const { voiceFile, mediaFile } = require('./src/stored-file');
app.get(/^\/api\/voice-file\/(.+)$/, voiceFile);
app.get(/^\/api\/media-file\/(.+)$/, mediaFile);
app.use('/api/auth', authApi);
app.use('/api/billing', billingApi);
app.use('/api/admin', adminApi);
app.use('/api/companions', companionApi);
app.use('/api/chat', chatApi);
app.use('/api/chat', ttsApi);
app.use('/api/user', userApi);
app.use('/api/referral', referralApi);
app.use('/api/support', supportApi);

// -- Public app config (feature flags for frontend) --
const { getMediaEnabled, getVideoEnabled, getAvatarFilterSettings } = require('./src/content-levels');
app.get('/api/app-config', async (_req, res) => {
  // The Android app asks for notifications only when the server can send them.
  const androidPush = require('./src/push-fcm').fcmConfigured();
  try {
    const [mediaEnabled, videoEnabled, avatarFilters, subscriptionRequired] = await Promise.all([
      getMediaEnabled(),
      getVideoEnabled(),
      getAvatarFilterSettings(),
      require('./src/consumption').subscriptionRequired(),
    ]);
    res.json({ androidPush, subscriptionRequired, mediaEnabled, videoEnabled, avatarAgeFilter: avatarFilters.ageFilter, avatarSkinFilter: avatarFilters.skinFilter });
  } catch (err) {
    console.error('[app-config] error:', err.message);
    res.json({ mediaEnabled: true, videoEnabled: false, avatarAgeFilter: false, avatarSkinFilter: false });
  }
});

// -- Email unsubscribe --
// GET is the link in the letter; POST is the mail app's own button (List-Unsubscribe-Post, RFC 8058).
async function unsubscribe(req, res) {
  const { uid, token } = req.query;
  const { generateUnsubscribeToken } = require('./src/email');
  const { getPool } = require('./src/db');
  const SITE_URL = process.env.SITE_URL || 'http://localhost:3900';

  if (!uid || !token || token !== generateUnsubscribeToken(uid)) {
    return res.status(400).send('<p style="font-family:sans-serif">Invalid unsubscribe link.</p>');
  }

  try {
    const pool = getPool();
    await pool.query('UPDATE users SET marketing_unsubscribed = true WHERE id = $1', [uid]);
    if (req.method === 'POST') return res.status(200).end();
    res.send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Unsubscribed</title></head><body style="font-family:sans-serif;max-width:480px;margin:80px auto;text-align:center;color:#333"><h2>Unsubscribed</h2><p style="color:#666">You won't receive marketing emails from Lovetta anymore.</p><a href="${SITE_URL}/my/" style="color:#d6336c">Back to app</a></body></html>`);
  } catch (err) {
    console.error('[unsubscribe] error:', err.message);
    res.status(500).send('<p style="font-family:sans-serif">Something went wrong. Please try again.</p>');
  }
}
app.get('/api/unsubscribe', unsubscribe);
app.post('/api/unsubscribe', unsubscribe);

// -- Support reply webhook (from tracker) --
app.post('/api/support-open', require('./src/support-open').supportOpen);
app.post('/api/support-reply-webhook', async (req, res) => {
  const token = (req.get('X-Tracker-Token') || '').trim();
  if (!token || token !== (process.env.TRACKER_TOKEN || '').trim()) return res.status(401).json({ error: 'Unauthorized' });
  const pool = require('./src/db').getPool();
  if (!pool) return res.status(503).json({ error: 'DB not configured' });
  try {
    const { chatId, content, sourceId } = req.body;
    if (!chatId || !content) return res.status(400).json({ error: 'chatId and content required' });
    const { rows: chats } = await pool.query('SELECT id, user_id FROM support_chats WHERE id = $1', [parseInt(chatId, 10)]);
    if (!chats.length) return res.status(404).json({ error: 'Chat not found' });
    await pool.query(`INSERT INTO support_messages (chat_id, content, sender_type) VALUES ($1, $2, 'admin')`, [parseInt(chatId, 10), content.trim()]);
    await pool.query(`UPDATE support_chats SET status = 'waiting', unread_by_admin = 0, unread_by_user = unread_by_user + 1, updated_at = NOW() WHERE id = $1`, [parseInt(chatId, 10)]);
    // Brings them back where they allowed notifications; a failure never loses the message
    const { sendPushNotification, brief } = require('./src/push');
    sendPushNotification(chats[0].user_id, { title: 'Lovetta team', body: brief(content, 140), url: '/my/support' })
      .catch((e) => console.warn('[support-webhook] push:', e.message));
    res.json({ ok: true });
  } catch (err) { console.error('[support-webhook] error:', err.message); res.status(500).json({ error: err.message }); }
});

// -- Resend inbound webhook --
const RESEND_INBOUND_SECRET = (process.env.RESEND_INBOUND_SECRET || '').trim();

app.post('/api/inbound', async (req, res) => {
  if (RESEND_INBOUND_SECRET) {
    const signature = req.get('svix-signature') || '';
    const timestamp = req.get('svix-timestamp') || '';
    const msgId = req.get('svix-id') || '';

    if (!signature || !timestamp) {
      return res.status(401).json({ error: 'Missing webhook signature' });
    }

    const timestampSec = parseInt(timestamp, 10);
    const nowSec = Math.floor(Date.now() / 1000);
    if (isNaN(timestampSec) || Math.abs(nowSec - timestampSec) > 300) {
      return res.status(401).json({ error: 'Webhook timestamp too old or invalid' });
    }

    const payload = JSON.stringify(req.body);
    const toSign = `${msgId}.${timestamp}.${payload}`;
    const expected = crypto
      .createHmac('sha256', Buffer.from(RESEND_INBOUND_SECRET.replace('whsec_', ''), 'base64'))
      .update(toSign)
      .digest('base64');

    const sigParts = signature.split(' ');
    const valid = sigParts.some(s => s.replace(/^v1,/, '') === expected);

    if (!valid) {
      return res.status(401).json({ error: 'Invalid webhook signature' });
    }
  }

  try {
    const body = req.body || {};
    const eventType = body.type;
    const payload = body.data || body;

    console.log(`[inbound] Webhook received: type=${eventType}, email_id=${payload.email_id || 'none'}`);

    if (eventType && eventType !== 'email.received') {
      return res.json({ ok: true });
    }

    let { from, to, cc, subject, text, html, headers } = payload;

    // Resend webhooks may not include body — fetch via API
    if (payload.email_id && (!text && !html)) {
      const RESEND_KEY = (process.env.RESEND_API_KEY || '').trim();
      if (RESEND_KEY) {
        try {
          const fetchRes = await fetch(`https://api.resend.com/emails/receiving/${payload.email_id}`, {
            headers: { Authorization: `Bearer ${RESEND_KEY}` },
          });
          if (fetchRes.ok) {
            const emailContent = await fetchRes.json();
            text = emailContent.text || text;
            html = emailContent.html || html;
            headers = emailContent.headers || headers;
            if (!from) from = emailContent.from;
            if (!to) to = emailContent.to;
            if (!subject) subject = emailContent.subject;
            console.log(`[inbound] Fetched content for ${payload.email_id}: subject="${subject}"`);
          }
        } catch (fetchErr) {
          console.warn(`[inbound] Error fetching email content: ${fetchErr.message}`);
        }
      }
    }

    // Route to admin inbox or companion reply
    const { ADMIN_EMAILS, COMPANION_EMAIL_DOMAINS, processAdminInbound, processCompanionReply } = require('./src/email');
    const recipientAddr = (Array.isArray(to) ? to[0] : to) || '';
    const recipientStr = typeof recipientAddr === 'object' ? (recipientAddr.address || recipientAddr.email || String(recipientAddr)) : String(recipientAddr);

    if (ADMIN_EMAILS.includes(recipientStr.toLowerCase())) {
      await processAdminInbound({ from, to: recipientStr, cc, subject, text, html, headers });
    } else if (COMPANION_EMAIL_DOMAINS.some((d) => recipientStr.toLowerCase().endsWith(`@${d}`))) {
      // Reply to a companion email — route to chat
      await processCompanionReply({ from, to: recipientStr, cc, subject, text, html, headers });
    }

    res.json({ ok: true });
  } catch (err) {
    console.error('[inbound] error:', err.message);
    res.json({ ok: true });
  }
});

// -- Resend outbound event webhook (bounces, complaints) --
const RESEND_EVENTS_SECRET = (process.env.RESEND_EVENTS_SECRET || '').trim();

app.post('/api/email-events', async (req, res) => {
  if (!RESEND_EVENTS_SECRET) {
    return res.status(503).json({ error: 'Webhook not configured' });
  }

  const signature = req.get('svix-signature') || '';
  const timestamp = req.get('svix-timestamp') || '';
  const msgId = req.get('svix-id') || '';

  if (!signature || !timestamp) {
    return res.status(401).json({ error: 'Missing webhook signature' });
  }

  const timestampSec = parseInt(timestamp, 10);
  const nowSec = Math.floor(Date.now() / 1000);
  if (isNaN(timestampSec) || Math.abs(nowSec - timestampSec) > 300) {
    return res.status(401).json({ error: 'Webhook timestamp too old or invalid' });
  }

  const payload = JSON.stringify(req.body);
  const toSign = `${msgId}.${timestamp}.${payload}`;
  const expected = crypto
    .createHmac('sha256', Buffer.from(RESEND_EVENTS_SECRET.replace('whsec_', ''), 'base64'))
    .update(toSign)
    .digest('base64');

  const sigParts = signature.split(' ');
  const valid = sigParts.some(s => s.replace(/^v1,/, '') === expected);

  if (!valid) {
    return res.status(401).json({ error: 'Invalid webhook signature' });
  }

  try {
    const { type, data } = req.body || {};

    // Hard bounces, complaints and suppressed sends switch the address off (#809).
    const bounceType = data?.bounce?.type || data?.bounce?.subType || '';
    const reason = type === 'email.complained' ? 'complaint'
      : type === 'email.suppressed' ? 'suppressed'
      : type === 'email.bounced' && !/transient|soft/i.test(bounceType) ? 'bounced'
      : type === 'email.failed' && /suppress/i.test(JSON.stringify(data || {})) ? 'suppressed'
      : null;
    if (reason) {
      const { markEmailUndeliverable } = require('./src/email');
      const recipients = Array.isArray(data?.to) ? data.to : [data?.to];
      for (const recipient of recipients.filter(Boolean)) {
        await markEmailUndeliverable(recipient, reason);
        console.log(`[email-events] Disabled email for ${recipient}: ${type}`);
      }
    }

    res.json({ ok: true });
  } catch (err) {
    console.error('[email-events] error:', err.message);
    res.json({ ok: true });
  }
});

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'lovetta' });
});

// SPA fallback for /my/* — serve React app
const spaIndex = path.join(__dirname, '..', 'public', 'my', 'index.html');
// A file of an earlier release: 404, not the page — the app then reloads itself (web/src/lib/outdated.js).
app.get('/my/assets/*', (req, res) => res.set('Cache-Control', 'no-store').status(404).end());
app.get('/my/*', (req, res) => {
  if (fs.existsSync(spaIndex)) {
    res.sendFile(spaIndex);
  } else {
    res.status(404).send('App not built yet. Run: npm run build');
  }
});

// Sentry error handler (must be after all routes)
if (SENTRY_ENABLED) {
  Sentry.setupExpressErrorHandler(app);
}

// Start
// Retry-on-transient-error wrapper for migrate(). Heroku Postgres essential
// plans occasionally drop the first connection; that should never be fatal.
// (Earlier rev had `await migrateWithRetry()` recursing into itself instead
// of calling migrate() — fixed.)
async function migrateWithRetry(maxAttempts = 5) {
  let lastErr;
  for (let i = 1; i <= maxAttempts; i++) {
    try {
      await migrate();
      return;
    } catch (err) {
      lastErr = err;
      const msg = err?.message || String(err);
      const transient = /timeout|ECONNRESET|terminated|ETIMEDOUT|ENETUNREACH|connection|reset/i.test(msg);
      console.error(`[lovetta] migrate attempt ${i}/${maxAttempts} failed: ${msg}`);
      if (!transient || i === maxAttempts) break;
      await new Promise(r => setTimeout(r, 1500 * i)); // 1.5s, 3s, 4.5s, 6s
    }
  }
  // Migration is idempotent and has likely already run on a previous deploy.
  // Don't block the web server from coming up — log and continue.
  console.error('[lovetta] migrate failed after retries — booting anyway. Last error:', lastErr?.message);
}

async function start() {
  await migrateWithRetry();

  app.listen(PORT, () => {
    console.log(`[lovetta] Server running on port ${PORT}`);
    require('./src/scheduler').startScheduler();
    chatApi.resumePendingMedia(require('./src/db').getPool()).catch((err) => console.warn('[media-bg] resume failed:', err.message));

  });
}

start().catch(err => {
  console.error('[lovetta] Failed to start:', err);
  process.exit(1);
});

module.exports = app;
