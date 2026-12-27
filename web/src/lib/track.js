import api, { apiUrl, setApiErrorListener } from './api'

/**
 * Journal of what a person does in the app (#1863). Never carries message text.
 * Steps are collected for a moment and sent together; when the page goes away the
 * rest is sent with `keepalive`, so the last step before leaving is not lost.
 */
const SEND_AFTER_MS = 2500
const MAX_BATCH = 50
const MAX_QUEUE = 200

let queue = []
let timer = null

const hasToken = () => !!localStorage.getItem('lovetta-token')

function takeBatch() {
  const now = Date.now()
  return queue.splice(0, MAX_BATCH).map(({ type, metadata, at }) => ({ type, metadata, agoMs: Math.max(0, now - at) }))
}

/** Send everything collected so far. Resolves when the server has it (or refused it). */
export async function flushSteps() {
  clearTimeout(timer)
  timer = null
  while (queue.length && hasToken()) {
    const events = takeBatch()
    try { await api.post('/api/user/events', { events }) } catch { return }
  }
}

function flushOnLeave() {
  clearTimeout(timer)
  timer = null
  const token = localStorage.getItem('lovetta-token')
  if (!token) return
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
  if (window.Capacitor?.isNativePlatform?.()) {
    const platform = (window.Capacitor.getPlatform?.() || '').toLowerCase()
    headers['X-Lovetta-Platform'] = platform === 'android' ? 'android-native' : 'ios-native'
  }
  while (queue.length) {
    try {
      fetch(apiUrl('/api/user/events'), {
        method: 'POST', keepalive: true, credentials: 'include', headers,
        body: JSON.stringify({ events: takeBatch() }),
      }).catch(() => {})
    } catch { return }
  }
}

/** Write one step. Never throws and never delays the screen. */
export function track(type, metadata = {}) {
  try {
    // Nobody is signed in: there is no one to write the step to.
    if (!hasToken() || queue.length >= MAX_QUEUE) return
    queue.push({ type, metadata, at: Date.now() })
    if (document.visibilityState === 'hidden') flushOnLeave()
    else if (!timer) timer = setTimeout(flushSteps, SEND_AFTER_MS)
  } catch { /* the journal never breaks the app */ }
}

/** Write a step and send it at once — for the last step before the app leaves the page. */
export function trackNow(type, metadata = {}) {
  track(type, metadata)
  return flushSteps()
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushOnLeave)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushOnLeave()
  })
}

// The address without the host and the query (a query may carry what the person typed).
const shortPath = (url = '') => String(url).replace(/^https?:\/\/[^/]+/, '').split('?')[0].slice(0, 120)

setApiErrorListener(({ method, url, status }) => {
  const path = shortPath(url)
  if (path === '/api/user/events' || status === 401) return
  track('api_error', { method: (method || 'get').toUpperCase(), path, status: status || 0 })
})
