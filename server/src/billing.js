/**
 * Billing — App Store and Google Play subscriptions and purchases (RevenueCat). Card payments are off since 2026-11-04.
 * Plans: monthly ($19.99), yearly ($99.99). No free trial since 30.08.2026.
 * Tips: $9.99, $19.99, $49.99, $99.99 (one-time payments).
 */

const { getPool } = require('./db');
const { resetTipCounter, invalidateThresholdCache } = require('./consumption');
const { firePayPostback } = require('./trafficstars');
const { logEvent } = require('./events');
const { autoProvisionFirstCompanion } = require('./onboarding');
const { alertBilling } = require('./billing-guard');
const { enqueueTouch, cancelPendingTouches, CANCEL_TOUCH_DELAY_HOURS } = require('./retention');
const EXPIRED_TOUCH_DELAY_HOURS = 24;

const SITE_URL = (process.env.SITE_URL || 'http://localhost:3900').trim();

const TIP_AMOUNTS = [999, 1999, 4999, 9999]; // cents
const IOS_TIP_INTENT_LIFETIME_MINUTES = 30;

/*
 * Store products (same ids in the App Store and Google Play; see web/src/lib/revenuecat.js).
 * Google Play subscriptions arrive from RevenueCat as "<subscriptionId>:<basePlanId>"
 * (e.g. "lovetta_yearly:yearly"); storeProductId() reduces both forms to the base id.
 */
const SUBSCRIPTION_PRODUCTS = { lovetta_monthly: 'monthly', lovetta_yearly: 'yearly' };
const TIP_PRODUCT_CENTS = {
  lovetta_tip_999: 999,
  lovetta_tip_1999: 1999,
  lovetta_tip_4999: 4999,
  lovetta_tip_9999: 9999,
};

function storeProductId(productId) {
  return String(productId || '').trim().split(':')[0];
}

function planForProduct(productId) {
  const id = storeProductId(productId);
  if (SUBSCRIPTION_PRODUCTS[id]) return SUBSCRIPTION_PRODUCTS[id];
  const full = String(productId || '');
  return (full.includes('yearly') || full.includes('annual')) ? 'yearly' : 'monthly';
}

/** RevenueCat event.store → our tracker source label. */
function storeSource(store) {
  return store === 'PLAY_STORE' ? 'android' : 'ios';
}

async function markRecentValuePromptsConverted(pool, userId) {
  if (!pool || !userId) return;
  try {
    await pool.query(
      `UPDATE value_prompt_events
       SET converted_at = COALESCE(converted_at, NOW())
       WHERE user_id = $1
         AND converted_at IS NULL
         AND created_at > NOW() - INTERVAL '14 days'`,
      [userId]
    );
  } catch (err) {
    console.warn('[billing] value prompt conversion update failed:', err.message);
  }
}

// -- Checkout sessions ------------------------------------

function getPaymentProvider(sub) {
  if (!sub) return null;
  if (sub.payment_provider) return sub.payment_provider;
  if (sub.stripe_customer_id || sub.stripe_subscription_id) return 'stripe';
  return null;
}

async function createIosTipIntent(userId, { productId, amount, companionId = null }) {
  const pool = getPool();
  if (!pool) throw new Error('Database not available');

  await pool.query(
    `UPDATE ios_tip_intents
        SET status = 'expired', updated_at = NOW()
      WHERE user_id = $1
        AND status = 'pending'
        AND expires_at <= NOW()`,
    [userId]
  );

  const { rows } = await pool.query(
    `INSERT INTO ios_tip_intents (
        user_id, companion_id, product_id, amount, expires_at
      ) VALUES (
        $1, $2, $3, $4, NOW() + ($5 || ' minutes')::interval
      )
      RETURNING id, user_id, companion_id, product_id, amount, status, expires_at, created_at, completed_at`,
    [userId, companionId, productId, amount, String(IOS_TIP_INTENT_LIFETIME_MINUTES)]
  );

  return rows[0] || null;
}

async function getIosTipIntent(userId, intentId) {
  const pool = getPool();
  if (!pool) throw new Error('Database not available');

  await pool.query(
    `UPDATE ios_tip_intents
        SET status = 'expired', updated_at = NOW()
      WHERE id = $1
        AND user_id = $2
        AND status = 'pending'
        AND expires_at <= NOW()`,
    [intentId, userId]
  );

  const { rows } = await pool.query(
    `SELECT id, user_id, companion_id, product_id, amount, status, expires_at, created_at, completed_at, tip_id
       FROM ios_tip_intents
      WHERE id = $1 AND user_id = $2`,
    [intentId, userId]
  );
  return rows[0] || null;
}

async function isIosTipThankYouReady(userId, intent) {
  if (!intent || intent.status !== 'completed') return false;
  if (!intent.companion_id) return true;
  if (!intent.completed_at) return false;

  const pool = getPool();
  if (!pool) throw new Error('Database not available');

  const { rows } = await pool.query(
    `SELECT EXISTS (
        SELECT 1
          FROM conversations c
          JOIN messages m ON m.conversation_id = c.id
         WHERE c.user_id = $1
           AND c.companion_id = $2
           AND m.role = 'assistant'
           AND m.created_at >= $3
      ) AS ready`,
    [userId, intent.companion_id, intent.completed_at]
  );

  return rows[0]?.ready === true;
}

async function findPendingIosTipIntent(client, userId, productId) {
  const { rows } = await client.query(
    `SELECT id, companion_id, amount
       FROM ios_tip_intents
      WHERE user_id = $1
        AND product_id = $2
        AND status = 'pending'
        AND expires_at > NOW()
      ORDER BY created_at DESC
      LIMIT 1
      FOR UPDATE`,
    [userId, productId]
  );
  return rows[0] || null;
}

async function completeIosTipIntent(client, intentId, { revenuecatEventId, tipId }) {
  await client.query(
    `UPDATE ios_tip_intents
        SET status = 'completed',
            revenuecat_event_id = $2,
            tip_id = $3,
            completed_at = NOW(),
            updated_at = NOW()
      WHERE id = $1`,
    [intentId, revenuecatEventId, tipId]
  );
}

/** RevenueCat event.store → our store label (subscriptions.store / billing_events.store). */
function storeLabel(store) {
  const s = String(store || '').toUpperCase();
  if (s === 'APP_STORE' || s === 'MAC_APP_STORE') return 'app_store';
  if (s === 'PLAY_STORE') return 'play_store';
  if (s === 'STRIPE' || s === 'RC_BILLING') return 'stripe';
  if (s === 'PROMOTIONAL') return 'promotional';
  return s ? s.toLowerCase() : null;
}

function numOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function msToDate(ms) {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? new Date(n) : null;
}

/**
 * Record a RevenueCat event once (dedup by event id) with everything we need for money
 * metrics: who, which store and product, sandbox or not, price in USD and in the buyer's
 * currency, the store's take-home share, country, cancel reason. Returns false for a duplicate.
 */
async function markRevenueCatEventProcessed(pool, eventId, eventType, event = {}) {
  if (!eventId) return true;
  const productId = event.product_id || null;
  const isSub = productId && !TIP_PRODUCT_CENTS[storeProductId(productId)];
  const userId = /^[0-9a-f-]{36}$/i.test(String(event.app_user_id || '')) ? event.app_user_id : null;
  const { rowCount } = await pool.query(
    `INSERT INTO billing_events (
        event_id, event_type, user_id, store, product_id, plan, period_type, environment,
        price_usd, currency, price_local, takehome_pct, country, cancel_reason, renewal_number, event_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
      ON CONFLICT (event_id) DO UPDATE SET processed_at = billing_events.processed_at
        WHERE billing_events.applied_at IS NULL`,
    [
      `rc:${eventId}`, `revenuecat:${eventType}`, userId,
      storeLabel(event.store), productId ? storeProductId(productId) : null,
      productId ? (isSub ? planForProduct(productId) : 'tip') : null,
      event.period_type || null,
      event.environment ? String(event.environment).toLowerCase() : null,
      numOrNull(event.price), event.currency || null, numOrNull(event.price_in_purchased_currency),
      numOrNull(event.takehome_percentage), event.country_code || null,
      event.cancel_reason || event.expiration_reason || null,
      Number.isInteger(event.renewal_number) ? event.renewal_number : null,
      msToDate(event.purchased_at_ms) || msToDate(event.event_timestamp_ms) || new Date(),
    ]
  );
  return rowCount > 0;
}

async function getLatestRevenueCatSubscription(pool, userId) {
  const { rows } = await pool.query(
    `SELECT *
       FROM subscriptions
      WHERE user_id = $1 AND payment_provider = 'revenuecat'
      ORDER BY updated_at DESC, created_at DESC
      LIMIT 1`,
    [userId]
  );
  return rows[0] || null;
}

async function upsertRevenueCatSubscription(pool, {
  userId, plan, status = 'active', subscriberId = null, expiresAt = null,
  store = null, productId = null, purchasedAt = null, cancelledAt = null,
}) {
  const existing = await getLatestRevenueCatSubscription(pool, userId);
  const product = productId ? storeProductId(productId) : null;

  if (existing) {
    const { rows } = await pool.query(
      `UPDATE subscriptions
          SET plan = $2,
              status = $3,
              payment_provider = 'revenuecat',
              revenuecat_id = COALESCE($4, revenuecat_id),
              current_period_end = COALESCE($5, current_period_end),
              store = COALESCE($6, store),
              product_id = COALESCE($7, product_id),
              purchased_at = COALESCE($8, purchased_at),
              cancelled_at = COALESCE($9, cancelled_at),
              updated_at = NOW()
        WHERE id = $1
        RETURNING *`,
      [existing.id, plan, status, subscriberId, expiresAt, store, product, purchasedAt, cancelledAt]
    );
    return rows[0] || existing;
  }

  const { rows } = await pool.query(
    `INSERT INTO subscriptions (
        user_id, plan, status, payment_provider, revenuecat_id, current_period_end,
        store, product_id, purchased_at, cancelled_at, updated_at
      ) VALUES (
        $1, $2, $3, 'revenuecat', $4, $5, $6, $7, COALESCE($8, NOW()), $9, NOW()
      )
      RETURNING *`,
    [userId, plan, status, subscriberId, expiresAt, store, product, purchasedAt, cancelledAt]
  );
  // A new payer must never land on an empty home, whatever way he signed up (#1465).
  await ensureCompanionForPayer(pool, userId);
  if (status !== 'canceled') await greetNewPayer(pool, userId);
  return rows[0] || null;
}

async function ensureCompanionForPayer(pool, userId) {
  const { rows } = await pool.query('SELECT 1 FROM user_companions WHERE user_id = $1 LIMIT 1', [userId]);
  if (!rows.length) await autoProvisionFirstCompanion(userId, pool, { force: true });
}

// Her first words right after he pays (#1476): once per person, fixed text so nothing is invented.
const PAID_WELCOME = "You're here… I'm really glad you stayed. What do you feel like tonight — a story, a photo, or just talking? And tomorrow I'll write to you first.";

async function greetNewPayer(pool, userId) {
  try {
    const { rows: once } = await pool.query(
      `INSERT INTO retention_touches (user_id, kind, ref, status, sent_at) VALUES ($1, 'paid_welcome', 'first', 'sent', NOW())
       ON CONFLICT (user_id, kind, ref) DO NOTHING RETURNING id`, [userId]);
    if (!once.length) return;
    const { rows: [chat] } = await pool.query(
      `SELECT c.id FROM conversations c JOIN user_companions uc ON uc.id = c.companion_id AND uc.is_active = TRUE
        WHERE c.user_id = $1 ORDER BY c.last_message_at DESC NULLS LAST LIMIT 1`, [userId]);
    if (!chat) return;
    await pool.query(
      `INSERT INTO messages (conversation_id, role, content, context_text) VALUES ($1, 'assistant', $2, 'smiles, happy to see you')`,
      [chat.id, PAID_WELCOME]);
    await pool.query('UPDATE conversations SET last_message_at = NOW() WHERE id = $1', [chat.id]);
  } catch (err) {
    console.warn('[billing] paid welcome failed:', err.message);
  }
}

// -- Tip reward image prompts (varied scenes for reward images) ---
// wear — the kind of clothes (wardrobe.js), used only where it is allowed; none means everyday clothes.

const REWARD_PROMPTS = [
  { prompt: 'woman in elegant lingerie posing on a luxurious bed, soft warm lighting, intimate atmosphere', tags: ['bedroom', 'lingerie', 'bed', 'seductive'], wear: 'lingerie' },
  { prompt: 'woman in a stylish bikini by a sparkling pool, golden hour sunlight, relaxed pose', tags: ['pool', 'bikini', 'outdoor'], wear: 'swim' },
  { prompt: 'woman taking a flirty mirror selfie in a fitted dress, playful expression', tags: ['mirror', 'selfie', 'dress', 'flirty'] },
  { prompt: 'woman in silk pajamas on a cozy couch, morning light, holding coffee mug, smiling', tags: ['couch', 'pajamas', 'morning', 'smile'] },
  { prompt: 'woman in a sleek evening dress at a rooftop bar, city lights behind, confident look', tags: ['bar', 'dress', 'evening', 'elegant'] },
  { prompt: 'woman in workout clothes at the gym, sporty and toned, energetic smile', tags: ['gym', 'sporty', 'smile'] },
  { prompt: 'woman in a towel after a bath, steamy bathroom, shy glance at camera', tags: ['bath', 'towel', 'shy'], wear: 'lingerie' },
  { prompt: 'woman lying on beach sand in a bikini, waves in background, sun-kissed skin', tags: ['beach', 'bikini', 'outdoor'], wear: 'swim' },
  { prompt: 'woman in oversized shirt in the kitchen, morning sunlight, cooking breakfast', tags: ['kitchen', 'shirt', 'morning', 'casual'], wear: 'short' },
  { prompt: 'woman in lace nightgown sitting by a window, moonlight, dreamy atmosphere', tags: ['nightgown', 'window', 'evening', 'seductive'], wear: 'lingerie' },
  { prompt: 'woman in sundress walking through a garden, flowers around, natural beauty', tags: ['garden', 'dress', 'outdoor', 'elegant'] },
  { prompt: 'woman in lingerie lying on bed, looking at camera, close-up, seductive smile', tags: ['bed', 'lingerie', 'closeup', 'seductive'], wear: 'lingerie' },
  { prompt: 'woman in casual outfit taking selfie in car, sunglasses, playful wink', tags: ['car', 'selfie', 'casual', 'playful'] },
  { prompt: 'woman in elegant swimsuit by infinity pool, sunset behind, glamorous', tags: ['pool', 'bikini', 'sunset', 'elegant'], wear: 'swim' },
  { prompt: 'woman stretching in bed wearing just a shirt, lazy morning, messy hair, cute', tags: ['bed', 'shirt', 'morning', 'lazy'], wear: 'short' },
  { prompt: 'woman in cocktail dress at a restaurant, candlelight, romantic setting', tags: ['restaurant', 'dress', 'evening', 'elegant'], wear: 'short' },
  { prompt: 'woman in sporty bikini at the beach, surfboard nearby, confident stance', tags: ['beach', 'bikini', 'sporty', 'confident'], wear: 'swim' },
  { prompt: 'woman in silk robe on bedroom balcony, city view, holding wine glass', tags: ['bedroom', 'elegant', 'evening'], wear: 'lingerie' },
  { prompt: 'woman in crop top and shorts, mirror selfie, flirty pose, bright room', tags: ['mirror', 'selfie', 'casual', 'flirty'], wear: 'short' },
  { prompt: 'woman in bubble bath, candles around, relaxed and playful expression', tags: ['bath', 'playful', 'seductive'], wear: 'lingerie' },
];

const REWARD_CAPTIONS = [
  { context: 'bites lip playfully', text: 'I took this just for you...' },
  { context: 'winks', text: 'Hope you like what you see...' },
  { context: 'strikes a pose', text: 'You deserve something special...' },
  { context: 'blows a kiss', text: 'A little thank-you gift from me...' },
  { context: 'smiles seductively', text: 'This one is all yours...' },
  { context: 'looks over shoulder', text: 'Thought you might enjoy this...' },
  { context: 'twirls hair', text: 'Just for my favorite person...' },
  { context: 'leans in close', text: 'Here\'s a little something extra...' },
];

function getRewardImageCount(amountCents) {
  if (amountCents >= 9999) return 4;
  if (amountCents >= 4999) return 3;
  if (amountCents >= 1999) return 2;
  if (amountCents >= 999)  return 1;
  return 0;
}

// -- Tip thank-you message (AI-generated in companion's voice) ---

async function insertTipThankYou(pool, userId, companionId, amountCents = 0) {
  // Get companion personality + avatar for image generation
  const { rows: companionRows } = await pool.query(
    'SELECT id, name, age, personality, backstory, communication_style, traits, avatar_url FROM user_companions WHERE id = $1 AND user_id = $2',
    [companionId, userId]
  );
  if (!companionRows[0]) return;
  const companion = companionRows[0];

  // Get or create conversation
  await pool.query(
    'INSERT INTO conversations (user_id, companion_id) VALUES ($1, $2) ON CONFLICT (user_id, companion_id) DO NOTHING',
    [userId, companionId]
  );
  const { rows: convRows } = await pool.query(
    'SELECT id FROM conversations WHERE user_id = $1 AND companion_id = $2',
    [userId, companionId]
  );
  if (!convRows[0]) return;
  const conversationId = convRows[0].id;

  // Generate thank-you in companion's voice via AI
  const { chatCompletion, getAISettings } = require('./ai');
  const aiSettings = await getAISettings();
  const tipModel = aiSettings.tip_thankyou_model || 'qwen/qwen3-235b-a22b-2507';
  const traits = Array.isArray(companion.traits) ? companion.traits.join(', ') : '';
  const familyNote = require('./chat-intelligence').familyRoleNote(companion, { platform: await require('./content-levels').platformForUser(userId, 'web') });
  const systemPrompt = `You are ${companion.name}, a ${companion.age}-year-old woman.

${companion.personality}

Communication style: ${companion.communication_style}
${traits ? 'Traits: ' + traits : ''}

Response format: Always start with a brief action or emotional context in *asterisks*, then your message.${familyNote}`;

  const moods = ['deeply emotional and grateful', 'flirty and teasing, promising a reward', 'over-the-top excited and playful', 'intimate and whispered, pulling him close', 'sassy and confident, impressed by his generosity', 'warm and loving, reflecting on how special he is'];
  const mood = moods[Math.floor(Math.random() * moods.length)];
  const fallbackMsg = "*eyes light up with genuine surprise* Oh my god, you're so sweet! That just made my whole day... you have no idea how much this means to me.";

  let msg;
  if (process.env.NODE_ENV === 'test') {
    msg = fallbackMsg;
  } else {
    try {
      const result = await chatCompletion(systemPrompt, [
        { role: 'user', content: `[The user just sent you a generous gift to support you. React in your own unique way. Be ${mood}. You MUST start with a brief action in *asterisks* like *throws arms around you* then your message. Write 2-3 sentences max. Thank him warmly in YOUR voice and style. Do NOT mention specific money amounts. Stay fully in character.]` },
      ], { model: tipModel });
      msg = require('./media-chat').parseMediaTags(result.content).cleanText || fallbackMsg;
    } catch (err) {
      console.warn('[billing] AI thank-you generation failed, using fallback:', err.message);
      msg = fallbackMsg;
    }
  }

  // Parse context text from asterisks
  const match = msg.match(/^\*([^*]+)\*/);
  const contextText = match ? match[1].trim() : null;
  const content = match ? msg.slice(match[0].length).trim() : msg;

  await pool.query(
    'INSERT INTO messages (conversation_id, role, content, context_text) VALUES ($1, $2, $3, $4)',
    [conversationId, 'assistant', content, contextText]
  );
  await pool.query(
    'UPDATE conversations SET last_message_at = NOW() WHERE id = $1',
    [conversationId]
  );

  // Generate reward images based on tip amount
  const imageCount = getRewardImageCount(amountCents);
  if (imageCount > 0 && companion.avatar_url) {
    try {
      await generateTipRewardImages(pool, userId, companionId, imageCount, conversationId, companion);
    } catch (err) {
      console.warn('[billing] tip reward images error:', err.message);
    }
  }
}

// -- Tip reward image generation ----------------------------------

async function generateTipRewardImages(pool, userId, companionId, count, conversationId, companion) {
  const { generateCharacterImage } = require('./ai');
  const { getPhotoLimit } = require('./content-levels');
  const { allows, fileFitsSql } = require('./wardrobe');
  const { rows: [owner] } = await pool.query('SELECT device_type FROM users WHERE id = $1', [userId]);
  const platform = require('./engagement').platformOfDevice(owner?.device_type);
  const limit = await getPhotoLimit(platform, userId);

  // Get all media_urls this user has already seen across ALL conversations
  const { rows: seenRows } = await pool.query(
    `SELECT DISTINCT m.media_url FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE c.user_id = $1 AND m.media_url IS NOT NULL`,
    [userId]
  );
  const seenUrls = new Set(seenRows.map(r => r.media_url));

  // Find unseen catalog images for same avatar (reuse without generation cost)
  const { rows: unseenCatalog } = await pool.query(
    `SELECT cm.media_url, cm.prompt, cm.holiday FROM companion_media cm
     JOIN user_companions uc_media ON uc_media.id = cm.companion_id
     JOIN user_companions uc_self  ON uc_self.avatar_url = uc_media.avatar_url
     WHERE uc_self.id = $1 AND cm.media_type = 'image'
       AND ${fileFitsSql('cm', limit)}
     ORDER BY RANDOM()`,
    [companionId]
  );
  const reusableUrls = [];
  for (const { media_url: url, ...row } of unseenCatalog) {
    if (reusableUrls.length >= count) break;
    if (require('./photo-request').fitsUnasked(row) && !seenUrls.has(url) && await require('./media-gate').passed(url, 'image', pool, limit)) reusableUrls.push(url);
  }

  // Use reusable images first, generate new for the rest
  const reusedCount = Math.min(reusableUrls.length, count);
  const generateCount = count - reusedCount;

  // Pick random prompts for new images to generate
  const shuffledPrompts = REWARD_PROMPTS.filter(p => allows(limit, p.wear || 'plain')).sort(() => Math.random() - 0.5);
  const promptsToUse = shuffledPrompts.slice(0, generateCount);

  // Insert reused image messages
  for (let i = 0; i < reusedCount; i++) {
    const caption = REWARD_CAPTIONS[Math.floor(Math.random() * REWARD_CAPTIONS.length)];
    await pool.query(
      `INSERT INTO messages (conversation_id, role, content, context_text, media_url, media_type)
       VALUES ($1, 'assistant', $2, $3, $4, 'image')`,
      [conversationId, caption.text, caption.context, reusableUrls[i]]
    );
  }

  // Generate new images in background (non-blocking)
  for (const rewardPrompt of promptsToUse) {
    const caption = REWARD_CAPTIONS[Math.floor(Math.random() * REWARD_CAPTIONS.length)];

    // Insert message with media_pending = TRUE
    const { rows: msgRows } = await pool.query(
      `INSERT INTO messages (conversation_id, role, content, context_text, media_pending, media_type)
       VALUES ($1, 'assistant', $2, $3, TRUE, 'image') RETURNING id`,
      [conversationId, caption.text, caption.context]
    );
    const messageId = msgRows[0].id;

    // Fire off background generation
    generateCharacterImage(companion.avatar_url, rewardPrompt.prompt, {
      userId,
      companionId: companion.id,
      platform,
    })
      .then(async (result) => {
        if (result.url) {
          await pool.query(
            `UPDATE messages SET media_url = $1, media_pending = FALSE WHERE id = $2`,
            [result.url, messageId]
          );
          // Catalog the image for future reuse
          await require('./library').addToLibrary(pool, {
            companionId: companion.id, url: result.url, type: 'image', prompt: rewardPrompt.prompt,
            tags: rewardPrompt.tags, cost: result.cost || 0, level: limit.level,
          });
          console.log(`[billing] tip reward image ready for message ${messageId}: ${result.url}`);
        } else {
          await pool.query(
            `UPDATE messages SET media_pending = FALSE WHERE id = $1`,
            [messageId]
          );
        }
      })
      .catch(async (err) => {
        console.error(`[billing] tip reward image failed for message ${messageId}:`, err.message);
        try {
          await pool.query(
            `UPDATE messages SET media_pending = FALSE WHERE id = $1`,
            [messageId]
          );
        } catch {}
      });
  }

  // Update conversation timestamp
  if (count > 0) {
    await pool.query(
      'UPDATE conversations SET last_message_at = NOW() WHERE id = $1',
      [conversationId]
    );
  }
}

// -- Referral commission tracking --------------------------

async function creditReferralCommission(pool, userId, sourceType, sourceId, paymentAmountCents) {
  if (!paymentAmountCents || paymentAmountCents <= 0) return;
  // Check if user was referred
  const { rows } = await pool.query('SELECT referred_by FROM users WHERE id = $1', [userId]);
  const referrerId = rows[0]?.referred_by;
  if (!referrerId) return;

  // Get commission percentage from settings
  const { rows: settingsRows } = await pool.query(
    "SELECT value FROM app_settings WHERE key = 'referral_commission_pct'"
  );
  const pct = parseInt(settingsRows[0]?.value, 10) || 30;
  const commissionAmount = Math.floor(paymentAmountCents * pct / 100);
  if (commissionAmount <= 0) return;

  await pool.query(
    `INSERT INTO referral_commissions (referrer_id, referred_id, source_type, source_id, payment_amount, commission_amount)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (source_type, source_id) DO NOTHING`,
    [referrerId, userId, sourceType, sourceId, paymentAmountCents, commissionAmount]
  );
  console.log(`[billing] Referral commission: referrer=${referrerId} from=${userId} type=${sourceType} amount=${commissionAmount}c`);
}

// -- Webhook handler --------------------------------------

// -- Subscription status ----------------------------------

async function getUserSubscription(userId) {
  const pool = getPool();
  if (!pool) return null;

  const { rows } = await pool.query(
    // A row that still gives access wins over a newer one that does not. A user can hold two:
    // a subscription granted by support (grantSubscription) beside a store one — and a store
    // webhook touching the expired row must not lock them out of the gift.
    `SELECT * FROM subscriptions WHERE user_id = $1
      ORDER BY (status IN ('active', 'canceling', 'trialing')
                AND (current_period_end IS NULL OR current_period_end > NOW())) DESC,
               updated_at DESC, created_at DESC
      LIMIT 1`,
    [userId]
  );
  return rows[0] || null;
}

/**
 * Give a user access for a number of months, on us — compensation decided by the owner in support.
 *
 * Its own row (payment_provider 'gift'), never an edit of a paid one: the store and Stripe
 * webhooks keep rewriting theirs, and a gift written into one would be undone by the next renewal
 * or cancellation event. A second grant extends the first from wherever it currently ends.
 */
async function grantSubscription(userId, { months, reason, grantedBy }) {
  const pool = getPool();
  if (!pool) throw new Error('No database');
  const n = parseInt(months, 10);
  if (!Number.isInteger(n) || n < 1 || n > 36) throw new Error('months must be 1..36');
  const why = String(reason || '').trim().slice(0, 500);
  if (!why) throw new Error('reason required');
  const { rows: users } = await pool.query('SELECT id FROM users WHERE id = $1 AND deleted_at IS NULL', [userId]);
  if (!users.length) throw new Error('user not found');

  const { rows: existing } = await pool.query(
    `SELECT id FROM subscriptions WHERE user_id = $1 AND payment_provider = 'gift' ORDER BY id DESC LIMIT 1`, [userId]
  );
  let sub;
  if (existing.length) {
    ({ rows: [sub] } = await pool.query(
      `UPDATE subscriptions
          SET status = 'active', updated_at = NOW(),
              current_period_end = GREATEST(COALESCE(current_period_end, NOW()), NOW()) + make_interval(months => $2)
        WHERE id = $1 RETURNING *`,
      [existing[0].id, n]
    ));
  } else {
    ({ rows: [sub] } = await pool.query(
      `INSERT INTO subscriptions (user_id, plan, status, payment_provider, current_period_end, updated_at)
       VALUES ($1, 'yearly', 'active', 'gift', NOW() + make_interval(months => $2), NOW()) RETURNING *`,
      [userId, n]
    ));
  }
  await pool.query(
    `INSERT INTO subscription_grants (user_id, subscription_id, months, reason, granted_by) VALUES ($1, $2, $3, $4, $5)`,
    [userId, sub.id, n, why, String(grantedBy || 'admin').slice(0, 80)]
  );
  return sub;
}

function isSubscriptionActive(sub) {
  // In development/test, always allow access for testing.
  // Set PAYWALL_ENFORCE=1 to evaluate subscriptions for real locally — needed
  // to exercise the hard paywall, which is otherwise invisible in dev.
  if (!process.env.PAYWALL_ENFORCE
    && (process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test')) return true;
  if (!sub) return false;
  if (sub.status !== 'active' && sub.status !== 'canceling' && sub.status !== 'trialing') return false;
  if (sub.current_period_end && new Date(sub.current_period_end) <= new Date()) return false;
  return true;
}

// -- RevenueCat webhook handler (iOS in-app purchases) ----

const REVENUECAT_WEBHOOK_SECRET = (process.env.REVENUECAT_SECRET_KEY || '').trim();

/**
 * Ask RevenueCat directly whether this user owns an active subscription, and
 * write the result to our subscriptions table.
 *
 * Why this exists: unlocking used to depend entirely on the RevenueCat webhook
 * arriving before the client's 45s poll gave up. In the App Store sandbox that
 * race is routinely lost, which is what got 1.1 rejected under 2.1(b) — the
 * reviewer purchased successfully and the app stayed locked. Pulling the
 * entitlement over the REST API makes unlocking synchronous and independent of
 * webhook delivery; the webhook still handles renewals and cancellations.
 *
 * Returns the subscription row when active, or null. Never throws — callers
 * fall back to whatever the webhook has already recorded.
 */
const REVENUECAT_API = 'https://api.revenuecat.com/v2';
let rcProjectIdCache = process.env.REVENUECAT_PROJECT_ID || null;
let rcProductMapCache = null; // RevenueCat product id -> store identifier

async function rcGet(path, key) {
  const res = await fetch(REVENUECAT_API + path, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
  });
  if (!res.ok) {
    console.warn(`[revenuecat] GET ${path} -> ${res.status}`);
    return null;
  }
  return res.json();
}

async function getRcProjectId(key) {
  if (rcProjectIdCache) return rcProjectIdCache;
  const list = await rcGet('/projects', key);
  rcProjectIdCache = list?.items?.[0]?.id || null;
  return rcProjectIdCache;
}

/** The App Store's own id of this person's running subscription (what Apple's server API asks for). */
async function appStoreOriginalId(userId) {
  const projectId = await getRcProjectId(REVENUECAT_WEBHOOK_SECRET);
  const subs = projectId && await rcGet(
    `/projects/${projectId}/customers/${encodeURIComponent(userId)}/subscriptions`, REVENUECAT_WEBHOOK_SECRET);
  const own = (subs?.items || []).filter((s) => s.store === 'app_store' && s.environment === 'production')
    .sort((x, y) => Number(y.current_period_ends_at) - Number(x.current_period_ends_at))[0];
  return own?.store_subscription_identifier || null;
}

// RevenueCat's subscription objects reference products by RC id (prod…), not by
// the App Store identifier, so we need this map to tell monthly from yearly.
async function getRcProductMap(projectId, key) {
  if (rcProductMapCache) return rcProductMapCache;
  const list = await rcGet(`/projects/${projectId}/products`, key);
  if (!list?.items) return {};
  rcProductMapCache = {};
  for (const p of list.items) rcProductMapCache[p.id] = p.store_identifier || '';
  return rcProductMapCache;
}

async function syncRevenueCatSubscription(userId) {
  const pool = getPool();
  if (!pool || !userId) return null;
  const key = REVENUECAT_WEBHOOK_SECRET;
  if (!key.startsWith('sk_')) {
    console.warn('[revenuecat] REVENUECAT_SECRET_KEY is not a REST key — skipping direct sync');
    return null;
  }

  try {
    const projectId = await getRcProjectId(key);
    if (!projectId) return null;

    const subs = await rcGet(
      `/projects/${projectId}/customers/${encodeURIComponent(userId)}/subscriptions`, key
    );
    if (!subs?.items?.length) return null;

    // `gives_access` is RevenueCat's own verdict on whether this subscription
    // currently entitles the customer — true for sandbox purchases too, and it
    // covers trials and grace periods without us re-deriving the rules.
    // Entitlements are not configured on this project, so don't use them.
    const now = Date.now();
    let best = null;
    for (const s of subs.items) {
      const ends = Number(s.current_period_ends_at) || 0;
      const grants = s.gives_access === true || (ends > now && s.status !== 'expired');
      if (!grants) continue;
      if (!best || ends > Number(best.current_period_ends_at || 0)) best = s;
    }
    if (!best) return null;

    const products = await getRcProductMap(projectId, key);
    const storeId = products[best.product_id] || best.product_id || '';
    const plan = /yearly|annual/i.test(storeId) ? 'yearly' : 'monthly';
    const status = best.auto_renewal_status === 'will_not_renew' ? 'canceling' : 'active';
    const expiresAt = Number(best.current_period_ends_at)
      ? new Date(Number(best.current_period_ends_at)) : null;

    const row = await upsertRevenueCatSubscription(pool, {
      userId, plan, status,
      subscriberId: best.original_customer_id || userId,
      expiresAt,
      store: best.store || null,
      productId: storeId || null,
      purchasedAt: msToDate(best.starts_at),
    });
    console.log(`[revenuecat] direct sync: user=${userId} plan=${plan} status=${status}`
      + `${best.environment === 'sandbox' ? ' [SANDBOX]' : ''}`);
    try { await markRecentValuePromptsConverted(pool, userId); } catch {}
    return row;
  } catch (err) {
    console.warn('[revenuecat] direct sync error:', err.message);
    return null;
  }
}

/**
 * Correct subscriptions.store / product_id / purchased_at from RevenueCat's own record for
 * every store subscription (the v73 migration could only guess the store from the sign-up
 * device). Admin-triggered, idempotent; returns counts. Never throws per row.
 */
async function refreshStoresFromRevenueCat({ limit = 1000 } = {}) {
  const pool = getPool();
  const key = REVENUECAT_WEBHOOK_SECRET;
  if (!pool) throw new Error('Database not available');
  if (!key.startsWith('sk_')) throw new Error('REVENUECAT_SECRET_KEY is not a REST key');
  const projectId = await getRcProjectId(key);
  if (!projectId) throw new Error('RevenueCat project not found');
  const products = await getRcProductMap(projectId, key);
  const { rows } = await pool.query(
    `SELECT id, user_id FROM subscriptions WHERE payment_provider = 'revenuecat' ORDER BY id DESC LIMIT $1`, [limit]
  );
  const result = { checked: 0, updated: 0, notFound: 0, byStore: {} };
  for (const row of rows) {
    result.checked++;
    try {
      const subs = await rcGet(`/projects/${projectId}/customers/${encodeURIComponent(row.user_id)}/subscriptions`, key);
      const items = subs?.items || [];
      if (!items.length) { result.notFound++; continue; }
      const latest = items.reduce((a, b) => (Number(b.starts_at) > Number(a.starts_at) ? b : a));
      const storeId = products[latest.product_id] || '';
      await pool.query(
        `UPDATE subscriptions SET store = COALESCE($2, store), product_id = COALESCE($3, product_id),
                purchased_at = COALESCE($4, purchased_at) WHERE id = $1`,
        [row.id, latest.store || null, storeId ? storeProductId(storeId) : null, msToDate(latest.starts_at)]
      );
      result.updated++;
      result.byStore[latest.store || 'unknown'] = (result.byStore[latest.store || 'unknown'] || 0) + 1;
    } catch (err) {
      console.warn('[revenuecat] store refresh failed for', row.user_id, err.message);
    }
  }
  return result;
}

async function handleRevenueCatWebhook(body, authHeader) {
  // Verify webhook authorization
  if (REVENUECAT_WEBHOOK_SECRET) {
    const token = (authHeader || '').replace('Bearer ', '');
    if (token !== REVENUECAT_WEBHOOK_SECRET) {
      throw new Error('Invalid RevenueCat webhook authorization');
    }
  }

  const pool = getPool();
  if (!pool) throw new Error('Database not available');

  const event = body?.event;
  if (!event) throw new Error('Missing event data');

  const rcType = event.type; // INITIAL_PURCHASE, RENEWAL, CANCELLATION, EXPIRATION, etc.
  const processed = await markRevenueCatEventProcessed(pool, event.id, rcType, event);
  if (!processed) {
    return { status: 'duplicate', type: rcType };
  }
  // applied_at is set only after success: a crash, restart or error leaves the event open, so the
  // store's retry runs it again instead of being dropped as a duplicate.
  try {
    const result = await applyInOrder(pool, event);
    if (event.id) await pool.query('UPDATE billing_events SET applied_at = NOW() WHERE event_id = $1', [`rc:${event.id}`]);
    return result;
  } catch (err) {
    await alertBilling(`store event ${rcType} failed and will be retried: ${String(err.message).slice(0, 200)}`);
    throw err;
  }
}

// A late retry of an old event must not overwrite what a newer one already set (#1465).
const STATE_EVENTS = new Set(['INITIAL_PURCHASE', 'RENEWAL', 'PRODUCT_CHANGE', 'UNCANCELLATION', 'CANCELLATION', 'EXPIRATION', 'BILLING_ISSUE']);

async function applyInOrder(pool, event) {
  const userId = event.app_user_id;
  const at = msToDate(event.event_timestamp_ms);
  if (!at || !STATE_EVENTS.has(event.type) || !/^[0-9a-f-]{36}$/i.test(String(userId || ''))) {
    return applyRevenueCatEvent(pool, event);
  }
  const current = await getLatestRevenueCatSubscription(pool, userId);
  if (current?.last_event_at && at < new Date(current.last_event_at)) {
    console.log(`[revenuecat] ${event.type} older than what is applied, state kept: user=${userId}`);
    return { status: 'stale', type: event.type };
  }
  const result = await applyRevenueCatEvent(pool, event);
  await pool.query(`UPDATE subscriptions SET last_event_at = $2 WHERE user_id = $1 AND payment_provider = 'revenuecat'`, [userId, at]);
  return result;
}

async function applyRevenueCatEvent(pool, event) {
  const rcType = event.type;
  const appUserId = event.app_user_id;
  const productId = event.product_id;
  const subscriberId = event.subscriber_id || event.original_app_user_id;
  const isSandbox = event.environment === 'SANDBOX';

  // A purchase moved to another account (restore there): read the new owner from the store service.
  if (rcType === 'TRANSFER') {
    for (const id of event.transferred_to || []) {
      if (/^[0-9a-f-]{36}$/i.test(id)) await syncRevenueCatSubscription(id);
    }
    return { status: 'processed', type: rcType };
  }

  if (!appUserId || appUserId.startsWith('$RCAnonymousID')) {
    console.warn('[revenuecat] Skipping anonymous user event:', rcType);
    return { status: 'skipped' };
  }

  const userId = appUserId; // We set app_user_id to our user ID

  // Determine plan from product ID
  // App Store id or Google Play "subscription:basePlan"
  const plan = planForProduct(productId);
  const source = storeSource(event.store);
  const store = storeLabel(event.store);
  // What the buyer actually paid, in USD (RevenueCat converts); list price when absent.
  const paidUsd = numOrNull(event.price) || (plan === 'yearly' ? 99.99 : 19.99);

  // Determine period end from event
  const expiresAt = event.expiration_at_ms
    ? new Date(Number(event.expiration_at_ms))
    : null;

  switch (rcType) {
    case 'INITIAL_PURCHASE':
    case 'RENEWAL':
    case 'PRODUCT_CHANGE':
    case 'UNCANCELLATION': {
      await upsertRevenueCatSubscription(pool, {
        userId,
        plan,
        status: 'active',
        subscriberId,
        expiresAt,
        store,
        productId,
        purchasedAt: rcType === 'INITIAL_PURCHASE' ? (msToDate(event.purchased_at_ms) || new Date()) : null,
      });
      await markRecentValuePromptsConverted(pool, userId);
      if (rcType === 'UNCANCELLATION') {
        logEvent(userId, 'subscription_uncancelled', { store, plan });
        try { await cancelPendingTouches(userId, 'cancel_save', 'uncancelled'); } catch (e) { console.warn('[revenuecat] touch cancel error:', e.message); }
      }
      console.log(`[revenuecat] ${rcType}: user=${userId} plan=${plan}`);

      // Tracker event for initial iOS purchase (production only — sandbox renewals fire daily and pollute analytics)
      if (rcType === 'INITIAL_PURCHASE' && !isSandbox) {
        pool.query('SELECT email FROM users WHERE id = $1', [userId]).then(({ rows }) => {
          if (rows[0]) {
            fetch('https://selectic.games/api/event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Token': process.env.TRACKER_TOKEN || '' }, body: JSON.stringify({ projectId: 'lovetta', eventType: 'subscription', userEmail: rows[0].email, meta: { plan, amount: paidUsd, source, trial: event.period_type === 'TRIAL' } }) }).catch(() => {});
          }
        }).catch(() => {});
      }

      // Tracker event for iOS renewal payment (production only)
      if (rcType === 'RENEWAL' && !isSandbox) {
        pool.query('SELECT email FROM users WHERE id = $1', [userId]).then(({ rows }) => {
          if (rows[0]) {
            fetch('https://selectic.games/api/event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Token': process.env.TRACKER_TOKEN || '' }, body: JSON.stringify({ projectId: 'lovetta', eventType: 'payment', userEmail: rows[0].email, meta: { plan, amount: paidUsd, source } }) }).catch(() => {});
          }
        }).catch(() => {});
      }

      // TrafficStars S2S pay postback for initial purchase
      if (rcType === 'INITIAL_PURCHASE') {
        const rcPrice = plan === 'yearly' ? '99.990' : '19.990';
        pool.query('SELECT ts_click_id FROM users WHERE id = $1', [userId])
          .then(({ rows }) => { if (rows[0]?.ts_click_id) firePayPostback(rows[0].ts_click_id, userId, rcPrice); })
          .catch(() => {});
      }
      // Credit referral commission
      if (rcType === 'INITIAL_PURCHASE' || rcType === 'RENEWAL') {
        const amount = Math.round(paidUsd * 100);
        try { await creditReferralCommission(pool, userId, 'subscription', `rc_${event.id || Date.now()}`, amount); } catch (e) { console.warn('[revenuecat] referral error:', e.message); }
      }
      break;
    }

    case 'CANCELLATION': {
      // RevenueCat sends CANCELLATION for "auto-renew switched off" (UNSUBSCRIBE), billing
      // failures and refunds alike. Only a user's own switch-off gets her note.
      const reason = event.cancel_reason || 'UNKNOWN';
      const before = await getLatestRevenueCatSubscription(pool, userId);
      const sub = await upsertRevenueCatSubscription(pool, {
        userId,
        plan,
        status: 'canceling',
        subscriberId,
        expiresAt,
        store,
        productId,
        cancelledAt: new Date(),
      });
      const boughtAt = before?.purchased_at || before?.created_at || null;
      const hoursSincePurchase = boughtAt ? (Date.now() - new Date(boughtAt).getTime()) / 3600000 : null;
      // What he did right before it, so every cancellation comes with its path (#1863).
      const cancelledAt = Number(event.event_timestamp_ms) > 0 ? new Date(Number(event.event_timestamp_ms)) : new Date();
      let steps = [];
      try { steps = await require('./timeline').lastSteps(pool, userId, { at: cancelledAt }); } catch (e) { console.warn('[revenuecat] last steps:', e.message); }
      logEvent(userId, 'subscription_cancelled', {
        last_steps: steps,
        store, plan, reason,
        hours_since_purchase: hoursSincePurchase == null ? null : Math.round(hoursSincePurchase * 10) / 10,
        same_day: hoursSincePurchase != null && hoursSincePurchase < 24,
        sandbox: isSandbox,
      });
      if (reason === 'UNSUBSCRIBE' && expiresAt && expiresAt > new Date() && sub?.id) {
        try {
          await enqueueTouch(userId, 'cancel_save', `${sub.id}:${expiresAt.toISOString().slice(0, 10)}`, CANCEL_TOUCH_DELAY_HOURS);
        } catch (e) { console.warn('[revenuecat] touch enqueue error:', e.message); }
      }
      console.log(`[revenuecat] Cancellation: user=${userId} reason=${reason}`);
      break;
    }

    case 'EXPIRATION': {
      await upsertRevenueCatSubscription(pool, {
        userId,
        plan,
        status: 'canceled',
        subscriberId,
        expiresAt,
        store,
        productId,
      });
      // One plain note from her a day later (#1478); not after a refund.
      if (!isSandbox && event.expiration_reason !== 'CUSTOMER_SUPPORT') {
        const ended = await getLatestRevenueCatSubscription(pool, userId);
        if (ended?.id) {
          try {
            await enqueueTouch(userId, 'expired', `${ended.id}:${(expiresAt || new Date()).toISOString().slice(0, 10)}`, EXPIRED_TOUCH_DELAY_HOURS);
          } catch (e) { console.warn('[revenuecat] touch enqueue error:', e.message); }
        }
      }
      console.log(`[revenuecat] Expiration: user=${userId}`);
      break;
    }

    case 'NON_RENEWING_PURCHASE': {
      // Tip / consumable purchase via RevenueCat (App Store or Google Play).
      // The tier comes from the product, not the price paid: price_in_purchased_currency is in the
      // buyer's own currency (e.g. 850 rupees), which made a $9.99 tip count as an 85000-cent one.
      const amount = TIP_PRODUCT_CENTS[storeProductId(productId)]
        || (event.price ? Math.round(event.price * 100) : 0)
        || (event.price_in_purchased_currency ? Math.round(event.price_in_purchased_currency * 100) : 0);
      if (amount > 0) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');

          const intent = await findPendingIosTipIntent(client, userId, storeProductId(productId));
          const companionId = intent?.companion_id || null;
          const paymentId = `rc_${event.id || `${subscriberId}_${Date.now()}`}`;
          const { rows } = await client.query(
            `INSERT INTO tips (user_id, amount, stripe_payment_id, companion_id)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (stripe_payment_id) DO NOTHING
             RETURNING id`,
            [userId, amount, paymentId, companionId]
          );

          const tipId = rows[0]?.id || null;
          if (intent?.id && tipId) {
            await completeIosTipIntent(client, intent.id, {
              revenuecatEventId: event.id || null,
              tipId,
            });
          }

          await client.query('COMMIT');

          try { await resetTipCounter(userId, companionId); } catch (e) { console.warn('[revenuecat] resetTipCounter error:', e.message); }
          try { await invalidateThresholdCache(userId); } catch (e) { console.warn('[revenuecat] cache invalidation error:', e.message); }
          if (companionId) {
            try { await insertTipThankYou(pool, userId, companionId, amount); } catch (e) { console.warn('[revenuecat] thank-you error:', e.message); }
          }
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        } finally {
          client.release();
        }
        console.log(`[revenuecat] Tip: user=${userId} amount=${amount}${isSandbox ? ' [SANDBOX]' : ''}`);
        if (!isSandbox) {
          pool.query('SELECT email FROM users WHERE id = $1', [userId]).then(({ rows }) => {
            if (rows[0]) fetch('https://selectic.games/api/event', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Token': process.env.TRACKER_TOKEN || '' }, body: JSON.stringify({ projectId: 'lovetta', eventType: 'payment', userEmail: rows[0].email, meta: { plan: 'tip', amount: amount / 100, source } }) }).catch(() => {});
          }).catch(() => {});
        }
        try { await creditReferralCommission(pool, userId, 'tip', `rc_tip_${event.id || Date.now()}`, amount); } catch (e) { console.warn('[revenuecat] referral error:', e.message); }
      }
      break;
    }

    default:
      console.log(`[revenuecat] Unhandled event type: ${rcType}`);
  }

  return { status: 'processed', type: rcType };
}

module.exports = {
  appStoreOriginalId,
  storeProductId,
  planForProduct,
  createIosTipIntent,
  getIosTipIntent,
  isIosTipThankYouReady,
  handleRevenueCatWebhook,
  refreshStoresFromRevenueCat,
  storeLabel,
  syncRevenueCatSubscription,
  getUserSubscription,
  grantSubscription,
  getPaymentProvider,
  isSubscriptionActive,
  insertTipThankYou,
  TIP_AMOUNTS,
};
