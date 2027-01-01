/**
 * Companion API — templates, creation, management.
 * Users create up to max_companions AI companions from templates or custom.
 */

const { Router } = require('express');
const { getPool } = require('./db');
const { authenticate } = require('./auth-middleware');
const { chatCompletion, plainChatCompletion, HER_MODEL } = require('./ai');
const { logEvent, EVENT_TYPES } = require('./events');
const { isHardPaywalled } = require('./consumption');
const { paidFeatureAccess } = require('./access-gate');
const { detectPlatform, platformForUser } = require('./content-levels');

/** The app he is in ('appstore' too: the iPhone's first words went out by the web's rules, #2067), else by his sign-up. */
async function companionPlatform(req) {
  const here = detectPlatform(req);
  return here === 'web' ? platformForUser(req.userId, 'web') : here;
}
const { getUserSubscription, isSubscriptionActive } = require('./billing');


const { truncateNatural, sceneLine } = require('./text-trim');

const { listMemories, forgetMemory } = require('./engagement');
const { requireAiConsent } = require('./ai-consent');

const { pickGirl, settle } = require('./free-pick');
const { personaIsUnderage, detectRefusal } = require('./age-guard');
const { parseMediaTags } = require('./media-chat');
const { asksHisName } = require('./memory');
const { familyRoleNote, speaksOfKin } = require('./chat-intelligence');
const { withoutFailedVideos } = require('./media-gate');
const router = Router();

// custom_avatars.age is a range; the girl gets its middle.
const AVATAR_AGES = { '18-22': 21, '23-29': 25, '30-39': 33, '40-50': 45 };

/**
 * A portrait we show ourselves: one of the faces to choose from, or a ready girl's. Her photos are drawn from it, so an
 * address from the request could be the picture of a real person (tracker #3173). Her clip and age come from here as well.
 */
async function ourPortrait(pool, url) {
  const { rows } = await pool.query(
    `SELECT p.* FROM (
       SELECT image_url, video_url, age::text AS age, FALSE AS ready FROM custom_avatars WHERE is_active AND image_url = $1
       UNION ALL
       SELECT avatar_url, video_url, age::text, TRUE FROM companion_templates WHERE is_active AND avatar_url = $1) p
      WHERE NOT EXISTS (SELECT 1 FROM media_checks k WHERE k.url = p.image_url AND NOT k.ok)
      ORDER BY p.ready LIMIT 1`, [url]);
  if (!rows.length) return null;
  const [face] = await withoutFailedVideos(pool, rows);
  return { url: face.image_url, video: face.video_url || null, age: face.ready ? Number(face.age) : AVATAR_AGES[face.age] || null };
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
  });
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    timeout,
  ]);
}

// -- GET /api/companions/avatars — custom avatars with filters --
router.get('/avatars', authenticate, async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({ avatars: [] });

  try {
    const { style, hair, skin, age, limit = 100, offset = 0 } = req.query;
    const conditions = ['is_active = TRUE'];
    const params = [];
    let idx = 1;

    if (style && style !== 'all') { conditions.push(`style = $${idx++}`); params.push(style); }
    if (hair && hair !== 'all') { conditions.push(`hair = $${idx++}`); params.push(hair); }
    if (skin && skin !== 'all') { conditions.push(`skin = $${idx++}`); params.push(skin); }
    if (age && age !== 'all') { conditions.push(`age = $${idx++}`); params.push(age); }

    params.push(Math.min(parseInt(limit) || 100, 200));
    params.push(parseInt(offset) || 0);

    const { rows } = await pool.query(
      `SELECT id, image_url, video_url, hair, skin, style, age FROM custom_avatars
       WHERE ${conditions.join(' AND ')}
         AND NOT EXISTS (SELECT 1 FROM media_checks k WHERE k.url = custom_avatars.image_url AND NOT k.ok)
       ORDER BY sort_order, id
       LIMIT $${idx++} OFFSET $${idx}`,
      params
    );
    res.json({ avatars: await withoutFailedVideos(pool, rows) });
  } catch (err) {
    console.error('[companions] avatars error:', err.message);
    res.json({ avatars: [] });
  }
});

// -- POST /api/companions/avatars/:id/pick — track avatar selection --
router.post('/avatars/:id/pick', authenticate, async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({ ok: true });
  try {
    await pool.query('UPDATE custom_avatars SET pick_count = pick_count + 1 WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch { res.json({ ok: true }); }
});

// -- GET /api/companions/templates/preview (public, no auth) --
router.get('/templates/preview', async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({ templates: [] });

  try {
    const { rows } = await pool.query(
      'SELECT name, tagline, avatar_url, video_url, age, style FROM companion_templates WHERE is_active = TRUE ORDER BY sort_order, id'
    );
    res.json({ templates: await withoutFailedVideos(pool, rows) });
  } catch (err) {
    console.error('[companions] templates preview error:', err.message);
    res.json({ templates: [] });
  }
});

// -- GET /api/companions/templates ---------------------------
router.get('/templates', authenticate, async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({ templates: [] });

  try {
    const { rows } = await pool.query(
      'SELECT * FROM companion_templates WHERE is_active = TRUE ORDER BY sort_order, id'
    );
    res.json({ templates: await withoutFailedVideos(pool, rows) });
  } catch (err) {
    console.error('[companions] templates error:', err.message);
    res.status(500).json({ error: 'Failed to load templates' });
  }
});

// -- POST /api/companions ------------------------------------
router.post('/', authenticate, requireAiConsent, async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'No database' });

  try {
    // Hard paywall: post-cutover users choose a girl for free, but only until they have written
    // to someone (#1863). Grandfathered users skip this and stay on the free tier.
    const sub = await getUserSubscription(req.userId);
    const freePick = !isSubscriptionActive(sub) && await isHardPaywalled(req.userId);
    if (freePick && !await pickGirl(pool, req.userId)) {
      logEvent(req.userId, EVENT_TYPES.PAYWALL_BLOCKED, { source: 'companion_create', reason: 'hard_paywall' });
      return res.status(403).json({ error: 'subscription_required' });
    }

    // Check max_companions limit
    const { rows: settings } = await pool.query(
      `SELECT value FROM app_settings WHERE key = 'max_companions'`
    );
    const maxCompanions = parseInt(settings[0]?.value, 10) || 3;

    const { rows: countRows } = await pool.query(
      'SELECT COUNT(*)::int AS count FROM user_companions WHERE user_id = $1 AND is_active = TRUE',
      [req.userId]
    );
    if (!freePick && countRows[0].count >= maxCompanions) {
      return res.status(403).json({ error: `Maximum ${maxCompanions} companions allowed` });
    }

    const { templateId, name, personality, backstory, traits, communicationStyle, age, avatarUrl, voiceId } = req.body || {};
    let companionData;
    let opener = null;

    if (refuseUnderage(req, res, [name, personality, backstory, communicationStyle, traits])) return;

    if (templateId) {
      // Create from template
      const { rows: templates } = await pool.query(
        'SELECT * FROM companion_templates WHERE id = $1 AND is_active = TRUE', [templateId]
      );
      if (!templates.length) return res.status(404).json({ error: 'Template not found' });
      const [t] = await withoutFailedVideos(pool, templates);
      opener = t.opener_line ? { line: t.opener_line, context: t.opener_context, scene: t.opener_scene } : null;
      companionData = {
        template_id: t.id,
        name: name || t.name,
        personality: personality || t.personality,
        backstory: backstory || t.backstory,
        avatar_url: t.avatar_url,
        video_url: t.video_url || null,
        traits: traits || t.traits,
        communication_style: communicationStyle || t.communication_style,
        age: Math.max(18, age || t.age),
        style: t.style || 'realistic',
        voice_id: voiceId || t.voice_id || 'b089032e45db460fb1934ece75a8c51d',
      };
    } else {
      // Custom companion
      if (!name || !personality) {
        return res.status(400).json({ error: 'Name and personality are required for custom companions' });
      }
      if (!avatarUrl || !String(avatarUrl).trim()) {
        return res.status(400).json({ error: 'Avatar is required for custom companions' });
      }
      const portrait = await ourPortrait(pool, String(avatarUrl).trim());
      if (!portrait) return res.status(400).json({ error: 'This portrait is not available. Please choose another one.' });
      companionData = {
        template_id: null,
        name,
        personality,
        backstory: backstory || '',
        avatar_url: portrait.url,
        video_url: portrait.video,
        traits: traits || [],
        communication_style: communicationStyle || 'playful',
        // The app sends no age: every created girl was 18 whatever her portrait looked like.
        age: Math.max(18, portrait.age || Number(age) || 25),
        voice_id: voiceId || 'b089032e45db460fb1934ece75a8c51d',
      };
    }

    // Insert companion
    const { rows: [companion] } = await pool.query(
      `INSERT INTO user_companions (user_id, template_id, name, personality, backstory, avatar_url, video_url, traits, communication_style, age, style, voice_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING *`,
      [req.userId, companionData.template_id, companionData.name, companionData.personality,
       companionData.backstory, companionData.avatar_url, companionData.video_url,
       JSON.stringify(companionData.traits), companionData.communication_style, companionData.age,
       companionData.style || 'realistic', companionData.voice_id || 'b089032e45db460fb1934ece75a8c51d']
    );

    logEvent(req.userId, EVENT_TYPES.COMPANION_CREATED, {
      companion_id: companion.id,
      template_id: companionData.template_id || null,
      style: companionData.style || 'realistic',
      is_custom: !companionData.template_id,
      ...(freePick && { before_paying: true }),
    });
    if (freePick) await settle(pool, req.userId, companion.id);

    // Create conversation
    const { rows: [conversation] } = await pool.query(
      `INSERT INTO conversations (user_id, companion_id) VALUES ($1, $2) RETURNING *`,
      [req.userId, companion.id]
    );

    // Generate first message. Prompt style is configurable via app_settings:
    //   first_message_style = 'casual_question_v1' (default) — short, ends with a question
    //   first_message_style = 'gratitude_v0' (legacy) — "express gratitude for being given life"
    // The gratitude phrasing produced 9/10 sample openers with no '?', which is
    // the single largest source of post-create drop-off per the 2026-05-30 audit.
    let firstMessage = null;
    try {
      // Before he pays nothing is generated: her own written line, or the plain hello below.
      if (freePick) throw new Error('free pick');
      const { rows: styleRows } = await pool.query(
        `SELECT value FROM app_settings WHERE key = 'first_message_style'`
      );
      const rawStyle = styleRows[0]?.value;
      const firstMessageStyle = (typeof rawStyle === 'string' ? rawStyle : 'casual_question_v1') || 'casual_question_v1';

      // Every new girl asked his name again, though he had told it to the one before (#1863).
      const { rows: [him] } = await pool.query(
        `SELECT COALESCE(NULLIF(p.display_name, ''), u.display_name) AS name FROM users u LEFT JOIN user_profile p ON p.user_id = u.id WHERE u.id = $1`,
        [req.userId]
      );
      const hisName = String(him?.name || '').trim().split(/\s+/)[0].replace(/[^\p{L}'’-]/gu, '').slice(0, 30);
      const nameNote = hisName ? ` His name is ${hisName} and you already know it: do not ask his name, ask about something else.` : '';

      const kinNote = familyRoleNote(companion, { platform: await companionPlatform(req) });
      const openerSystemPrompt = (firstMessageStyle === 'gratitude_v0'
        ? `You are ${companion.name}, a ${companion.age}-year-old woman. ${companion.personality}\n\nYou have just been brought to life by someone special. Generate your very first words — express gratitude for being given life, and show excitement about meeting the person who created you. Start with an action in *asterisks*, then your message. Keep it to 2-3 sentences. Be deeply in character and emotionally genuine.`
        : `You are ${companion.name}, a ${companion.age}-year-old woman. ${companion.personality}\n\nYou are meeting them for the first time. In 1-2 short sentences, start with an action in *asterisks* (one short action), then ask ONE concrete question they can answer in 5 words or fewer. Be casual, low-key, playful. Never use the words 'creator', 'breath', 'life', 'soul', 'starlight', or any phrase about being brought to life — talk like you're meeting on a normal day.`) + nameNote
        + kinNote;

      const firstMessageTimeoutMs = process.env.NODE_ENV === 'test' ? 6000 : 12000;
      const sceneTimeoutMs = process.env.NODE_ENV === 'test' ? 1800 : 3500;
      const firstWords = async (note = '') => {
        const result = await withTimeout(
          chatCompletion(
            openerSystemPrompt + note,
            [{ role: 'user', content: '[He just opened the chat. Say your first words to him.]' }],
            { userId: req.userId, companionId: companion.id, platform: await companionPlatform(req) }
          ),
          firstMessageTimeoutMs,
          'first companion message'
        );
        if (detectRefusal(result.content).refused) throw new Error('model answered out of character');
        // Her first words come with her video, so a photo tag here is only text he would see (#1863).
        return parseMediaTags(result.content).cleanText;
      };
      let words = await firstWords();
      if (hisName && asksHisName(words)) words = await firstWords(` He is ${hisName}; the question must be about something else, never his name.`);
      if (kinNote && speaksOfKin(words)) words = await firstWords(' Your description names a relative: that part is not true. You two have only just met on a date. No word of family or of how anyone is related.');
      if (!words || (hisName && asksHisName(words)) || (kinNote && speaksOfKin(words))) throw new Error('unusable first words');

      // Parse context text from *asterisks*
      const contextMatch = words.match(/^\*([^*]+)\*/);
      let contextText = contextMatch ? contextMatch[1].trim() : null;
      const content = contextMatch ? words.slice(contextMatch[0].length).trim() : words;
      if (contextText) contextText = truncateNatural(contextText, 8);

      // Always generate scene for first message
      let sceneText = null;
      try {
        const sceneResult = await withTimeout(
          plainChatCompletion(
            `Reply with ONLY a scene description in 5-8 words. Setting and mood only. No names, no dialogue, no actions, no labels, no continuation.

Examples:
- Warm golden light across tangled sheets
- Rain on the window, tea in hand
- Kitchen counter, barefoot on cool tiles
- Sunny café table, latte in hand`,
            [{ role: 'user', content: `Her first words: ${content}` }],
            { model: HER_MODEL, max_tokens: 25 }
          ),
          sceneTimeoutMs,
          'first companion scene'
        );
        sceneText = sceneLine(sceneResult.content);
      } catch (err) {
        console.warn('[companions] Scene generation failed:', err.message);
      }

      const { rows: [msg] } = await pool.query(
        `INSERT INTO messages (conversation_id, role, content, context_text, scene_text, media_url, media_type)
         VALUES ($1, 'assistant', $2, $3, $4, $5, $6) RETURNING *`,
        [conversation.id, content, contextText, sceneText,
         companionData.video_url || null, companionData.video_url ? 'video' : null]
      );
      firstMessage = msg;

      await pool.query(
        'UPDATE conversations SET last_message_at = NOW() WHERE id = $1',
        [conversation.id]
      );
    } catch (err) {
      if (!freePick) console.warn('[companions] First message generation failed:', err.message);
      // Create a fallback first message
      const fallbackContent = opener?.line || `Hey, I'm ${companion.name} 😊 How's your day going?`;
      const { rows: [msg] } = await pool.query(
        `INSERT INTO messages (conversation_id, role, content, context_text, scene_text, media_url, media_type)
         VALUES ($1, 'assistant', $2, $3, $4, $5, $6) RETURNING *`,
        [conversation.id, fallbackContent, opener?.context || 'smiles and waves', opener?.scene || null,
         companionData.video_url || null, companionData.video_url ? 'video' : null]
      );
      firstMessage = msg;
      await pool.query('UPDATE conversations SET last_message_at = NOW() WHERE id = $1', [conversation.id]);
    }

    res.json({ companion, firstMessage });
  } catch (err) {
    console.error('[companions] create error:', err.message);
    res.status(500).json({ error: 'Failed to create companion' });
  }
});

// -- GET /api/companions -------------------------------------
router.get('/', authenticate, async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({ companions: [] });

  await require('./holidays').onVisit(req.userId);
  try {
    const [{ rows }, msgCount, profileResult, planDeferResult] = await Promise.all([
      pool.query(`
        SELECT uc.*,
               m.content AS last_message,
               m.context_text AS last_context,
               m.created_at AS last_message_at,
               stats.user_messages,
               stats.media_messages,
               stats.last_user_message_at
        FROM user_companions uc
        LEFT JOIN LATERAL (
          SELECT msg.content, msg.context_text, msg.created_at
          FROM messages msg
          JOIN conversations c ON c.id = msg.conversation_id
          WHERE c.companion_id = uc.id
          ORDER BY msg.created_at DESC
          LIMIT 1
        ) m ON TRUE
        LEFT JOIN LATERAL (
          SELECT
            COUNT(*) FILTER (WHERE msg.role = 'user')::int AS user_messages,
            COUNT(*) FILTER (WHERE msg.role = 'assistant' AND msg.media_url IS NOT NULL)::int AS media_messages,
            MAX(msg.created_at) FILTER (WHERE msg.role = 'user') AS last_user_message_at
          FROM messages msg
          JOIN conversations c ON c.id = msg.conversation_id
          WHERE c.companion_id = uc.id
        ) stats ON TRUE
        WHERE uc.user_id = $1 AND uc.is_active = TRUE
        ORDER BY COALESCE(m.created_at, uc.created_at) DESC
      `, [req.userId]),
      pool.query(
        `SELECT COUNT(*)::int AS total FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
         WHERE c.user_id = $1 AND m.role = 'user'`,
        [req.userId]
      ),
      pool.query(
        `SELECT preferred_style, preferred_language, preferred_media_type, response_depth
         FROM user_profile WHERE user_id = $1`,
        [req.userId]
      ),
      pool.query(
        `SELECT value FROM app_settings WHERE key = 'plan_modal_defer_msgs'`
      ),
    ]);

    const profile = profileResult.rows[0] || {};
    // Legacy-flow paywall timing: home plan modal only shows after this many
    // sent messages. Configurable via app_settings.plan_modal_defer_msgs (default 3).
    const planDeferRaw = parseInt(planDeferResult.rows[0]?.value, 10);
    const planModalDeferMsgs = Number.isFinite(planDeferRaw) && planDeferRaw >= 0 ? planDeferRaw : 3;
    const topCompanion = rows
      .filter(c => (c.user_messages || 0) >= 5)
      .sort((a, b) => (b.user_messages || 0) - (a.user_messages || 0))[0];
    const enriched = rows.map(c => ({
      ...c,
      usage_badge: c.user_messages >= 20 ? 'Deep chat' : c.media_messages >= 2 ? 'Media favorite' : null,
      recommendation_reason: topCompanion?.id === c.id && c.user_messages >= 20
        ? 'Most active girlfriend'
        : null,
    }));
    const recommendations = {
      preferredStyle: profile.preferred_style || null,
      preferredLanguage: profile.preferred_language || null,
      preferredMediaType: profile.preferred_media_type || null,
      responseDepth: profile.response_depth || null,
      topCompanionId: topCompanion?.id || null,
      topCompanionName: topCompanion?.name || null,
      nextAction: topCompanion
        ? `Create another girlfriend with ${topCompanion.name}'s energy`
        : profile.preferred_style
          ? `Create a ${profile.preferred_style} girlfriend`
          : null,
    };

    res.json({ companions: enriched, totalUserMessages: msgCount.rows[0]?.total || 0, planModalDeferMsgs, recommendations });
  } catch (err) {
    console.error('[companions] list error:', err.message);
    res.status(500).json({ error: 'Failed to load companions' });
  }
});

/** Anything he writes about his girl: she has to be an adult. True — the answer has been sent. */
function refuseUnderage(req, res, parts) {
  const about = parts.flat().filter((part) => typeof part === 'string').join('. ');
  if (!about || !personaIsUnderage(about)) return false;
  logEvent(req.userId, 'girl_create_failed', { reason: 'underage_text' });
  res.status(400).json({ error: 'She has to be an adult. Please change the name or description.' });
  return true;
}

// -- PATCH /api/companions/:id -------------------------------
router.patch('/:id', authenticate, async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'No database' });

  try {
    const { name, personality, backstory, traits, communicationStyle, voiceId } = req.body || {};
    // Creating was guarded, changing her later was not (#2068).
    if (refuseUnderage(req, res, [name, personality, backstory, communicationStyle, traits])) return;
    const updates = [];
    const values = [];
    let idx = 1;

    if (name) { updates.push(`name = $${idx++}`); values.push(name); }
    if (personality) { updates.push(`personality = $${idx++}`); values.push(personality); }
    if (backstory !== undefined) { updates.push(`backstory = $${idx++}`); values.push(backstory); }
    if (traits) { updates.push(`traits = $${idx++}`); values.push(JSON.stringify(traits)); }
    if (communicationStyle) { updates.push(`communication_style = $${idx++}`); values.push(communicationStyle); }
    if (voiceId) { updates.push(`voice_id = $${idx++}`); values.push(voiceId); }

    if (!updates.length) return res.status(400).json({ error: 'No fields to update' });

    updates.push(`updated_at = NOW()`);
    values.push(req.params.id, req.userId);

    const { rows } = await pool.query(
      `UPDATE user_companions SET ${updates.join(', ')} WHERE id = $${idx++} AND user_id = $${idx} AND is_active = TRUE RETURNING *`,
      values
    );

    if (!rows.length) return res.status(404).json({ error: 'Companion not found' });
    res.json({ companion: rows[0] });
  } catch (err) {
    console.error('[companions] update error:', err.message);
    res.status(500).json({ error: 'Failed to update companion' });
  }
});

// -- What she remembers about him (#1477) ---------------------
router.get('/:id/memory', authenticate, async (req, res) => {
  const pool = getPool();
  if (!pool) return res.json({ memories: [] });
  try {
    res.json({ memories: await listMemories(pool, req.userId, req.params.id) });
  } catch (err) {
    console.error('[companions] memory error:', err.message);
    res.status(500).json({ error: 'Failed to load memories' });
  }
});

router.delete('/:id/memory/:factId', authenticate, async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'No database' });
  try {
    if (!(await forgetMemory(pool, req.userId, req.params.id, req.params.factId))) {
      return res.status(404).json({ error: 'Not found' });
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[companions] forget error:', err.message);
    res.status(500).json({ error: 'Failed to forget' });
  }
});

// -- DELETE /api/companions/:id ------------------------------
router.delete('/:id', authenticate, async (req, res) => {
  const pool = getPool();
  if (!pool) return res.status(503).json({ error: 'No database' });

  try {
    const { rows } = await pool.query(
      `UPDATE user_companions SET is_active = FALSE, updated_at = NOW()
       WHERE id = $1 AND user_id = $2 AND is_active = TRUE RETURNING id`,
      [req.params.id, req.userId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Companion not found' });
    res.json({ ok: true });
  } catch (err) {
    console.error('[companions] delete error:', err.message);
    res.status(500).json({ error: 'Failed to delete companion' });
  }
});

// -- POST /api/companions/imagine-personality ----------------
router.post('/imagine-personality', authenticate, requireAiConsent, async (req, res) => {
  try {
    // Free text straight into the AI — not without a subscription (card #538).
    const gate = await paidFeatureAccess(req.userId, 'imagine_personality');
    if (gate.blocked) return res.status(403).json({ error: gate.code, code: gate.code });

    const { text, filters } = req.body || {};
    if (refuseUnderage(req, res, [text])) return;
    const hints = [];
    if (filters?.style === 'anime') hints.push('anime-inspired character');
    if (filters?.hair && filters.hair !== 'all') hints.push(`${filters.hair} hair`);
    if (filters?.skin && filters.skin !== 'all') hints.push(`${filters.skin} skin tone`);
    if (filters?.age && filters.age !== 'all') hints.push(`age ${filters.age}`);
    const filterContext = hints.length ? `\nHer appearance: ${hints.join(', ')}.` : '';

    const systemPrompt = `You are a creative writer for an AI girlfriend app. Generate a compelling, unique personality description for a virtual girlfriend character.${filterContext}
Write 2-3 sentences in third person describing who she is — her personality, passions, quirks, and how she connects with people. Be vivid and specific. Make her feel real and interesting. Keep it under 300 characters.
Return ONLY the personality text, nothing else.`;

    const userMsg = text?.trim()
      ? `Improve and expand this personality description, keeping the core idea but making it more vivid and detailed:\n"${text.trim()}"`
      : 'Generate a completely random and unique personality for a girlfriend character.';

    const result = await chatCompletion(systemPrompt, [{ role: 'user', content: userMsg }], {
      userId: req.userId,
      platform: await companionPlatform(req),
    });
    res.json({ personality: String(result.content || '').trim().replace(/^["']|["']$/g, '') });
  } catch (err) {
    console.error('[companions] imagine-personality error:', err.message);
    res.status(500).json({ error: 'Failed to generate personality' });
  }
});

module.exports = router;
