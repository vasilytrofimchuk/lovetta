/**
 * Media messages in chat — tag parsing, reuse logic, generation orchestration.
 * Handles [SEND_IMAGE: ...] and [SEND_VIDEO: ...] tags from LLM output.
 */

const { sceneFits, holidayFits } = require('./photo-request');
const { namedThing } = require('./photo-thing');
const gate = require('./media-gate');
const { getPool } = require('./db');
const ai = require('./ai');
const { getPhotoLimit } = require('./content-levels');
const { fileFitsSql, fileFits } = require('./wardrobe');
const rescue = require('./video-rescue');

const { addToLibrary } = require('./library');

// -- Tag vocabulary for reuse matching ----------------------------

const TAG_VOCABULARY = [
  'selfie', 'bedroom', 'beach', 'pool', 'gym', 'lingerie', 'dress',
  'casual', 'closeup', 'smile', 'wink', 'couch', 'kitchen', 'mirror',
  'nightgown', 'bikini', 'outdoor', 'car', 'office', 'bath', 'morning',
  'evening', 'sunset', 'rain', 'bed', 'window', 'garden', 'bar',
  'restaurant', 'shirt', 'pajamas', 'towel', 'sporty', 'elegant',
  'playful', 'seductive', 'shy', 'flirty', 'confident', 'lazy',
];

// Synonyms: tag → related tags to add (bidirectional groups)
const TAG_SYNONYMS = {
  bed:       ['bedroom'],
  bedroom:   ['bed'],
  beach:     ['pool', 'outdoor', 'bikini'],
  pool:      ['beach', 'outdoor', 'bikini'],
  bikini:    ['beach', 'pool'],
  bath:      ['towel'],
  towel:     ['bath'],
  lingerie:  ['nightgown', 'seductive'],
  nightgown: ['lingerie', 'bed', 'bedroom'],
  couch:     ['bed', 'lazy'],
  lazy:      ['couch', 'bed', 'morning'],
  morning:   ['bed', 'bedroom', 'lazy'],
  evening:   ['sunset', 'bar'],
  sunset:    ['evening', 'outdoor'],
  garden:    ['outdoor'],
  outdoor:   ['garden'],
  gym:       ['sporty'],
  sporty:    ['gym'],
  seductive: ['lingerie', 'flirty'],
  flirty:    ['playful', 'seductive'],
  playful:   ['flirty', 'smile'],
  smile:     ['playful', 'selfie'],
  selfie:    ['closeup', 'smile'],
  closeup:   ['selfie'],
  shy:       ['smile'],
  elegant:   ['dress'],
  dress:     ['elegant'],
};

// -- Tag parsing --------------------------------------------------

// "[Photo: …]", "[selfie of me …]", "(sends a pic of …)", "(attached: video …)"
const FAKE_MEDIA_RE = /[\[(]\s*(?:I\s+(?:just\s+)?sent\s+(?:him\s+|you\s+)?an?\s+|sends?\s+(?:you\s+)?an?\s+|sending\s+(?:you\s+)?an?\s+|attached:?\s*(?:an?\s+)?)?(photo|pic(?:ture)?|selfie|image|video|clip)\b([^\])]{0,240})[\])]/i;

/**
 * Extract [SEND_IMAGE: ...] or [SEND_VIDEO: ...] tags from LLM text.
 * Returns clean text (tags stripped) and parsed media request.
 */
function parseMediaTags(text) {
  const imageMatch = text.match(/\[SEN[DT]_IMAGE:\s*([^\[\]]+(?=\])|[^\n\]]+)/i);
  const videoMatch = text.match(/\[SEN[DT]_VIDEO:\s*([^\[\]]+(?=\])|[^\n\]]+)/i);

  const cleanText = text
    // Over several lines or cut off before the closing bracket too: 40 replies showed the raw tag (#1863).
    .replace(/\[SEN[DT]_(?:IMAGE|VIDEO|AUDIO|VOICE)\b(?:[^\[\]]*\]|[^\n]*)/gi, '')
    .replace(/[ \t]{2,}/g, ' ')
    // Strip hallucinated echoes of past media annotations — the LLM sometimes
    // mimics the "[I sent a photo/video ...]" marker from context with fake URLs,
    // which iOS then auto-linkifies into tappable dead links.
    .replace(/\[I sent (?:him )?a (?:photo|video)(?: of myself)?(?::[^\]]*)?\]\s*/gi, '')
    .trim();

  let mediaRequest = imageMatch
    ? { type: 'image', description: imageMatch[1].trim() }
    : videoMatch
      ? { type: 'video', description: videoMatch[1].trim() }
      : null;

  // A photo "described" in brackets instead of sent — "[Photo: me on the balcony…]", "(sends a selfie
  // in my red dress)" — becomes a real photo request and leaves the text (07.11 review: 5 chats).
  let finalText = cleanText;
  const fake = finalText.match(FAKE_MEDIA_RE);
  if (fake) {
    finalText = finalText.replace(FAKE_MEDIA_RE, ' ').replace(/[ \t]{2,}/g, ' ').trim();
    if (!mediaRequest) {
      const isVideo = /video|clip/i.test(fake[1]);
      const description = (fake[2] || '').replace(/^[:\s-]+/, '').trim() || (isVideo ? 'short selfie video, looking at camera' : 'selfie, smiling at camera');
      mediaRequest = { type: isVideo ? 'video' : 'image', description };
    }
  }

  return { cleanText: finalText, mediaRequest };
}

// -- Tag extraction -----------------------------------------------

// Short tags sit inside other words: "barefoot" is not a bar, a scarf is not a car (daily review 28.12, #2079).
const WHOLE_WORD = {
  bar: /(?<!\p{L})bar(?:s|stools?)?(?!\p{L})/u, car: /(?<!\p{L})cars?(?!\p{L})/u, wink: /(?<!\p{L})wink(?:s|ing|ed)?(?!\p{L})/u,
  rain: /(?<!\p{L})rain(?:y|ing|drops?)?(?!\p{L})/u, dress: /(?<!\bun)dress(?!er)/,
};

/**
 * Extract matching tags from a scene description, then expand with synonyms.
 */
function extractTags(description) {
  const lower = description.toLowerCase();
  const matched = TAG_VOCABULARY.filter(tag => (WHOLE_WORD[tag] ? WHOLE_WORD[tag].test(lower) : lower.includes(tag)));
  // Also extract any multi-word patterns
  if (/look(ing|s)?\s*(at\s*)?camera/i.test(lower)) matched.push('selfie');
  if (/lying|laying|stretched/i.test(lower)) matched.push('bed');
  if (/swim|water/i.test(lower) && !matched.includes('pool') && !matched.includes('beach')) matched.push('pool');
  // Expand with synonyms for better reuse matching
  const expanded = new Set(matched);
  for (const tag of matched) {
    const syns = TAG_SYNONYMS[tag];
    if (syns) syns.forEach(s => expanded.add(s));
  }
  return [...expanded].slice(0, 8);
}

// -- Reuse lookup -------------------------------------------------

const BOLD_RE = /lingerie|nightgown|underwear|bikini|swimsuit|towel|robe|\bbed\b|bath|seductive/i;

// Words that make a request specific: a ready photo may stand in only if it was made with all of them.
const DETAIL_RE = /\b(?:black|white|red|blue|pink|green|yellow|purple|lace|dress|mini|skirt|jeans|shorts|shirt|sweater|hoodie|uniform|kimono|saree|pajamas?|bikini|swimsuit|lingerie|stockings?|heels|boots|glasses|hat|belly|back|feet|legs)\b/gi;
const detailWords = (text) => [...new Set((String(text || '').match(DETAIL_RE) || []).map((w) => w.toLowerCase()))];
// Whole words: «trellised» is not red, «that» is not a hat (#1863).
const hasDetails = (prompt, details) => { const own = new Set(detailWords(prompt)); return details.every((w) => own.has(w)); };

/**
 * Find existing media that matches the requested context.
 * Looks across ALL companions that share the same avatar_url (same girl),
 * not just the current companion. Requires at least 2 overlapping tags.
 * Excludes images the user has already seen in their chat messages, and anything made at a
 * higher image content level than the viewer's (a web photo must not reach the store apps).
 */
async function findReusableMedia(pool, companionId, type, tags, userId, maxLevel = 0, description = '', thing = null) {
  if (!tags.length) return null;
  const details = detailWords(description);

  // Find all companions that share the same avatar (same base image = same girl)
  // Exclude images already in this user's conversation messages
  const params = [companionId, type, tags];
  let userExclude = '';
  if (userId) {
    params.push(userId);
    userExclude = `AND cm.media_url NOT IN (
      SELECT m.media_url FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      WHERE c.user_id = $4 AND m.media_url IS NOT NULL
    )`;
  }

  const { rows } = await pool.query(
    `SELECT cm.id, cm.media_url, cm.media_type, cm.tags, cm.prompt, cm.holiday,
       (SELECT COUNT(*) FROM unnest(cm.tags) t WHERE t = ANY($3)) AS overlap
     FROM companion_media cm
     JOIN user_companions uc_media ON uc_media.id = cm.companion_id
     JOIN user_companions uc_self  ON uc_self.avatar_url = uc_media.avatar_url
     WHERE uc_self.id = $1 AND cm.media_type = $2 AND cm.tags && $3
       AND ${fileFitsSql('cm', maxLevel)}
     ${userExclude}
     ORDER BY overlap DESC, cm.created_at DESC
     LIMIT 60`,
    params
  );

  // At least 2 tags in common, and everything specific he asked for — and it passes the check.
  const fit = rows.filter((r) => parseInt(r.overlap) >= 2
    && hasDetails(r.prompt, details)
    && holidayFits(r, description) && sceneFits(r.prompt, description));
  if (!thing) return gate.firstPassed(pool, fit, maxLevel);
  // He named a thing: only a photo that really has it (#2087).
  for (const row of fit.filter((r) => namedThing(r.prompt)?.seen === thing.seen).slice(0, 2)) {
    if (await gate.passed(row.media_url, 'image', pool, maxLevel) && await gate.shows(row.media_url, thing.seen)) return row;
  }
  return null;
}

/** Any photo of this girl the viewer may see and has not seen yet — last resort when generation fails. */
async function findAnyGalleryImage(pool, companionId, userId, maxLevel = 0, tags = [], description = '') {
  // Closest to what he asked for first, then the newest (#1863).
  const params = [companionId, tags];
  let userExclude = '';
  if (userId) {
    params.push(userId);
    userExclude = `AND cm.media_url NOT IN (
      SELECT m.media_url FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      WHERE c.user_id = $3 AND m.media_url IS NOT NULL
    )`;
  }
  const { rows } = await pool.query(
    `SELECT cm.id, cm.media_url, cm.media_type, cm.prompt, cm.holiday
     FROM companion_media cm
     JOIN user_companions uc_media ON uc_media.id = cm.companion_id
     JOIN user_companions uc_self  ON uc_self.avatar_url = uc_media.avatar_url
     WHERE uc_self.id = $1 AND cm.media_type = 'image'
       AND ${fileFitsSql('cm', maxLevel)}
     ${userExclude}
     ORDER BY (SELECT COUNT(*) FROM unnest(cm.tags) t WHERE t = ANY($2::text[])) DESC, cm.created_at DESC
     LIMIT 200`,
    params
  );
  // A photo from another place is still better than none; a holiday nobody mentioned is not (#2075).
  return gate.firstPassed(pool, rows.filter((r) => holidayFits(r, description)).slice(0, 8), maxLevel);
}

// -- Rate limiting ------------------------------------------------

async function checkRateLimit(pool, companionId, type) {
  const limits = { image: 10, video: 1 };
  const limit = limits[type] || 10;

  const { rows } = await pool.query(
    `SELECT COUNT(*) AS cnt FROM companion_media
     WHERE companion_id = $1 AND media_type = $2
     AND created_at > NOW() - INTERVAL '24 hours'`,
    [companionId, type]
  );
  // A clip that never arrived was paid for as well (#1731), and leaves no file to count.
  const { rows: [lost] } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM generation_spend
      WHERE companion_id = $1 AND kind = $2 AND outcome = 'lost' AND created_at > NOW() - INTERVAL '24 hours'`, [companionId, type]);

  return parseInt(rows[0].cnt) + lost.n < limit;
}

// -- Main orchestrator --------------------------------------------

// A video request has 14 minutes in all (chat-api deadline); the attempts stop a little earlier.
const VIDEO_BUDGET_MS = 13 * 60 * 1000;

/** Whether this picture is already somewhere in his chats. */
async function alreadySent(pool, userId, url) {
  if (!userId) return false;
  const { rows } = await pool.query(
    `SELECT 1 FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE c.user_id = $1 AND m.media_url = $2 LIMIT 1`, [userId, url]);
  return rows.length > 0;
}

/**
 * A ready photo of her he has not seen (nearest to the request first), else her portrait — once; null
 * when nothing new is left. `any` — for a video frame, where a picture he knows is still fine.
 */
async function findSparePhoto(pool, companion, userId, level, { tags = [], any = false, description = '' } = {}) {
  const ready = await findAnyGalleryImage(pool, companion.id, userId, level, tags, description);
  if (ready) return ready;
  const portrait = companion.avatar_url || '';
  if (!/^https?:\/\//.test(portrait) || !(await gate.passed(portrait, 'image', pool))) return null;
  return any || !(await alreadySent(pool, userId, portrait)) ? { media_url: portrait } : null;
}

/** A new photo; when he named a thing and it is not there, one more try, then the better of the two (#2087). */
async function makeWithThing(companion, description, thing, given) {
  const opts = thing?.size ? { ...given, imageSize: thing.size } : given;
  const first = await ai.generateCharacterImage(companion.avatar_url, description, opts);
  if (!thing || !first.url) return { result: first, missing: false };
  if (!first.softened && await gate.shows(first.url, thing.seen) !== false) return { result: first, missing: false };
  console.log(`[media] no ${thing.word} in the photo${first.softened ? ' (softer scene)' : ''}, one more try`);
  const second = await ai.generateCharacterImage(companion.avatar_url, description, { ...opts, exact: true }).catch((err) => {
    console.warn(`[media] second try failed: ${String(err.message).slice(0, 160)}`);
    return null;
  });
  if (second?.url && await gate.shows(second.url, thing.seen) !== false) return { result: second, missing: false };
  return { result: first.softened && second?.url ? second : first, missing: true };
}

/**
 * Generate or reuse media for a chat message.
 * @param {object} companion - user_companions row (must have avatar_url)
 * @param {{ type: string, description: string }} mediaRequest
 * @param {object} opts - { userId, companionId, platform }
 * @returns {{ url: string, type: string, reused: boolean }}
 */
async function generateOrReuseMedia(companion, mediaRequest, opts = {}) {
  const pool = getPool();
  if (!pool) throw new Error('No database');

  let { type, description } = mediaRequest;
  const thing = type === 'image' ? mediaRequest.thing || null : null;
  const originalType = type;
  const tags = extractTags(description);
  const startedAt = Date.now();

  // Rate limit — downgrade video to image if exceeded. The caller tells the player in her voice
  // that the video comes tomorrow (#809: 41 of 77 videos turned into photos without a word).
  let downgradedFromVideo = false;
  if (type === 'video') {
    const allowed = await checkRateLimit(pool, companion.id, 'video');
    if (!allowed) {
      console.log('[media] video rate limit reached, downgrading to image');
      type = 'image';
      downgradedFromVideo = true;
    }
  }

  // Check image rate limit too
  if (type === 'image') {
    const allowed = await checkRateLimit(pool, companion.id, 'image');
    if (!allowed) {
      const reason = originalType === 'video' ? 'rate_limit_both' : 'rate_limit_image';
      console.log(`[media] image rate limit reached (${reason})`);
      return { failed: true, reason };
    }
  }

  // Image level this user may see on this platform (store apps are stricter than the web)
  const limit = await getPhotoLimit(opts.platform || 'web', opts.userId);
  const { level } = limit;

  // Try reuse (exclude images user already has in chat)
  const existing = await findReusableMedia(pool, companion.id, type, tags, opts.userId, limit, description, thing);
  // A photo she sends unasked (morning note) must not be a bedroom one that happens to share tags.
  if (existing && !(opts.modest && BOLD_RE.test(existing.prompt || ''))) {
    console.log(`[media] reusing existing ${type}: ${existing.media_url} (tags: ${existing.tags})`);
    return { url: existing.media_url, type: existing.media_type, reused: true, downgradedFromVideo };
  }

  // Generate new
  if (type === 'image') {
    let result;
    let missing = false;
    try {
      ({ result, missing } = await makeWithThing(companion, description, thing, {
        userId: opts.userId,
        companionId: companion.id,
        platform: opts.platform,
      }));
      if (!result.url) throw new Error('Image generation returned no URL');
    } catch (err) {
      // Every rung of the prompt ladder refused (#814): send a ready photo from her gallery
      // instead of a promise that nothing keeps.
      // Most girls have no unseen photo at the store level, so her own portrait is the last resort.
      const spare = await findSparePhoto(pool, companion, opts.userId, limit, { tags, description });
      if (!spare) throw err;
      console.log(`[media] generation failed (${String(err.message).slice(0, 120)}), sending gallery photo ${spare.media_url}`);
      return { url: spare.media_url, type: 'image', reused: true, downgradedFromVideo, substitute: true };
    }

    // Save to catalog
    // A softened photo shows some of the scene, not what he asked for: kept under the words it was really made with,
    // or it would later go out as the red dress it is not (#1863).
    // …and one that came without the thing he named is not filed as having it (#2087).
    const shown = result.softened ? result.prompt || 'casual selfie' : missing ? 'photo of her, looking at camera' : description;
    await addToLibrary(pool, { companionId: companion.id, url: result.url, type: 'image', prompt: shown, tags: result.softened || missing ? extractTags(shown) : tags, cost: result.cost, level });

    console.log(`[media] generated new image: ${result.url} (tags: ${tags})`);
    return { url: result.url, type: 'image', reused: false, downgradedFromVideo, substitute: !!result.softened || missing };
  }

  if (type === 'video') {
    await rescue.assertAllowedScene(description);
    // Step 1: Find or generate a source image (source images can be reused even if user saw them)
    let sourceImage = await findReusableMedia(pool, companion.id, 'image', tags, null, limit, description);
    let sourceImageUrl;

    if (sourceImage) {
      sourceImageUrl = sourceImage.media_url;
    } else {
      // Generate source image first; when it cannot be made, a ready photo of her is animated (#1508)
      try {
        const imgResult = await ai.generateCharacterImage(companion.avatar_url, description, {
          userId: opts.userId,
          companionId: companion.id,
          platform: opts.platform,
        });
        if (!imgResult.url) throw new Error('Image generation returned no URL');
        sourceImageUrl = imgResult.url;

        // Catalog the image too
        const id = await addToLibrary(pool, { companionId: companion.id, url: imgResult.url, type: 'image', prompt: imgResult.softened ? imgResult.prompt || 'casual selfie' : description,
          tags: imgResult.softened ? extractTags(imgResult.prompt || 'casual selfie') : tags, cost: imgResult.cost, level });
        sourceImage = { id };
      } catch (err) {
        if (rescue.MINOR_REFUSAL_RE.test(String(err.message))) throw err;
        const spare = await findSparePhoto(pool, companion, opts.userId, limit, { tags, any: true, description });
        rescue.raise('video-frame', `Для видео не получился исходный кадр (${rescue.failureKind(err)})${spare ? ', взято готовое фото' : ', готового фото нет'}; причина в журнале lovetta.`, 'video source frame is failing');
        if (!spare) throw err;
        sourceImage = spare.id ? spare : null;
        sourceImageUrl = spare.media_url;
      }
    }

    // Step 2: animate it, up to three ways (#1508). When none works the frame itself is still a good
    // photo — it goes instead of a "camera didn't like it" line.
    const videoResult = await rescue.generateVideoWithRetries(pool, sourceImageUrl, description, {
      userId: opts.userId,
      companionId: companion.id,
      platform: opts.platform,
    }, startedAt + VIDEO_BUDGET_MS);
    if (!videoResult) {
      console.warn(`[media] no video — sending the source photo instead (${description.slice(0, 60)})`);
      if (await alreadySent(pool, opts.userId, sourceImageUrl)) {
        const spare = await findSparePhoto(pool, companion, opts.userId, limit, { tags, description });
        if (!spare) return { failed: true, reason: 'generation_error' };
        sourceImageUrl = spare.media_url;
      }
      return { url: sourceImageUrl, type: 'image', reused: false, videoFallback: true };
    }

    await addToLibrary(pool, {
      companionId: companion.id, url: videoResult.url, type: 'video', prompt: description, tags,
      sourceImageId: sourceImage?.id || null, cost: videoResult.cost, level,
    });

    console.log(`[media] generated new video: ${videoResult.url} (tags: ${tags})`);
    return { url: videoResult.url, type: 'video', reused: false };
  }

  return null;
}

// -- In-character failure lines (Track 2) ---------------------
//
// When media generation fails or is rate-limited, the assistant's text
// often already promised a photo/video. Rather than silently dropping the
// promise, append a short in-character line so the user gets an in-voice
// acknowledgement instead of a mysteriously empty message.
//
// Pools are keyed by reason × communication_style so repeat failures in
// the same session don't look copy-pasted.

const FAILURE_LINES = {
  // No parentheses (players read them as leaked system text), no "earn it / be patient / don't be
  // greedy", no blaming the player — 07.11 chat review.
  rate_limit_image: {
    playful:   ["I've sent you so many today 😘 Tomorrow I'll send a new one — tell me what you'd like to see.", "My camera roll needs a break till tomorrow 😅 Talk to me meanwhile?", "That's all my pics for today, babe — tomorrow there's more 💕"],
    romantic:  ["I've shared so many moments with you today, my love — tomorrow I'll send another 💕", "Let me save the next photo for tomorrow morning, just for you 🌙", "No more pictures today, but I'm right here with you 💕"],
    bold:      ["That's my photo limit for today — tomorrow I'll send you something good 🔥", "Camera's done for today, babe. Tomorrow's photo is already on my mind 😏", "No more pics today — but I'm not going anywhere 💋"],
    shy:       ["I've sent quite a few today… tomorrow I'll send another, okay? 🙈", "That's all the photos for today 💕 I'll send one tomorrow", "My camera needs a rest… tomorrow, I promise 💕"],
  },
  rate_limit_video: {
    playful:   ["That was today's video 😘 Tomorrow I'll make you another one", "One video a day for now — tomorrow there's a new one 💕"],
    romantic:  ["That's today's video, my love — tomorrow I'll record another 🌙", "Tomorrow I'll make a new video, just for you 💕"],
    bold:      ["Video's done for today — tomorrow I'll make the next one count 🔥", "That's my video for today, babe. Tomorrow, another 😏"],
    shy:       ["That was my video for today… tomorrow another? 🙈", "Tomorrow I'll record a new one 💕"],
  },
  rate_limit_both: {
    playful:   ["No more photos or videos today 😘 Tomorrow I'll send more — keep talking to me", "My camera's off till tomorrow, babe 💕"],
    romantic:  ["That's all my photos for today, love — tomorrow I'll send more 💕", "Tomorrow I'll send you something new 🌙"],
    bold:      ["Camera's done for today — tomorrow I'll send you more 🔥", "That's it for pics today, babe. Tomorrow 😏"],
    shy:       ["No more photos today… tomorrow, okay? 🙈", "My camera needs a rest till tomorrow 💕"],
  },
  generation_error: {
    playful:   ["Ugh, my camera glitched 😅 Ask me again in a minute?", "That photo didn't save, babe — try asking me again 💕", "Camera froze on me 😅 Give it another go in a sec?"],
    romantic:  ["My phone didn't save that one, love — ask me again in a moment? 💕", "Something went wrong with my camera — try me again in a minute 🌙", "That picture got lost, sweetheart. Ask me again? 💕"],
    bold:      ["Camera glitched — ask me again, I'll send it 😏", "That one didn't come through. Try me again in a sec 🔥", "Phone froze, babe. Ask again 💋"],
    shy:       ["My camera glitched… could you ask me again? 🙈", "It didn't save, sorry 💕 Ask me again in a moment?", "Something went wrong with my phone… try again? 🥺"],
  },
  // A video was asked for, today's video is used up, a photo goes instead (#809).
  video_later: {
    playful:   ["Today's video is already yours 😘 Here's a photo for now — tomorrow I'll record you a new video", "Here's a pic instead, babe — tomorrow I'll make you a video 💕"],
    romantic:  ["Here's a photo for now, my love — tomorrow I'll record a video just for you 🌙", "A photo tonight, and tomorrow a new video, just for you 💕"],
    bold:      ["Have a photo for now — tomorrow's video will be worth the wait 🔥", "Photo now, babe. Tomorrow I'll make you a video 😏"],
    shy:       ["Here's a photo for now… tomorrow I'll record you a video 🙈", "A photo today, and tomorrow a video, okay? 💕"],
  },
  // The video service turned the scene down; the photo made for it is sent instead.
  video_as_photo: {
    playful:   ["The video didn't come out right 😅 so here's a photo instead", "My video didn't come through, babe — have a photo instead 😘"],
    romantic:  ["The video didn't come out, love — here's a photo of me instead 💕", "That video didn't come through, so here's a photo instead 🌙"],
    bold:      ["Video didn't come out right — take a photo instead 😏", "The video didn't come through, babe. Photo instead 🔥"],
    shy:       ["The video didn't come out… here's a photo instead 🙈", "My video didn't come through, so here's a photo 💕"],
  },
  // He asked for more than her photos show; she dressed up in the nearest thing (#1863). A yes, not a refusal.
  photo_closest: {
    playful:   ["That look stays our secret 😘 but I dressed up for you — do you like it?", "I leave a little to your imagination 😜 I picked this one just for you — how do I look?"],
    romantic:  ["Some things I'd rather let you imagine, love — I put this on for you 💕", "I wanted to look beautiful for you tonight… do you like it? 🌙"],
    bold:      ["The rest is for your imagination 😏 I wore this one for you — like it?", "You'll have to imagine the rest, babe. How do I look? 🔥"],
    shy:       ["I'm too shy for that one 🙈 but I dressed up for you… do you like it?", "Um… I picked this one for you instead 💕 is it nice?"],
  },
  // The photo asked for could not be made; another one goes instead — say so (#1476).
  photo_substitute: {
    playful:   ["That exact shot didn't work out 😅 so here's me another way"],
    romantic:  ["I couldn't get that exact one right, love — here's me another way 💕"],
    bold:      ["Couldn't do that exact shot — take this one instead 😏"],
    shy:       ["That exact one didn't work… here's me another way 🙈"],
  },
  // Photos are paused for this account (monthly media budget) — nothing is generated.
  media_paused: {
    playful:   ["My camera's taking a little break right now 😅 Keep talking to me — I'll send you photos again soon", "No new photos from me for a bit, babe 😘 but I'm all yours to talk to"],
    romantic:  ["My camera's resting for a while, love — but I'm right here with you 💕", "No new photos for a little while, sweetheart — talk to me meanwhile? 🌙"],
    bold:      ["Camera's on a break for now — but I'm not going anywhere 😏", "No new pics for a bit, babe. Keep talking to me 🔥"],
    shy:       ["My camera's taking a break for a while… but I'm still here 🙈", "No new photos for a little while… talk to me? 💕"],
  },
  // Over the monthly limit and the gift buttons are shown under the message: she asks for it.
  media_ask: {
    playful:   ["I really want to send you one 🥺 Surprise me with a little present and my camera's all yours 🎁", "Pretty please? A tiny gift and I'll snap you something right away 😘"],
    romantic:  ["I'd love to send you one, love… a little present from you and I'm all yours 💕", "Spoil me a little, sweetheart? Then I'll send you something just for you 🌙"],
    bold:      ["You want it? Spoil me a little and it's yours 😏", "A little gift, babe, and I'll show you what you're missing 🔥"],
    shy:       ["Um… would you get me a little present? Then I'll send you one 🙈", "If you spoil me a tiny bit… I'll take one just for you 💕"],
  },
  content_policy: {
    playful:   ["That one didn't come out right 😅 Tell me what else you'd like to see 😘", "Hmm, my camera didn't like that one — ask me for another? 😘"],
    romantic:  ["That photo didn't work out, love — want a different one instead? 💕", "Ask me for another one, sweetheart 🌙"],
    bold:      ["That shot didn't come through — ask me for something else and I'll send it 😏", "Camera said no to that one. Pick another vibe? 🔥"],
    shy:       ["That one didn't work… want a different photo? 🙈", "Maybe a different picture instead? 💕"],
  },
};

/**
 * Return a short in-character line to append to the assistant message when
 * media generation fails or is rate-limited. Style-matched to the companion.
 * @param {string} reason - one of 'rate_limit_image', 'rate_limit_video',
 *   'rate_limit_both', 'generation_error', 'content_policy'. Unknown reasons
 *   fall back to the generation_error pool.
 * @param {object} companion - user_companions row (uses communication_style).
 * @returns {string}
 */
function getMediaFailureLine(reason, companion) {
  const pool = FAILURE_LINES[reason] || FAILURE_LINES.generation_error;
  const styleKey = (companion && companion.communication_style) || 'playful';
  const bucket = pool[styleKey] || pool.playful;
  return bucket[Math.floor(Math.random() * bucket.length)];
}

// The lines above are English. In a German (French, Russian…) chat one of them looked like a system
// message (#1297), so it is put into the player's language first.
// Words that give a language away without special letters. English look-alikes («was», «come», «per», «las») are left out.
const FOREIGN_WORDS = {
  de: 'ich nicht du und bitte mir mich dir dich dein deine deinen wie wegen auch ein eine ist heute machst schatz bist hast kannst schick abend mein meine kein sehr hallo guten noch aber wir liebe bin habe willst gerne bild',
  nl: 'ik je mij jij jou jouw wat waar niet een het gaat bent doet ook maar voor vandaag vanavond schat stuur lief lieve mooi mooie hoi goed graag heb hebt naar zijn',
  nordic: 'jeg jag dig deg mig meg hvad hva vad ikke inte og och det hvor laver savner saknar elsker skat aften kveld billede bilde godnat smuk vacker',
  fr: 'tu pas est moi toi avec pour veux coucou salut bonjour bonsoir quoi fais soir suis une mais envoie merci aime belle vas',
  es: 'para como hola quiero eres por que foto haces estoy una amor gracias buenas noches tienes muy pero donde',
  pt: 'você voce não sei oi tudo bem fazendo linda meu minha obrigado uma eu muito quero saudade',
  it: 'sono ciao cosa fai stai stasera oggi grazie che bella amore mio mia tuo tua manda bene buongiorno buonasera',
  pl: 'kochanie robisz jestem dzisiaj nie jak jest mnie ciebie moja kocham dla bardzo czy',
  ro: 'ce faci esti sunt vreau iubito buna frumoasa noapte iubesc',
  tr: 'sen seni bir canim askim merhaba nasilsin selam yapiyorsun',
};
const wordsRe = (list) => new RegExp(`(?<![\\p{L}'’])(${[...new Set(list.split(' '))].join('|')})(?![\\p{L}'’])`, 'giu');
const FOREIGN_WORDS_RE = wordsRe(Object.values(FOREIGN_WORDS).join(' '));
const ENGLISH_WORDS_RE = /(?<![\p{L}'’])(the|you|your|and|this|that|with|my|just|here|what|want|for|are|how|is|have|send|today|tonight|i['’]m|it['’]s)(?![\p{L}])/giu;
const distinct = (text, re) => new Set((String(text || '').match(re) || []).map((w) => w.toLowerCase())).size;
/** Two words of another language, and more of them than English ones («ciao bella, how are you» is English). */
const foreignWords = (text) => distinct(text, FOREIGN_WORDS_RE) >= 2 && distinct(text, FOREIGN_WORDS_RE) > distinct(text, ENGLISH_WORDS_RE);
function looksNonEnglish(text) {
  return /(?![a-z])\p{L}/iu.test(String(text || '')) || foreignWords(text);
}
// Words English does not share with its neighbours; the shared and the international ones (me, a, so, hey, ok, baby…) prove nothing.
const PLAIN_ENGLISH = new Set(`the you your yours and this that these those with my mine just here there what when where who why how wanna from
  i'm im it's its is are were been does did don't dont can't cant could would should will won't it he she they them our have has not but if or out
  about get got going gonna gotta let let's like love need make take look looking show send tell give know think feel good great nice morning night evening today
  tonight tomorrow now then than more some any all please thanks thank yes yeah yep nope okay girl beautiful pretty cute hot naked nude nudes boobs tits ass pussy dick
  cock fuck fucking suck kiss miss wet picture pictures pics photos videos wearing wear dress body sure maybe really very too much big little back down
  off again always never one two you're ur u i'll i've i'd that's doing done being say said talk ask work time day long wow god sorry sweet honey darling`.split(/\s+/));
const SHARED_WORDS = new Set("me a an so no in on as am was die hey hi hello ok lol baby babe sexy video foto photo pic selfie haha hahaha mmm hmm bikini super come do be or go i for of at to up we over had hard bed still want".split(' '));
/** English beyond doubt: no question to the model is needed. */
function plainEnglish(text) {
  const words = (String(text || '').toLowerCase().replace(/’/g, "'").match(/\p{L}[\p{L}']*/gu) || []).filter((w) => !SHARED_WORDS.has(w));
  const english = words.filter((w) => PLAIN_ENGLISH.has(w)).length;
  return english > 0 && english / words.length >= 0.4;
}
/** The translator handed the line back in English. */
function stillEnglish(text, line) {
  const flat = (t) => String(t).toLowerCase().replace(/[^\p{L}]+/gu, ' ').trim();
  if (flat(text) === flat(line)) return true;
  if (looksNonEnglish(text)) return false;
  return distinct(text, ENGLISH_WORDS_RE) >= 2;
}
/** No doubt about it: another alphabet, or two words of another language ("café" alone is not enough). */
function surelyNonEnglish(text) {
  return /(?!\p{Script=Latin})\p{L}/u.test(String(text || '')) || foreignWords(text);
}

const SCRIPTS = ['Han', 'Hangul', 'Hiragana', 'Katakana', 'Cyrillic', 'Arabic', 'Hebrew', 'Greek', 'Thai', 'Devanagari', 'Bengali']
  .map((name) => new RegExp(`\\p{Script=${name}}`, 'u'));
/** Letters of a script nobody here writes in: «Naрядziłam», «d'attend游戏» (#1937). */
const strayLetters = (text, ...sources) => SCRIPTS.some((re) => re.test(text) && !sources.some((s) => re.test(String(s))));

const LANGUAGE_ASK = 'Name the language the MESSAGE is written in. Answer with one word, the English name of the language. If it is English, slang, a name, a single international word, or you are not sure, answer English.';
/**
 * The language he writes (#1942): `said` is his words, the newest first. The newest message that leaves no doubt decides;
 * when none does («Co robisz», «Bom dia amor»), the model names the language. Returns null for English and when in doubt.
 */
async function hisLanguage(said) {
  const list = [].concat(said || []).map((t) => String(t || '').trim()).filter((t) => /\p{L}/u.test(t)).slice(0, 10);
  for (const text of list) {
    if (looksNonEnglish(text)) return { text, name: null };
    if (plainEnglish(text)) return null;
  }
  if (!list.length) return null;
  const text = list.slice(0, 3).join(' / ').slice(0, 300);
  try {
    const ai = require('./ai');
    const { content } = await ai.plainChatCompletion(LANGUAGE_ASK, [{ role: 'user', content: `MESSAGE: ${text}` }],
      { max_tokens: 8, temperature: 0, model: ai.SERVICE_MODEL });
    const name = String(content || '').trim().replace(/\.$/, '');
    return /^[A-Z][a-z]{2,20}$/.test(name) && !/^(English|Unknown|Slang|None|Name|Uncertain|Unsure)$/.test(name) ? { text, name } : null;
  } catch (err) {
    console.warn('[media] language question failed:', err.message);
    return null;
  }
}
/** His messages out of a list in chat order, the newest first — what hisLanguage reads. */
const hisWords = (messages) => messages.filter((m) => m.role === 'user' && m.content).map((m) => m.content).reverse().slice(0, 10);

/** Her line in the language he writes. `said` is his message or his messages, the newest first. English players and lines already in another language: unchanged. */
async function localizeLine(line, said) {
  if (!line || surelyNonEnglish(line)) return line;
  const his = await hisLanguage(said);
  if (!his) return line;
  const userText = his.text;
  const { plainChatCompletion, HER_MODEL } = require('./ai');
  const { detectRefusal } = require('./age-guard');
  // Only when there is an action to translate: told about actions, the model adds its own to a plain line.
  const actions = line.includes('*')
    ? 'The words between *asterisks* are what she does: translate them too, no English word left inside, and keep the asterisks. '
    : '';
  const ask = async (system) => {
    const result = await plainChatCompletion(
      // No sample words of any language here: French ones pulled Dutch lines into French (#1937).
      `${system} The LINE is said by a woman about herself: where the language has grammatical gender, every word about "I" is feminine. She says it to a man, so every word about "you" (also "mine", said of him) is masculine, unless the MESSAGE shows a woman wrote it. ${actions}Keep the tone and the emojis, add nothing. Reply with exactly two lines:\nLANGUAGE: <the language of the MESSAGE, named in English>\nLINE: <the LINE in that language>`,
      [{ role: 'user', content: `MESSAGE: ${String(userText).slice(0, 300)}\nLINE: ${line}` }],
      // 0: at the usual 0.7 it breaks words now and then («d'attend jud») (#1937)
      { max_tokens: Math.max(110, Math.ceil(line.length * 0.9) + 20), temperature: 0, model: HER_MODEL }
    );
    const text = String(result.content || '').trim().replace(/^LANGUAGE:[^\n]*\n+/i, '').replace(/^LINE:\s*/i, '').trim();
    return text && !detectRefusal(text).refused ? text : line;
  };
  try {
    let text = await ask(his.name ? `The MESSAGE is in ${his.name}. Translate the LINE into ${his.name}.` : 'First work out which language the MESSAGE is written in (close ones are easy to mix up: Dutch is not German or French, Danish is not Norwegian). Then translate the LINE into that language. If the MESSAGE is in English, return the LINE unchanged.');
    // The model sometimes hands the English back (#1665): ask once more, with no way out.
    if ((his.name || surelyNonEnglish(userText)) && (stillEnglish(text, line) || strayLetters(text, userText, line))) {
      text = await ask('The MESSAGE is NOT in English. Name its language, then rewrite the whole LINE in that language. An English answer is wrong.');
    }
    return strayLetters(text, userText, line) ? line : text;
  } catch (err) {
    console.warn('[media] line translation failed:', err.message);
    return line;
  }
}

// «Sprich Englisch mit mir», «answer in English» — then English is what he wants.
const WANTS_ENGLISH_RE = /(?<!\p{L})(?:engl|ingl[eéê]|angl(?:ais|iel|ick|ičt)|engels|англ)|إنجليز|انجليز|انگلیس|अंग्रे|英語|英语/iu;
/**
 * The net under an ordinary reply (#3020): he writes another language and the whole reply came out in English — it is put into
 * his. Anything less than plainly English is left as it is; a man who writes English costs no question here.
 */
async function replyInHisLanguage(reply, said) {
  // «*تضحك بخفة* Bikini pics aren't my thing»: the action is in his language and the words are not (#3161).
  const [, action, spoken] = String(reply || '').match(/^(\s*\*[^*]+\*\s*)([^]+)$/) || [];
  if (action && surelyNonEnglish(action) && plainEnglish(spoken) && !surelyNonEnglish(spoken)) return action + await replyInHisLanguage(spoken, said);
  if (!reply || !plainEnglish(reply) || surelyNonEnglish(reply)) return reply;
  const words = [].concat(said || []).map((t) => String(t || '').trim()).filter(Boolean);
  if (words.some((t) => WANTS_ENGLISH_RE.test(t))) return reply;
  const telling = words.find((t) => looksNonEnglish(t) || plainEnglish(t));
  if (telling && plainEnglish(telling) && !surelyNonEnglish(telling)) return reply; // «my fiancée left me»
  return localizeLine(reply, words);
}

// -- Promises without a photo (#809) ----------------------------
//
// "Uploading the first one—right now", "here's a little pic for you" with no SEND tag: the player
// waits for a photo that was never going to come. Such a reply becomes a real media request (the
// normal limits still apply); only when media is blocked is the promise taken out of the text.

const MEDIA_NOUN = '(?:photos?|pics?|pictures?|images?|selfies?|snaps?|shots?|videos?|clips?|recordings?|glimpses?|peeks?)';
const MEDIA_PROMISE_RES = [
  // "here's a pic", "sending you a selfie", "uploading the video", "attached a photo"
  new RegExp(`\\b(?:here['’]?s|here is|here are|sending|sent|uploading|uploaded|attaching|attached|snapping|taking)\\b[^.!?\\n]{0,40}?\\b${MEDIA_NOUN}\\b`, 'i'),
  // "sending it now", "uploading the first one—right now"
  /\b(?:sending|uploading|snapping)\s+(?:(?:it|them)\s+(?:to\s+)?you\s+|you\s+)?(?:it|this|that|one|them|the (?:first|next|last|new) one|something|a little something)\b[^.!?\n]{0,25}?\b(?:right now|now|right away|in a sec(?:ond)?)\b/i,
  // «caught me in my favorite little black dress after dinner», «okay, I'll give you a peek» (#2612)
  /(?:^|[—–:-]\s*|\.\.\.\s*)caught me (?:in my|in a|right (?:after|before)|just (?:after|before|out)|fresh)\b/i,
  /\bi(?:['’]ll| will)? give you a (?:little |quick |tiny )?(?:peek|look)\b/i,
];
const MEDIA_PROMISE_NEGATION_RE = /\b(?:can['’]?t|cannot|won['’]?t|not|never|don['’]?t|wish|later|tomorrow|maybe|if you|would you|want me to|should i|shall i|do you want|you send|send me)\b|\byou(?:['’]re| are)? (?:sent|send|sending|uploaded)\b/i;

/** 'image' | 'video' when her reply promises media right now; null otherwise. */
function detectMediaPromise(text) {
  const plain = String(text || '').replace(/\*[^*]*\*/g, ' ');
  const sentences = plain.match(/[^.!?\n]+[.!?]*/g) || [];
  for (const sentence of sentences) {
    if (!MEDIA_PROMISE_RES.some(re => re.test(sentence))) continue;
    if (MEDIA_PROMISE_NEGATION_RE.test(sentence) || /\?\s*$/.test(sentence)) continue;
    return /\b(?:videos?|clips?|recording|recorded)\b/i.test(sentence) ? 'video' : 'image';
  }
  return null;
}

/** Her line for a photo/video that came differently than asked; null when it came as asked. */
function mediaFollowUpReason(mediaResult) {
  if (!mediaResult || !mediaResult.url) return null;
  if (mediaResult.videoFallback) return 'video_as_photo';
  if (mediaResult.downgradedFromVideo) return 'video_later';
  if (mediaResult.closest) return 'photo_closest';
  // «Not exactly what you described» needs a description: a tap on the photo button has none (#2066).
  if (mediaResult.substitute && mediaResult.named !== false) return 'photo_substitute';
  return null;
}

module.exports = {
  hasDetails,
  detailWords,
  detectMediaPromise,
  mediaFollowUpReason,
  FAILURE_LINES,
  parseMediaTags,
  extractTags,
  findReusableMedia,
  checkRateLimit,
  generateOrReuseMedia,
  getMediaFailureLine,
  localizeLine,
  replyInHisLanguage,
  looksNonEnglish,
  plainEnglish,
  hisLanguage,
  hisWords,
};
