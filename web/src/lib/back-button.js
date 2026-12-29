import { useEffect, useRef } from 'react'

/**
 * Android's own «back» (button or gesture), tracker #2198. By default it walks the page history, where
 * the sign-up screens still are: from the plans it went /signup → /welcome and the plans opened again,
 * and inside the girl picker it threw the person out and lost the choice.
 *
 * A screen with its own idea of «back» registers it with useBackButton; the last one mounted wins.
 */
const handlers = []

export function useBackButton(handler) {
  const latest = useRef(handler)
  latest.current = handler
  useEffect(() => {
    const entry = () => latest.current()
    handlers.push(entry)
    return () => { handlers.splice(handlers.indexOf(entry), 1) }
  }, [])
}

/** What «back» does on a path no screen handles itself: 'leave' the app, 'history', or a path to go to. */
export function backFor(path, signedIn, canGoBack) {
  if (path === '/' || path === '/welcome') return 'leave'
  if (!signedIn) return canGoBack ? 'history' : 'leave'
  if (path.startsWith('/chat/')) return '/'
  return canGoBack ? 'history' : '/'
}

export async function minimizeApp() {
  const { App } = await import('@capacitor/app')
  return App.minimizeApp()
}

/** state() → { path, signedIn }. Returns a function that stops listening. */
export function setupBackButton(navigate, state) {
  let stopped = false
  let handle = null
  import('@capacitor/app').then(async ({ App }) => {
    const h = await App.addListener('backButton', ({ canGoBack }) => {
      if (handlers.length) { handlers[handlers.length - 1](); return }
      const { path, signedIn } = state()
      const to = backFor(path, signedIn, canGoBack)
      if (to === 'leave') App.minimizeApp()
      else if (to === 'history') window.history.back()
      else navigate(to, { replace: true })
    })
    if (stopped) h.remove()
    else handle = h
  }).catch(() => {})
  return () => { stopped = true; handle?.remove() }
}
