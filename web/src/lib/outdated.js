const KEY = 'reloaded_outdated_at'

/**
 * The app stays open for days; a release replaces its files, and a part loaded later (purchases, Apple
 * sign-in, notifications) is no longer there. Take the new version instead of failing on every tap.
 * Not more than once in a minute: a file missing from the new version too must not reload for ever.
 */
export function reloadWhenOutdated(win = window) {
  win.addEventListener('vite:preloadError', (event) => {
    if (win.navigator.onLine === false) return
    try {
      if (Date.now() - Number(win.sessionStorage.getItem(KEY) || 0) < 60000) return
      win.sessionStorage.setItem(KEY, String(Date.now()))
    } catch { return }
    win.location.reload()
  })
}
