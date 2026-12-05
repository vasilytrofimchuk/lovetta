/**
 * One subscription check for every paid AI feature besides the chat message itself — the photo
 * request, voice playback, voice input and «imagine her personality» (card #538).
 *
 * The message route already refused users without a subscription, but these four called the AI with
 * no check at all, so a fresh account could get replies and pictures for free through «send a photo»
 * (17.11: 38 scripted mailinator accounts). Same decision as the message: checkAccess — the hard
 * paywall for post-cutover users, the legacy free caps for grandfathered ones.
 */

const { getUserSubscription, isSubscriptionActive } = require('./billing');
const { checkAccess } = require('./consumption');
const { logEvent, EVENT_TYPES } = require('./events');

/** @returns {Promise<{blocked: boolean, reason: string|null, code: string|null}>} */
async function paidFeatureAccess(userId, source, deps = {}) {
  const getSub = deps.getUserSubscription || getUserSubscription;
  const isActive = deps.isSubscriptionActive || isSubscriptionActive;
  const access = deps.checkAccess || checkAccess;
  const log = deps.logEvent || logEvent;

  const sub = await getSub(userId);
  const result = await access(userId, isActive(sub));
  if (result.blocked) log(userId, EVENT_TYPES.PAYWALL_BLOCKED, { source, reason: result.reason });
  return result;
}

module.exports = { paidFeatureAccess };
