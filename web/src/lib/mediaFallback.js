import { apiUrl } from './api'

const STORAGE_RE = /^https:\/\/pub-[0-9a-f]{32}\.r2\.dev\/(?=(?:images|videos|avatars)\/)/

/** The same photo, portrait or video through our own server; null when the address is not the storage's. */
export const ownMediaUrl = (url) => (STORAGE_RE.test(url || '') ? String(url).replace(STORAGE_RE, apiUrl('/api/media-file/')) : null)

/**
 * Some networks close the storage's address: the app works, and not one picture comes (#2946). Whatever <img> or <video>
 * did not load from there is asked for once more through our server, on every screen. The screen hears of a failure only
 * when that did not help either.
 */
export function rescueMedia(target = window) {
  target.addEventListener('error', (event) => {
    const el = event.target
    if (!(el instanceof HTMLImageElement || el instanceof HTMLVideoElement)) return
    const own = ownMediaUrl(el.getAttribute('src'))
    if (!own) return
    event.stopImmediatePropagation()
    el.src = own
    if (el instanceof HTMLVideoElement && el.poster) el.poster = ownMediaUrl(el.poster) || el.poster
    if (el instanceof HTMLVideoElement && el.autoplay) el.play().catch(() => {})
  }, true)
}
