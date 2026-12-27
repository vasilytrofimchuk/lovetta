/**
 * Billing API — subscription management, tips, billing portal.
 */

const { Router } = require('express');
const { getPool } = require('./db');
const { authenticate } = require('./auth-middleware');
const {
  createIosTipIntent,
  getIosTipIntent,
  isIosTipThankYouReady,
  getPaymentProvider,
  getUserSubscription,
  isSubscriptionActive,
  syncRevenueCatSubscription,
  TIP_AMOUNTS,
} = require('./billing');
const { isHardPaywalled } = require('./consumption');

const router = Router();

// -- GET /api/billing/status ------------------------------
router.get('/status', authenticate, async (req, res) => {
  try {
    const sub = await getUserSubscription(req.userId);
    const active = isSubscriptionActive(sub);
    // Whether this user has any free access at all — independent of whether
    // they are subscribed, so it stays meaningful (and testable) on its own.
    // False + !hasSubscription is what makes the client show a non-dismissable
    // paywall. True for grandfathered users (created before the cutover) and
    // whenever the hard paywall is switched off in admin.
    const freeTierAvailable = !(await isHardPaywalled(req.userId));

    res.json({
      hasSubscription: active,
      freeTierAvailable,
      // The «taste» half of the test: his messages left in her chat before the paywall (#1772).
      taste: active || freeTierAvailable ? null : await require('./taste').tasteLeft(getPool(), req.userId),
      // He may choose his girl before paying (#1863): 'first' — not chosen yet, 'again' — may change.
      pickGirl: active || freeTierAvailable ? null : await require('./free-pick').pickGirl(getPool(), req.userId),
      plan: sub?.plan || null,
      status: sub?.status || null,
      paymentProvider: getPaymentProvider(sub),
      currentPeriodEnd: sub?.current_period_end || null,
      trialEndsAt: sub?.trial_ends_at || null,
      stripeCustomerId: sub?.stripe_customer_id || null,
    });
  } catch (err) {
    console.error('[billing] status error:', err.message);
    res.status(500).json({ error: 'Failed to load billing status' });
  }
});

// -- GET /api/billing/leaving-summary --------------------
// What stays with her, shown before the store's subscription page (#1478): the girl he talks
// to most, how long, how much was said and what she remembers. Facts only.
router.get('/leaving-summary', authenticate, async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({ girl: null });
  try {
    const { rows: [girl] } = await pool.query(
      `SELECT uc.name, uc.avatar_url, c.created_at AS since,
              (SELECT COUNT(*)::int FROM messages m WHERE m.conversation_id = c.id) AS messages,
              (SELECT COUNT(*)::int FROM companion_memories cm WHERE cm.conversation_id = c.id) AS memories
         FROM conversations c
         JOIN user_companions uc ON uc.id = c.companion_id AND uc.is_active = TRUE
        WHERE c.user_id = $1
        ORDER BY (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) DESC, c.created_at
        LIMIT 1`,
      [req.userId]
    );
    if (!girl) return res.json({ girl: null });
    res.json({
      girl: {
        name: girl.name,
        avatarUrl: girl.avatar_url,
        messages: girl.messages,
        memories: girl.memories,
        days: Math.max(1, Math.ceil((Date.now() - new Date(girl.since).getTime()) / 86400000)),
      },
    });
  } catch (err) {
    console.error('[billing] leaving-summary error:', err.message);
    res.json({ girl: null });
  }
});

// -- GET /api/billing/paywall-preview --------------------
// What the paywall shows about HER (#809): the girl this user picked or was given — or, if they
// have none yet, the welcome-flow girl — with her video loop, a voice demo and a first line
// addressed to him. No chat, nothing free: just who is waiting behind the paywall.
function firstName(displayName) {
  const w = String(displayName || '').trim().split(/\s+/)[0] || '';
  return /^[\p{L}][\p{L}'-]{1,19}$/u.test(w) ? w.charAt(0).toUpperCase() + w.slice(1) : '';
}

router.get('/paywall-preview', authenticate, async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({ girl: null });
  try {
    const { rows: [user] } = await pool.query('SELECT display_name FROM users WHERE id = $1', [req.userId]);
    const name = firstName(user?.display_name);
    const { rows: own } = await pool.query(
      `SELECT uc.id, uc.name, uc.age, uc.avatar_url, uc.video_url,
              COALESCE(t.demo_audio_url, tv.demo_audio_url) AS demo_audio_url,
              t.tagline,
              (SELECT COUNT(*)::int FROM messages m JOIN conversations c ON c.id = m.conversation_id
                WHERE c.companion_id = uc.id AND m.role = 'user') AS user_messages
         FROM user_companions uc
         LEFT JOIN companion_templates t ON t.id = uc.template_id
         LEFT JOIN LATERAL (
           SELECT demo_audio_url FROM companion_templates
            WHERE voice_id = uc.voice_id AND demo_audio_url IS NOT NULL ORDER BY sort_order, id LIMIT 1
         ) tv ON TRUE
        WHERE uc.user_id = $1 AND uc.is_active = TRUE
        ORDER BY ($2::uuid IS NOT NULL AND uc.id = $2::uuid) DESC, uc.created_at DESC
        LIMIT 1`,
      [req.userId, /^[0-9a-f-]{36}$/i.test(String(req.query.companionId || '')) ? req.query.companionId : null]
    );
    let girl = own[0] ? { ...own[0], isOwn: true } : null;
    if (!girl) {
      const { rows: tpl } = await pool.query(
        `SELECT NULL AS id, name, age, avatar_url, video_url, demo_audio_url, tagline, 0 AS user_messages
           FROM companion_templates
          WHERE is_active = TRUE
          ORDER BY (name = COALESCE((SELECT value #>> '{}' FROM app_settings WHERE key = 'welcome_flow_B_template_name'), 'Lily')) DESC,
                   sort_order, id
          LIMIT 1`
      );
      girl = tpl[0] ? { ...tpl[0], isOwn: false } : null;
    }
    if (!girl) return res.json({ girl: null });
    // In a holiday week the screen shows the picture she dressed up for (#1530).
    const festive = await require('./holidays').holidayPicture(pool, girl.avatar_url).catch(() => null);
    if (festive) girl = { ...girl, avatar_url: festive.media_url, video_url: null };
    if (girl) await require('./media-gate').withoutFailedVideos(pool, [girl]);
    const you = name ? `, ${name}` : '';
    const line = festive
      ? { context: 'twirls in her holiday outfit', text: `I got dressed up for the holidays${you}… and I saved the first photo for you.` }
      : girl.user_messages > 0
      ? { context: 'bites her lip, phone in hand', text: `I missed you${you}… I still want to hear the rest of your story.` }
      : { context: 'glances up, half-smiling', text: `I've been waiting for you${you}… I have so much I want to tell you.` };
    res.json({
      girl: {
        id: girl.id, name: girl.name, age: girl.age, tagline: girl.tagline || null,
        avatarUrl: girl.avatar_url || null, videoUrl: girl.video_url || null,
        voiceUrl: girl.demo_audio_url || null, isOwn: girl.isOwn,
        line: line.text, lineContext: line.context,
      },
      userName: name || null,
    });
  } catch (err) {
    console.error('[billing] paywall preview error:', err.message);
    res.json({ girl: null });
  }
});

// -- POST /api/billing/ios/sync ---------------------------
// Ask RevenueCat directly whether this user owns an active subscription and
// record it, instead of waiting for the webhook. The client calls this right
// after a purchase or restore so unlocking never depends on webhook delivery —
// the race that App Review lost in the sandbox (2.1(b), 1.1 build 8).
router.post('/ios/sync', authenticate, async (req, res) => {
  try {
    await syncRevenueCatSubscription(req.userId);
    const sub = await getUserSubscription(req.userId);
    const active = isSubscriptionActive(sub);
    res.json({
      hasSubscription: active,
      freeTierAvailable: !(await isHardPaywalled(req.userId)),
      plan: sub?.plan || null,
      status: sub?.status || null,
      paymentProvider: getPaymentProvider(sub),
      currentPeriodEnd: sub?.current_period_end || null,
    });
  } catch (err) {
    console.error('[billing] ios sync error:', err.message);
    res.status(500).json({ error: 'Failed to sync subscription' });
  }
});

// -- POST /api/billing/ios/tip-intents --------------------
router.post('/ios/tip-intents', authenticate, async (req, res) => {
  try {
    const { productId, amount, companionId } = req.body || {};
    const amountCents = parseInt(amount, 10);

    if (!productId || typeof productId !== 'string') {
      return res.status(400).json({ error: 'Missing RevenueCat productId' });
    }
    if (!TIP_AMOUNTS.includes(amountCents)) {
      return res.status(400).json({ error: `Invalid amount. Use: ${TIP_AMOUNTS.join(', ')} (in cents)` });
    }

    const pool = getPool();
    if (!pool) return res.status(500).json({ error: 'Database not available' });

    if (companionId) {
      const { rows } = await pool.query(
        'SELECT id FROM user_companions WHERE id = $1 AND user_id = $2',
        [companionId, req.userId]
      );
      if (rows.length === 0) {
        return res.status(404).json({ error: 'Companion not found' });
      }
    }

    const intent = await createIosTipIntent(req.userId, {
      productId: productId.trim(),
      amount: amountCents,
      companionId: companionId || null,
    });

    res.json({
      intentId: intent.id,
      status: intent.status,
      expiresAt: intent.expires_at,
    });
  } catch (err) {
    console.error('[billing] ios tip intent create error:', err.message);
    res.status(500).json({ error: 'Failed to create iOS tip intent' });
  }
});

// -- GET /api/billing/ios/tip-intents/:id -----------------
router.get('/ios/tip-intents/:id', authenticate, async (req, res) => {
  try {
    const intent = await getIosTipIntent(req.userId, req.params.id);
    if (!intent) {
      return res.status(404).json({ error: 'Tip intent not found' });
    }

    const thankYouReady = await isIosTipThankYouReady(req.userId, intent);

    res.json({
      intentId: intent.id,
      status: intent.status,
      companionId: intent.companion_id,
      amount: intent.amount,
      completedAt: intent.completed_at,
      expiresAt: intent.expires_at,
      tipId: intent.tip_id || null,
      thankYouReady,
    });
  } catch (err) {
    console.error('[billing] ios tip intent status error:', err.message);
    res.status(500).json({ error: 'Failed to load iOS tip intent' });
  }
});

// -- Card payments are off (owner decision 2026-11-04) --
// Subscriptions and in-app extras are sold only through App Store purchases in the iOS app.
// These were the card-checkout endpoints; they now refuse instead of creating a session.
const APP_STORE_URL = 'https://apps.apple.com/app/id6760726614';
const PLAY_STORE_URL = 'https://play.google.com/store/apps/details?id=ai.lovetta.app';
router.post(['/portal', '/subscribe', '/tip'], (_req, res) => {
  res.status(410).json({ error: 'Card payments are not available. Subscriptions are available in the app for iPhone and Android.', appStoreUrl: APP_STORE_URL, playStoreUrl: PLAY_STORE_URL });
});

module.exports = router;
