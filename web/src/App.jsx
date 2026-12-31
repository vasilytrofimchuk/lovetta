import { useEffect, useRef } from 'react'
import { BrowserRouter, Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom'
import { setupBackButton } from './lib/back-button'
import { AuthProvider, useAuth } from './contexts/AuthContext'
import { ToastProvider } from './components/Toast'
import usePwaInstall from './hooks/usePwaInstall'
import { initIosKeyboard } from './lib/keyboard'
import { isCapacitor, isIOS, isAndroid, hasNativePush } from './lib/platform'
import { getAppPageHeight } from './lib/layout'
import { apiUrl } from './lib/api'
import Login from './pages/Login'
import Signup from './pages/Signup'
import ForgotPassword from './pages/ForgotPassword'
import ResetPassword from './pages/ResetPassword'
import VerifyEmail from './pages/VerifyEmail'
import CompanionList from './pages/CompanionList'
import CompanionCreate from './pages/CompanionCreate'
import ChatPage from './pages/ChatPage'
import Pricing from './pages/Pricing'
import Profile from './pages/Profile'
import SupportPage from './pages/SupportPage'
import AddEmailPage from './pages/AddEmailPage'
import WelcomeScreen from './pages/WelcomeScreen'
import DesktopShell from './components/DesktopShell'
import PaywallGate from './components/PaywallGate'
import NoConnection from './components/NoConnection'
import PushAsk from './components/PushAsk'
import api from './lib/api'
import { track } from './lib/track'
import AiConsentGate from './components/AiConsent'
import { LINK_PAGES } from './lib/app-links'

function Loading() {
  const pageHeight = getAppPageHeight(isCapacitor())

  return (
    <div className="bg-brand-bg flex items-center justify-center" style={{ height: pageHeight }}>
      <div className="w-8 h-8 border-2 border-brand-accent border-t-transparent rounded-full animate-spin" />
    </div>
  )
}

function PublicRoute({ children }) {
  const { user, loading } = useAuth()
  if (loading) return <Loading />
  if (user) return <Navigate to="/" replace />
  return children
}

function ProtectedRoute({ children }) {
  const { user, loading } = useAuth()
  if (loading) return <Loading />
  if (!user) return <Navigate to={isCapacitor() ? '/welcome' : '/login'} replace />
  return children
}

/**
 * Authenticated AND subscribed (or grandfathered onto the free tier).
 * Used for the routes that consume AI: home, companion create, chat.
 * /pricing, /profile, /support and /add-email stay on plain ProtectedRoute so
 * an unpaid user can always reach billing, support, sign-out and account
 * deletion — App Store review requires it.
 */
function PaidRoute({ children }) {
  return (
    <ProtectedRoute>
      <PaywallGate><AiConsentGate>{children}</AiConsentGate></PaywallGate>
    </ProtectedRoute>
  )
}

function PwaInstallBanner() {
  const { user } = useAuth()
  const { showPrompt, install, dismiss } = usePwaInstall()

  if (!user || !showPrompt || isCapacitor()) return null

  return (
    <div className="fixed bottom-4 left-4 right-4 z-50 bg-brand-card border border-brand-border rounded-2xl p-4 shadow-lg flex items-center gap-3">
      <div className="flex-1 min-w-0">
        <p className="text-brand-text text-sm font-medium">Install Lovetta</p>
        <p className="text-brand-text-secondary text-xs">Add to home screen for the best experience</p>
      </div>
      <button
        onClick={install}
        className="shrink-0 bg-brand-accent hover:bg-brand-accent-hover text-white text-sm font-medium px-4 py-2 rounded-xl transition-colors"
      >
        Install
      </button>
      <button
        onClick={dismiss}
        className="shrink-0 text-brand-muted hover:text-brand-text-secondary text-lg leading-none transition-colors"
        aria-label="Dismiss"
      >
        &times;
      </button>
    </div>
  )
}

function RevenueCatInitializer() {
  const { user } = useAuth()
  const initStateRef = useRef({
    configured: false,
    promise: null,
  })

  useEffect(() => {
    if (!isCapacitor()) return

    let cancelled = false

    const initRevenueCat = async () => {
      // One public RevenueCat SDK key per store: appl_… (iOS), goog_… (Android).
      const keyName = isAndroid() ? 'VITE_REVENUECAT_ANDROID_KEY' : 'VITE_REVENUECAT_IOS_KEY'
      const rcKey = isAndroid()
        ? import.meta.env.VITE_REVENUECAT_ANDROID_KEY
        : import.meta.env.VITE_REVENUECAT_IOS_KEY
      if (!rcKey) {
        console.error(`${keyName} not configured — skipping RevenueCat init`)
        return
      }

      if (initStateRef.current.promise) {
        await initStateRef.current.promise
      }

      const run = (async () => {
        const { Purchases, LOG_LEVEL } = await import('@revenuecat/purchases-capacitor')
        await Purchases.setLogLevel({ level: LOG_LEVEL.DEBUG })

        if (!initStateRef.current.configured) {
          console.log('[billing] configuring RevenueCat SDK')
          await Purchases.configure({ apiKey: rcKey })
          initStateRef.current.configured = true
        }

        if (user?.id) {
          await Purchases.logIn({ appUserID: String(user.id) })
        }

        console.log('[revenuecat] initialized', { userId: user?.id || null })
      })()

      initStateRef.current.promise = run

      try {
        await run
      } finally {
        if (initStateRef.current.promise === run) {
          initStateRef.current.promise = null
        }
      }
    }

    initRevenueCat().catch((error) => {
      if (cancelled) return
      console.error('[billing] failed to initialize RevenueCat', error)
    })

    return () => {
      cancelled = true
    }
  }, [user?.id])

  return null
}

/** The server writes to him in the morning, so it needs his own time zone. */
function TimezoneSync() {
  const { user } = useAuth()

  useEffect(() => {
    if (!user?.id) return
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (timezone) api.put('/api/user/timezone', { timezone }).catch(() => {})
  }, [user?.id])

  return null
}

/** Android's own «back» never leads into the sign-up screens or out of the girl picker (#2198). */
function AndroidBackButton() {
  const { user } = useAuth()
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const now = useRef({})
  now.current = { path: pathname, signedIn: !!user, navigate }

  useEffect(() => {
    if (!isAndroid()) return
    return setupBackButton((...args) => now.current.navigate(...args), () => now.current)
  }, [])

  return null
}

function PushInitializer() {
  const { user } = useAuth()
  const navigate = useNavigate()
  const initedRef = useRef(false)

  useEffect(() => {
    if (user && isCapacitor()) import('./lib/app-links').then(({ setupAppLinks }) => setupAppLinks(navigate))
  }, [user, navigate])

  useEffect(() => {
    if (!user || initedRef.current) return
    initedRef.current = true

    // Set up tap-to-navigate listeners and auto-register push if already granted
    // (iOS only: the Android app has no push yet — see hasNativePush)
    if (hasNativePush()) {
      import('./lib/push-native').then(({ registerNativePush, setupPushListeners }) => {
        setupPushListeners((url) => navigate(url))
        // Auto-register token if permission already granted (no prompt shown)
        import('@capacitor/push-notifications').then(({ PushNotifications }) => {
          PushNotifications.checkPermissions().then(({ receive }) => {
            if (receive === 'granted') {
              registerNativePush().catch(err => console.error('[push] auto-register:', err.message))
            }
          })
        }).catch(() => {})
      }).catch(() => {})
    }
  }, [user])

  return null
}

const VISITOR_SESSION_KEY = 'lovetta-session-id'

function getVisitorSessionId() {
  let id = sessionStorage.getItem(VISITOR_SESSION_KEY)
  if (!id) {
    id = 'sess_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9)
    sessionStorage.setItem(VISITOR_SESSION_KEY, id)
  }
  return id
}

function getDeviceType() {
  const ua = navigator.userAgent || ''
  if (/(tablet|ipad|playbook|silk)|(android(?!.*mobi))/i.test(ua)) return 'Tablet'
  if (/Mobile|Android|iP(hone|od)|IEMobile|BlackBerry|Opera Mini/i.test(ua)) return 'Mobile'
  return 'Desktop'
}

// Every screen, every leaving and coming back, every crash of the page (#1863).
function StepTracker() {
  const { user } = useAuth()
  const { pathname } = useLocation()
  const userId = user?.id

  useEffect(() => {
    if (!userId) return
    const girl = pathname.match(/^\/chat\/([^/]+)/)
    track('screen_view', girl ? { path: '/chat', companion_id: girl[1] } : { path: pathname })
  }, [userId, pathname])

  useEffect(() => {
    if (!userId) return
    track('app_opened', {})
    let leftAt = 0
    let errors = 0
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        leftAt = Date.now()
        track('app_left', { path: window.location.pathname.replace(/^\/my/, '').replace(/^(\/chat)\/.*/, '$1') })
      } else if (leftAt) {
        track('app_returned', { away_sec: Math.round((Date.now() - leftAt) / 1000) })
        leftAt = 0
      }
    }
    const report = (message) => {
      // A loop of the same crash must not flood the journal.
      if (++errors <= 5) track('client_error', { message: String(message || 'unknown').slice(0, 200) })
    }
    const onError = (e) => { if (e.message) report(e.message) }
    const onRejection = (e) => { if (!e.reason?.isAxiosError) report(e.reason?.message || e.reason) }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('error', onError)
    window.addEventListener('unhandledrejection', onRejection)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('error', onError)
      window.removeEventListener('unhandledrejection', onRejection)
    }
  }, [userId])

  return null
}

function VisitorTracker() {
  const { user, loading, startError } = useAuth()
  const sentRef = useRef(false)

  useEffect(() => {
    if (loading || user || startError || sentRef.current) return
    sentRef.current = true

    const tz = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone } catch { return null } })()
    const params = new URLSearchParams(window.location.search)

    const body = {
      sessionId: getVisitorSessionId(),
      page: window.location.pathname,
      deviceType: getDeviceType(),
      screenResolution: screen.width + 'x' + screen.height,
      language: navigator.language || null,
      timezone: tz,
      referrer: document.referrer || null,
      utmSource: params.get('utm_source') || null,
      utmMedium: params.get('utm_medium') || null,
      utmCampaign: params.get('utm_campaign') || null,
      gclid: params.get('gclid') || null,
    }

    fetch(apiUrl('/api/track-visitor'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => {})

    // Heartbeat every 60s to keep last_activity fresh
    const hb = setInterval(() => {
      fetch(apiUrl('/api/track-visitor'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: getVisitorSessionId(), page: window.location.pathname }),
      }).catch(() => {})
    }, 60000)

    return () => clearInterval(hb)
  }, [user, loading, startError])

  return null
}

function AppRoutes() {
  const { loading, startError, refreshUser } = useAuth()
  const splashHidden = useRef(false)

  useEffect(() => {
    if (!loading && !splashHidden.current) {
      splashHidden.current = true
      if (isCapacitor()) {
        import('@capacitor/splash-screen').then(({ SplashScreen }) => {
          SplashScreen.hide({ fadeOutDuration: 200 })
        }).catch(() => {})
      }
    }
  }, [loading])

  if (loading) return <Loading />
  if (startError) return <NoConnection error={startError} onRetry={refreshUser} />

  return (
    <Routes>
      <Route path="/login" element={<PublicRoute><Login /></PublicRoute>} />
      <Route path="/signup" element={<PublicRoute><Signup /></PublicRoute>} />
      <Route path="/welcome" element={<PublicRoute><WelcomeScreen /></PublicRoute>} />
      <Route path="/forgot-password" element={<PublicRoute><ForgotPassword /></PublicRoute>} />
      <Route path="/reset-password" element={<ResetPassword />} />
      <Route path="/verify-email" element={<VerifyEmail />} />
      <Route path="/" element={<PaidRoute><CompanionList /></PaidRoute>} />
      <Route path="/create" element={<ProtectedRoute><AiConsentGate><CompanionCreate /></AiConsentGate></ProtectedRoute>} />
      {/* Letters' names for other pages (lib/app-links.js) */}
      {Object.entries(LINK_PAGES).map(([name, to]) => <Route key={name} path={`/chat/${name}`} element={<Navigate to={to} replace />} />)}
      <Route path="/chat/:companionId" element={<PaidRoute><ChatPage /></PaidRoute>} />
      <Route path="/pricing" element={<ProtectedRoute><Pricing /></ProtectedRoute>} />
      <Route path="/profile" element={<ProtectedRoute><Profile /></ProtectedRoute>} />
      <Route path="/support" element={<ProtectedRoute><SupportPage /></ProtectedRoute>} />
      <Route path="/add-email" element={<ProtectedRoute><AddEmailPage /></ProtectedRoute>} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  )
}

export default function App() {
  useEffect(() => {
    if (typeof document === 'undefined') return

    const enableNativeShell = isIOS()
    document.documentElement.classList.toggle('ios-native-shell', enableNativeShell)
    document.body.classList.toggle('ios-native-shell', enableNativeShell)

    return () => {
      document.documentElement.classList.remove('ios-native-shell')
      document.body.classList.remove('ios-native-shell')
    }
  }, [])

  useEffect(() => {
    let dispose = () => {}
    let active = true

    initIosKeyboard().then((cleanup) => {
      if (!active) {
        cleanup?.()
        return
      }
      if (typeof cleanup === 'function') dispose = cleanup
    })

    return () => {
      active = false
      dispose()
    }
  }, [])

  return (
    <BrowserRouter basename="/my">
      <AuthProvider>
        <ToastProvider>
          <VisitorTracker />
          <StepTracker />
          <RevenueCatInitializer />
          <PushInitializer />
          <AndroidBackButton />
          <TimezoneSync />
          <PushAsk />
          <DesktopShell>
            {/* Push all content below the camera notch / Dynamic Island */}
            <div style={{ paddingTop: isCapacitor() ? 'max(0px, env(safe-area-inset-top))' : undefined }}>
              <AppRoutes />
              <PwaInstallBanner />
            </div>
          </DesktopShell>
        </ToastProvider>
      </AuthProvider>
    </BrowserRouter>
  )
}
