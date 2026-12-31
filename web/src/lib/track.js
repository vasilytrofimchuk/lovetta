import api, { apiUrl, setApiErrorListener } from './api'

/**
 * Journal of what a person does in the app (#1863). Never carries message text.
 * Steps are collected for a moment and sent together; when the page goes away the
 * rest is sent with `keepalive`, so the last step before leaving is not lost.
 */
const SEND_AFTER_MS = 2500
const MAX_BATCH = 50
const MAX_QUEUE = 200

// The request goes on by itself when the page goes away in the middle of it (#2772).
const KEEPALIVE = { adapter: 'fetch', fetchOptions: { keepalive: true } }

let queue = []
let timer = null

/** Who is signed in: the token itself changes every day, the person in it does not. */
function whoIsHere() {
  const token = localStorage.getItem('lovetta-token')
  if (!token) return null
  try { return JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).userId || token } catch { return token }
}

/** The next steps to send. Steps of somebody who has signed out are dropped, never given to the next person. */
function takeBatch() {
  const who = whoIsHere()
  queue = who ? queue.filter((step) => step.who === who) : []
  return queue.splice(0, MAX_BATCH)
}

const toBody = (steps) => ({ events: steps.map(({ type, metadata, at }) => ({ type, metadata, agoMs: Math.max(0, Date.now() - at) })) })

/** Steps the server has not taken wait here: no connection, an update, a sign-in to be renewed (#2892). */
function putBack(steps, status) {
  if (status && ![401, 502, 503, 504].includes(status)) return
  queue = queue.concat(steps).sort((a, b) => a.at - b.at).slice(0, MAX_QUEUE)
}

/** Send everything collected so far. Resolves when the server has it (or refused it). */
export async function flushSteps() {
  clearTimeout(timer)
  timer = null
  for (let steps = takeBatch(); steps.length; steps = takeBatch()) {
    try { await api.post('/api/user/events', toBody(steps), KEEPALIVE) } catch (err) {
      putBack(steps, err.response?.status) // they go with the next step
      return
    }
  }
}

function flushOnLeave() {
  clearTimeout(timer)
  timer = null
  const token = localStorage.getItem('lovetta-token')
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
  if (window.Capacitor?.isNativePlatform?.()) {
    const platform = (window.Capacitor.getPlatform?.() || '').toLowerCase()
    headers['X-Lovetta-Platform'] = platform === 'android' ? 'android-native' : 'ios-native'
  }
  // He may be back before the refusal is heard: then nothing else would send them.
  const refused = (steps, status) => {
    putBack(steps, status)
    if (document.visibilityState !== 'hidden' && !timer) timer = setTimeout(flushSteps, SEND_AFTER_MS)
  }
  for (let steps = takeBatch(); steps.length; steps = takeBatch()) {
    const sent = steps
    try {
      fetch(apiUrl('/api/user/events'), {
        method: 'POST', keepalive: true, credentials: 'include', headers,
        body: JSON.stringify(toBody(steps)),
      }).then((res) => { if (!res.ok) refused(sent, res.status) }, () => refused(sent))
    } catch { return refused(sent) }
  }
}

/** Write one step. Never throws and never delays the screen. */
export function track(type, metadata = {}) {
  try {
    // Nobody is signed in: there is no one to write the step to.
    const who = whoIsHere()
    if (!who) return
    if (queue.length < MAX_QUEUE) queue.push({ who, type, metadata, at: Date.now() })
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
