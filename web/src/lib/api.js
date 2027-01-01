import axios from 'axios'

const isNative = !!(window.Capacitor?.isNativePlatform?.())
const LOGIN_PATH = '/my/login'

function isLoopbackHost(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1'
}

function joinUrl(base, path) {
  if (!base) return path
  return `${base.replace(/\/$/, '')}/${path.replace(/^\//, '')}`
}

function resolveApiBase() {
  const envUrl = (import.meta.env.VITE_API_URL || '').trim()
  const host = window.location.hostname

  if (envUrl) {
    try {
      const parsed = new URL(envUrl, window.location.origin)
      if (!isNative && isLoopbackHost(parsed.hostname) && !isLoopbackHost(host)) {
        return ''
      }
      return envUrl.replace(/\/$/, '')
    } catch {}
  }

  return isNative ? 'https://lovetta.ai' : ''
}

// The journal (lib/track.js) hears about every failed request from here.
let onApiError = null
export function setApiErrorListener(fn) { onApiError = fn }
function reportApiError(method, url, status) {
  try { onApiError?.({ method, url, status }) } catch { /* never breaks a request */ }
}

export const API_BASE = resolveApiBase()

export function apiUrl(path = '') {
  if (!path) return API_BASE
  if (/^https?:\/\//.test(path)) return path
  return joinUrl(API_BASE, path)
}

function clearStoredTokens() {
  localStorage.removeItem('lovetta-token')
  localStorage.removeItem('lovetta-refresh-token')
}

// His account was closed by the last reply (#3078): any request now gets 401, and the sign-in page used to take her words
// away before he read them. They stay for a while, then the sign-in page says why.
const CLOSED_READING_MS = 20_000
let closing = null
export function accountClosed() {
  if (!closing) closing = setTimeout(() => { window.location.href = `${LOGIN_PATH}?error=account_closed` }, CLOSED_READING_MS)
}

function redirectToLogin() {
  if (closing) return
  if (window.location.pathname !== LOGIN_PATH) {
    window.location.href = LOGIN_PATH
  }
}

// Auth routes that must NOT go through refresh-on-401: /refresh would loop
// on itself; /login and /signup are public and must reject wrong creds as-is.
// /me, /logout, etc. are authed and should participate in the refresh cycle.
const AUTH_NO_INTERCEPT = ['/api/auth/refresh', '/api/auth/login', '/api/auth/signup']
function skipAuthIntercept(url) {
  return !!url && AUTH_NO_INTERCEPT.some((p) => url.endsWith(p))
}

const api = axios.create({
  baseURL: API_BASE,
  withCredentials: true,
})

// Request interceptor — attach Bearer token + native-platform hint
api.interceptors.request.use((config) => {
  const token = localStorage.getItem('lovetta-token')
  if (token) {
    config.headers.Authorization = `Bearer ${token}`
  }
  // Bulletproof platform signal — Capacitor's appendUserAgent doesn't reach
  // the server reliably (0/862 users in 90d showed 'lovetta-ios' UA despite
  // 83 RevenueCat subs). An explicit header is unambiguous and survives
  // every webview/proxy in between.
  if (isNative) {
    const platform = (window.Capacitor?.getPlatform?.() || '').toLowerCase()
    config.headers['X-Lovetta-Platform'] = platform === 'android' ? 'android-native' : 'ios-native'
  }
  return config
})

const BUSY_WAITS = [1000, 2000, 4000, 6000, 8000]
const isBusy = (status) => [502, 503, 504].includes(status)

/** The day's key is renewed. While the server is being updated it waits, as the screens do (#2615). */
async function askNewTokens(refreshToken) {
  for (let i = 0; ; i++) {
    try {
      const { data } = await axios.post(apiUrl('/api/auth/refresh'), { refreshToken }, { withCredentials: true, timeout: 15000 })
      // An answer without a key did not come from our server (a hotel's Wi-Fi page).
      if (!data?.accessToken) throw new axios.AxiosError('No connection', 'ERR_NETWORK')
      return data
    } catch (err) {
      if (!isBusy(err.response?.status) || i >= BUSY_WAITS.length) throw err
      await new Promise((r) => setTimeout(r, BUSY_WAITS[i]))
    }
  }
}

// Response interceptor — auto-refresh on 401
let isRefreshing = false
let refreshPromise = null

/**
 * A new access token, or null when the person is really signed out. No connection or a server
 * in trouble throws and leaves the sign-in where it is (#2896).
 */
export async function refreshAccessToken() {
  if (isRefreshing && refreshPromise) {
    return refreshPromise
  }

  isRefreshing = true
  refreshPromise = (async () => {
    try {
      const refreshToken = localStorage.getItem('lovetta-refresh-token')
      if (!refreshToken) return null

      const data = await askNewTokens(refreshToken)
      localStorage.setItem('lovetta-token', data.accessToken)
      if (data.refreshToken) {
        localStorage.setItem('lovetta-refresh-token', data.refreshToken)
      }

      return data.accessToken
    } catch (err) {
      if (![400, 401].includes(err.response?.status)) throw err
      clearStoredTokens()
      return null
    } finally {
      isRefreshing = false
      refreshPromise = null
    }
  })()

  return refreshPromise
}

function withAuthHeader(headers = {}, token) {
  const nextHeaders = new Headers(headers)
  if (token && !nextHeaders.has('Authorization')) {
    nextHeaders.set('Authorization', `Bearer ${token}`)
  }
  return nextHeaders
}

export async function authFetch(path, init = {}) {
  const url = apiUrl(path)

  async function run(token) {
    return fetch(url, {
      credentials: 'include',
      ...init,
      headers: withAuthHeader(init.headers, token),
    })
  }

  let response = await run(localStorage.getItem('lovetta-token'))

  if (response.status === 401 && !skipAuthIntercept(url)) {
    const newToken = await refreshAccessToken()
    if (!newToken) {
      redirectToLogin()
      return response
    }
    response = await run(newToken)
  }

  if (!response.ok) reportApiError(init.method, path, response.status)
  return response
}

export async function getResponseErrorMessage(response, fallback = 'Something went wrong') {
  try {
    const contentType = response.headers.get('content-type') || ''
    if (contentType.includes('application/json')) {
      const data = await response.json()
      return data?.error || data?.message || fallback
    }

    const text = await response.text()
    return text || fallback
  } catch {
    return fallback
  }
}

api.interceptors.response.use(
  (response) => response,
  async (error) => {
    const originalRequest = error.config
    // The server is being updated (a few seconds of 502): the screen waits instead of failing (#2615).
    const waited = originalRequest?._waited || 0
    if (isBusy(error.response?.status) && (originalRequest.method || 'get') === 'get' && !originalRequest.once && waited < BUSY_WAITS.length) {
      originalRequest._waited = waited + 1
      await new Promise((r) => setTimeout(r, BUSY_WAITS[waited]))
      return api(originalRequest)
    }
    if (!axios.isCancel(error)) reportApiError(originalRequest?.method, originalRequest?.url, error.response?.status)

    if (error.response?.status === 401 && !originalRequest._retry) {
      originalRequest._retry = true

      // Skip refresh for session-establishing auth endpoints
      if (skipAuthIntercept(originalRequest.url)) {
        return Promise.reject(error)
      }

      try {
        const newToken = await refreshAccessToken()
        if (!newToken) {
          clearStoredTokens()
          redirectToLogin()
          return Promise.reject(error)
        }

        originalRequest.headers.Authorization = `Bearer ${newToken}`
        return api(originalRequest)
      } catch (refreshError) {
        return Promise.reject(refreshError)
      }
    }

    return Promise.reject(error)
  }
)

export function getErrorMessage(error) {
  if (error.response?.data?.error) return error.response.data.error
  // No answer at all, or a bare «status code 502»: say it in his words, not the library's (#1863).
  if (error.isAxiosError || error.request) return error.response ? 'Something went wrong. Please try again.' : 'No connection. Check your internet and try again.'
  if (error.message) return error.message
  return 'Something went wrong'
}

export default api
