// The store's own rating window (#1587), offered after a pleasant moment: she has just sent a
// photo to someone who has been talking with her for a while. The stores decide whether it
// appears; we ask no more than once in three months and never ask how he feels first.
import { isCapacitor } from './platform'

const KEY = 'lovetta-review-asked'
export const REVIEW_AFTER_MESSAGES = 10
const AGAIN_AFTER_MS = 90 * 24 * 3600000

export function reviewDue({ userMessages, lastAsked, now = Date.now() }) {
  return userMessages >= REVIEW_AFTER_MESSAGES && now - (Number(lastAsked) || 0) > AGAIN_AFTER_MS
}

export async function maybeAskForReview(userMessages) {
  if (!isCapacitor()) return
  try {
    if (!reviewDue({ userMessages, lastAsked: localStorage.getItem(KEY) })) return
    const { InAppReview } = await import('@capacitor-community/in-app-review')
    localStorage.setItem(KEY, String(Date.now()))
    // Let him look at the photo first.
    setTimeout(() => { InAppReview.requestReview().catch(() => {}) }, 6000)
  } catch {}
}
