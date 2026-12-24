/** Platform detection utilities for Capacitor / App Store builds. */

function capacitorPlatform() {
  return window.Capacitor?.getPlatform?.()
}

export function isCapacitor() {
  const platform = capacitorPlatform()
  if (platform && platform !== 'web') return true
  return !!window.Capacitor?.isNativePlatform?.()
}

export function isIOS() {
  const platform = capacitorPlatform()
  if (platform === 'ios') return true
  if (platform === 'android') return false

  if (!isCapacitor()) return false

  const userAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent || ''
  const hasIosBridge = !!window.webkit?.messageHandlers
  return /lovetta-ios/i.test(userAgent) || (hasIosBridge && /iPhone|iPad|iPod/i.test(userAgent))
}

/** True inside the Android app (Google Play build). */
export function isAndroid() {
  if (capacitorPlatform() === 'android') return true
  if (!isCapacitor()) return false
  const userAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent || ''
  return /lovetta-android/i.test(userAgent)
}

/** Native notifications: the iOS app, and Android builds with Firebase. */
export function hasNativePush() {
  if (!isCapacitor()) return false
  return !isAndroid() || androidPushEnabled
}

// Android builds up to version 3 have no Firebase inside and crash on register(); newer ones say
// «lovetta-fcm» in the user agent. The server also has to be able to send (app-config androidPush).
let androidPushEnabled = false

export function setAndroidPush(serverCanSend) {
  const userAgent = typeof navigator === 'undefined' ? '' : navigator.userAgent || ''
  androidPushEnabled = !!serverCanSend && /lovetta-fcm/i.test(userAgent)
}

/** Sign in with Apple: iOS app only (on Android it would be a web flow we do not support). */
export function hasAppleSignIn() {
  return isCapacitor() && !isAndroid()
}

/**
 * Google sign-in on Android needs an Android OAuth client (package + SHA-1) in Google Cloud.
 * Until it exists the button is hidden there; set VITE_GOOGLE_ANDROID_SIGNIN=1 in the build env to show it.
 */
export function hasGoogleSignIn() {
  if (!isAndroid()) return true
  return import.meta.env.VITE_GOOGLE_ANDROID_SIGNIN === '1'
}

/** True when running inside a native app store build (Capacitor). */
export function isAppStore() {
  return isCapacitor()
}
