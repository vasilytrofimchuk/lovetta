/**
 * Native push notifications via Capacitor (iOS APNs).
 * Used instead of web push when running inside Capacitor.
 * All Capacitor imports are dynamic to avoid crashes in browser context.
 */
import { authFetch } from './api'
import { isAndroid } from './platform'

/** Request permissions and register for native push. Returns the device token. */
export async function registerNativePush() {
  const { PushNotifications } = await import('@capacitor/push-notifications')

  // Set up listeners BEFORE requesting permissions (iOS may auto-register on grant)
  let timeout
  let giveUp
  const tokenPromise = new Promise((resolve, reject) => {
    giveUp = () => reject(new Error('Push registration timed out after 15s'))

    PushNotifications.addListener('registration', async (token) => {
      clearTimeout(timeout)
      console.log('[push] Got device token:', token.value?.slice(0, 20) + '...')
      try {
        await authFetch(`/api/user/push/subscribe-${isAndroid() ? 'fcm' : 'apns'}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: token.value }) })
        console.log('[push] Token saved to server')
      } catch (err) {
        console.error('[push] Failed to save token to server:', err.message)
      }
      resolve(token.value)
    })

    PushNotifications.addListener('registrationError', (err) => {
      clearTimeout(timeout)
      console.error('[push] Registration error:', JSON.stringify(err))
      reject(new Error(err.error || 'Push registration failed'))
    })
  })

  const permission = await PushNotifications.requestPermissions()
  console.log('[push] Permission result:', permission.receive)
  if (permission.receive !== 'granted') {
    throw new Error('Push notification permission denied')
  }

  // Counted from here: the time he spends on the system question is not a failure (#3163).
  timeout = setTimeout(giveUp, 15000)
  await PushNotifications.register()
  console.log('[push] register() called, waiting for token...')

  return tokenPromise
}

/** Unregister from native push notifications. */
export async function unregisterNativePush() {
  try {
    await authFetch(`/api/user/push/unsubscribe-${isAndroid() ? 'fcm' : 'apns'}`, { method: 'DELETE' })
  } catch {}
}

/** Set up listeners for incoming notifications and taps. */
export async function setupPushListeners(navigateFn) {
  const { PushNotifications } = await import('@capacitor/push-notifications')

  PushNotifications.addListener('pushNotificationReceived', (notification) => {
    console.log('[push] Received:', notification)
  })

  PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
    console.log('[push] Tap action:', JSON.stringify(action.notification?.data))
    const data = action.notification?.data
    let url = data?.url
    // Strip /my prefix — React Router basename='/my' handles it
    if (url?.startsWith('/my/')) url = url.slice(3)
    if (url?.startsWith('/my')) url = url.slice(3) || '/'
    if (url) {
      navigateFn?.(url)
    } else if (data?.companionId) {
      navigateFn?.(`/chat/${data.companionId}`)
    }
    // Clear badge and delivered notifications on tap
    PushNotifications.removeAllDeliveredNotifications().catch(() => {}) // refused until notifications are allowed
  })

  // Clear delivered notifications when app resumes (badge cleared natively in AppDelegate)
  try {
    const { App } = await import('@capacitor/app')
    App.addListener('appStateChange', ({ isActive }) => {
      if (isActive) {
        PushNotifications.removeAllDeliveredNotifications().catch(() => {}) // refused until notifications are allowed
      }
    })
  } catch {}
}
