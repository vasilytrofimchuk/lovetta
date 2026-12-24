/** Where notifications stand on this device, and one call to turn them on (iOS app and browsers). */
import api from './api'
import { hasNativePush, isCapacitor } from './platform'

const webSupported = () => !isCapacitor() && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window

/** 'on' | 'off' (can still be asked) | 'denied' | 'unsupported' */
export async function getPushState() {
  try {
    if (hasNativePush()) {
      const { PushNotifications } = await import('@capacitor/push-notifications')
      const { receive } = await PushNotifications.checkPermissions()
      return receive === 'granted' ? 'on' : receive === 'denied' ? 'denied' : 'off'
    }
    if (webSupported()) {
      if (Notification.permission === 'denied') return 'denied'
      if (Notification.permission !== 'granted') return 'off'
      const reg = await navigator.serviceWorker.getRegistration()
      return (await reg?.pushManager.getSubscription()) ? 'on' : 'off'
    }
  } catch (err) {
    console.log('[push] state check failed:', err.message)
  }
  return 'unsupported'
}

/** Ask the system and register this device. Returns the resulting state. */
export async function enablePush(navigate) {
  if (hasNativePush()) {
    const { registerNativePush, setupPushListeners } = await import('./push-native')
    try {
      await registerNativePush()
    } catch (err) {
      console.error('[push] register:', err.message)
      return getPushState()
    }
    if (navigate) setupPushListeners((url) => navigate(url))
    return 'on'
  }
  const permission = await Notification.requestPermission()
  if (permission !== 'granted') return permission === 'denied' ? 'denied' : 'off'
  const { data: vapid } = await api.get('/api/user/vapid-key')
  const reg = await navigator.serviceWorker.ready
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: vapid.publicKey })
  const json = sub.toJSON()
  await api.post('/api/user/push/subscribe', { endpoint: json.endpoint, keys: json.keys })
  return 'on'
}

export const PUSH_ASK_EVENT = 'lovetta:push-ask'

/** Show her question about notifications (see components/PushAsk.jsx). */
export function askForPush(detail) {
  window.dispatchEvent(new CustomEvent(PUSH_ASK_EVENT, { detail }))
}
