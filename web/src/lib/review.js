// The store's own rating window. It is offered only to someone who is using the app right now and has
// just had a good result (tracker #1761) — never on opening a screen, never by the number of days.
// Apple forbids custom review prompts and filtered feedback (5.6.1): the app never asks how many
// stars first, and the store itself decides whether the window appears.
import { isCapacitor } from './platform'
import { storeReviewUrl } from './appStore'

const ASKED_KEY = 'lovetta-review-asked-at'
const AGAIN_AFTER_MS = 90 * 24 * 3600000
const SHOW_AFTER_MS = 6000 // let him look at the photo first

/**
 * sentNow — messages he wrote himself since he opened this chat, sentTotal — in the whole talk,
 * photo — her reply came with a photo or video.
 */
export function reviewDue({ sentNow, sentTotal, photo, lastAsked, now = Date.now() }) {
  if (now - (Number(lastAsked) || 0) <= AGAIN_AFTER_MS) return false
  return sentTotal >= 10 && sentNow >= (photo ? 5 : 15)
}

/** Her reply to him has just arrived. */
export function maybeAskForReview({ sentNow, sentTotal, photo }) {
  if (!isCapacitor() || waiting) return
  if (reviewDue({ sentNow, sentTotal, photo, lastAsked: localStorage.getItem(ASKED_KEY) })) askSoon()
}

/** Shows the store's window a little later, unless he is in the middle of typing something. */
let waiting = false
function askSoon() {
  waiting = true
  setTimeout(async () => {
    waiting = false
    try {
      const field = document.activeElement
      if (document.hidden || field?.value) return
      const { InAppReview } = await import('@capacitor-community/in-app-review')
      await InAppReview.requestReview()
      // Only now: a build without this window (before the next store release) keeps its turn.
      localStorage.setItem(ASKED_KEY, String(Date.now()))
    } catch {}
  }, SHOW_AFTER_MS)
}

/** The user chose to rate the app himself (Profile): this app's page in the store. */
export async function openStoreReview() {
  try {
    const { Browser } = await import('@capacitor/browser')
    await Browser.open({ url: storeReviewUrl(), presentationStyle: 'popover' })
  } catch {
    window.open(storeReviewUrl(), '_blank')
  }
}
