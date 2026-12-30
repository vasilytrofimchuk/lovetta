import { APP_STORE_URL, storeName } from '../lib/appStore'
import { useState, useEffect, useRef } from 'react'
import { useAuth } from '../contexts/AuthContext'
import { useToast } from './Toast'
import api, { getErrorMessage } from '../lib/api'
import { track, trackNow } from '../lib/track'
import { isAppStore, isAndroid } from '../lib/platform'
import { Browser } from '@capacitor/browser'
import { isCapacitor } from '../lib/platform'
import { getAppPageHeight } from '../lib/layout'
import {
  getRevenueCatErrorMessage,
  getSubscriptionOfferings,
  FALLBACK_SUBSCRIPTION_PRICES,
  monthOfYear,
  IOS_SUBSCRIPTION_PRODUCT_IDS,
  IOS_SUBSCRIPTION_PRODUCTS,
  isProduct,
  isRevenueCatCancelError,
  serializeRevenueCatError,
  waitForSubscriptionSync, syncIosSubscription, isUnlocked,
} from '../lib/revenuecat'
import { askForPush } from '../lib/pushState'

const IOS_PURCHASE_ERROR_MESSAGE = "The App Store didn't open the purchase. Please try again in a minute."
const ANDROID_PURCHASE_ERROR_MESSAGE = 'Unable to start the Google Play subscription. Check that you are signed in to Google Play and try again.'
const purchaseErrorMessage = () => (isAndroid() ? ANDROID_PURCHASE_ERROR_MESSAGE : IOS_PURCHASE_ERROR_MESSAGE)
// The store refuses every purchase on this device (parental limits, no billing): trying again never helps (#2200).
const PURCHASE_NOT_ALLOWED = '3'
const notAllowedMessage = () => (isAndroid()
  ? "Google Play can't take payments on this device. Check that you're signed in to Google Play and that the Play Store app is up to date."
  : 'Purchases are turned off on this device. To allow them, open Settings → Screen Time → Content & Privacy Restrictions → iTunes & App Store Purchases → In-app Purchases → Allow.')
const PRODUCT_TIMEOUT_MS = 15_000

function withTimeout(promise, ms, message) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms)),
  ])
}

/** An error whose text is written for the person. Everything else (store SDK texts) stays in the journal only. */
function forPerson(message) {
  const err = new Error(message)
  err.forPerson = true
  return err
}
const rawReason = (err) => String(getRevenueCatErrorMessage(err, err?.message || 'unknown')).slice(0, 200)

function openLink(url) {
  if (isCapacitor()) Browser.open({ url, presentationStyle: 'popover' })
  else window.open(url, '_blank')
}

/**
 * Universal plan selection modal.
 * Props:
 *   isOpen      — show/hide
 *   onClose     — called when user clicks "Skip for now" (if null, no skip button shown)
 *   onSuccess   — called after successful iOS purchase (outside the app: App Store page)
 *   fullScreen  — when true, renders without overlay wrapper (used by Pricing.jsx as a full page)
 *   dismissible — when false, the "Skip for now" button is hidden even if onClose
 *                 is passed. Used by PaywallGate for the hard paywall, where
 *                 there is nothing to skip to.
 *   footer      — optional node rendered under the actions (PaywallGate uses it
 *                 for the support / sign-out escape hatches App Store review
 *                 requires to stay reachable behind a paywall)
 *   header      — optional node above everything (PaywallGate: a message from the team)
 */
export default function PlanModal({ isOpen, onClose, onSuccess, fullScreen = false, dismissible = true, footer = null, header = null, surface = 'plan_modal', companionId = null }) {
  const pageHeight = getAppPageHeight()
  const { user } = useAuth()
  const toast = useToast()
  const [loading, setLoading] = useState(null)
  const [restoring, setRestoring] = useState(false)
  const [selectedPlan, setSelectedPlan] = useState('monthly') // owner's decision 27.12.2026 (#1987): the yearly one was tapped as often and bought 8 times less
  const [error, setError] = useState('')
  const [loadingMessage, setLoadingMessage] = useState('')
  const [offerings, setOfferings] = useState(null)
  const [girl, setGirl] = useState(null)
  const [voicePlaying, setVoicePlaying] = useState(false)
  const audioRef = useRef(null)

  useEffect(() => {
    if (!isOpen) return
    setError('')
    setLoadingMessage('')
    let cancelled = false
    const offeringsReady = isAppStore()
      ? getSubscriptionOfferings().then((o) => { if (!cancelled) setOfferings(o); return o }).catch(() => null)
      : Promise.resolve(null)
    const previewReady = api.get('/api/billing/paywall-preview', { params: companionId ? { companionId } : {} })
      .then(({ data }) => { if (!cancelled) setGirl(data?.girl || null); return data?.girl || null })
      .catch(() => null)
    Promise.all([offeringsReady, previewReady]).then(([o, g]) => {
      if (cancelled) return
      track('paywall_shown', {
        surface,
        variant: g ? 'girl_v1' : 'plans_only',
        has_girl: !!g,
        girl_is_own: !!g?.isOwn,
        has_voice: !!g?.voiceUrl,
        default_plan: selectedPlan,
        content_note: isAndroid(),
        offerings: o ? 'store' : (isAppStore() ? 'fallback' : 'web'),
        path: typeof window !== 'undefined' ? window.location.pathname : null,
      })
    })
    return () => {
      cancelled = true
      if (audioRef.current) { audioRef.current.pause(); audioRef.current = null }
      setVoicePlaying(false)
    }
  }, [isOpen, companionId, surface])

  const toggleVoice = () => {
    if (!girl?.voiceUrl) return
    if (voicePlaying && audioRef.current) {
      audioRef.current.pause()
      setVoicePlaying(false)
      return
    }
    if (!audioRef.current) {
      audioRef.current = new Audio(girl.voiceUrl)
      audioRef.current.onended = () => setVoicePlaying(false)
      audioRef.current.onerror = () => { setVoicePlaying(false); track('voice_failed', { source: 'paywall', reason: 'load' }) }
    }
    audioRef.current.currentTime = 0
    audioRef.current.play().then(() => setVoicePlaying(true)).catch((err) => {
      setVoicePlaying(false)
      if (err?.name !== 'AbortError') track('voice_failed', { source: 'paywall', reason: err?.name || 'play' })
    })
    track('paywall_voice_played', { surface, girl_is_own: !!girl?.isOwn })
  }

  const sub = (plan) => offerings?.[plan] || FALLBACK_SUBSCRIPTION_PRICES[plan]
  const monthlyPrice = sub('monthly')?.price || 19.99
  const yearlyPrice = sub('yearly')?.price || 99.99
  const yearlyPerMonth = monthOfYear(sub('yearly'))
  // «Rp 1.599.000,00» does not fit where «$99.99» does: both cards take the size the longer price needs (#2629).
  const longest = Math.max(...['monthly', 'yearly'].map((plan) => (sub(plan)?.priceString || '').length))
  const priceSize = longest > 13 ? 'text-sm' : longest > 10 ? 'text-lg' : longest > 7 ? 'text-2xl' : 'text-3xl'
  const savingsPercent = Math.round((1 - yearlyPrice / 12 / monthlyPrice) * 100)

  const handleSubscribe = async (plan) => {
    setError('')
    setLoading(plan)
    setLoadingMessage('Loading subscription…')
    track('paywall_cta_tap', { surface, plan, store: isAppStore() ? (isAndroid() ? 'play_store' : 'app_store') : 'web' })
    let started = false
    let paid = false
    try {
      if (isAppStore()) {
        if (!user?.id) {
          throw forPerson('Please sign in again before starting a subscription.')
        }

        const { Purchases } = await import('@revenuecat/purchases-capacitor')
        const offeringPkg = offerings?.[plan]?.package
        // Never buy on an anonymous id: the server cannot unlock that purchase.
        await Purchases.logIn({ appUserID: String(user.id) })

        console.log('[billing] subscribe tapped', {
          plan,
          useOffering: !!offeringPkg,
        })

        setLoadingMessage(`Opening ${storeName()}…`)

        if (offeringPkg) {
          // Use offerings-based purchase (enables experiments/A/B tests)
          console.log('[billing] purchasePackage', { plan, productId: offeringPkg.product?.identifier })
          started = true
          track('purchase_started', {
            surface, plan, via: 'offering',
            product: offeringPkg.product?.identifier || null,
            price: offeringPkg.product?.priceString || null,
            currency: offeringPkg.product?.currencyCode || null,
          })
          await Purchases.purchasePackage({ aPackage: offeringPkg })
        } else {
          // Fallback: fetch products directly by ID
          const productIdentifier = IOS_SUBSCRIPTION_PRODUCTS[plan]
          console.log('[billing] fallback getProducts', { plan, productIdentifier })
          const productsResult = await withTimeout(
            Purchases.getProducts({ productIdentifiers: IOS_SUBSCRIPTION_PRODUCT_IDS }),
            PRODUCT_TIMEOUT_MS,
            purchaseErrorMessage()
          )
          const products = productsResult?.products || []
          if (!products.length) {
            throw new Error('store returned no subscription products')
          }
          const product = products.find((entry) => isProduct(entry.identifier, productIdentifier))
          if (!product) {
            throw new Error(`store did not return the product ${productIdentifier}`)
          }
          started = true
          track('purchase_started', {
            surface, plan, via: 'products',
            product: product.identifier || null,
            price: product.priceString || null,
            currency: product.currencyCode || null,
          })
          await Purchases.purchaseStoreProduct({ product })
        }
        console.log('[billing] purchase resolved', { plan })
        paid = true
        track('purchase_succeeded', { surface, plan })

        setLoadingMessage('Syncing subscription…')
        const synced = await waitForSubscriptionSync()
        onSuccess?.(synced)
        askForPush({ reason: 'purchase' })
      } else {
        // Card checkout is off (2026-11-04): subscriptions are sold only in the iOS app.
        await trackNow('button_tapped', { name: 'app_store', surface })
        window.location.href = APP_STORE_URL
      }
    } catch (err) {
      if (isAppStore()) {
        const details = serializeRevenueCatError(err)
        if (isRevenueCatCancelError(err)) {
          track('purchase_cancelled', { surface, plan, started })
          return
        }
        track('purchase_failed', {
          surface, plan, started,
          reason: String(details.message || details.errorMessage || err?.message || 'unknown').slice(0, 200),
          code: details.code != null ? String(details.code) : null,
          readable_code: details.readableErrorCode || null,
        })
        const message = paid
          ? 'Your purchase went through, but it is still being confirmed. Reopen the app or tap Restore Purchases.'
          : err?.forPerson ? err.message
          : String(details.code) === PURCHASE_NOT_ALLOWED ? notAllowedMessage()
          : purchaseErrorMessage()
        console.error('[billing] subscribe failed', serializeRevenueCatError(err))
        setError(message)
        return
      }

      const message = getErrorMessage(err)
      console.error('[billing] subscribe failed', err)
      setError(message)
      toast(message)
    } finally {
      setLoading(null)
      setLoadingMessage('')
    }
  }

  const handleRestore = async () => {
    setError('')
    setRestoring(true)
    setLoadingMessage('Restoring purchases…')
    track('restore_tapped', { surface })
    try {
      if (isAppStore()) {
        if (!user?.id) {
          throw forPerson('Please sign in again before restoring purchases.')
        }

        const { Purchases } = await import('@revenuecat/purchases-capacitor')
        await Purchases.logIn({ appUserID: String(user.id) })
        const restored = await Purchases.restorePurchases()
        const info = restored?.customerInfo
        // Nothing to restore: say so at once (it used to wait 45 s and claim "Purchase completed").
        if (info && !Object.keys(info.entitlements?.active || {}).length && !info.activeSubscriptions?.length) {
          const fresh = await syncIosSubscription()
          if (!isUnlocked(fresh)) {
            track('restore_result', { surface, result: 'nothing_found' })
            setError(`No previous purchase found on this ${isAndroid() ? 'Google' : 'Apple'} account. Choose a plan above to continue.`)
            return
          }
          track('restore_result', { surface, result: 'restored' })
          onSuccess?.(fresh)
          return
        }
      }
      setLoadingMessage('Syncing subscription…')
      const synced = await waitForSubscriptionSync()
      track('restore_result', { surface, result: isUnlocked(synced) ? 'restored' : 'nothing_found' })
      onSuccess?.(synced)
    } catch (err) {
      track('restore_result', { surface, result: 'failed', reason: rawReason(err) })
      const message = err?.forPerson
        ? err.message
        : "We couldn't check your purchases right now. Please try again in a minute."
      console.error('[billing] restore failed', serializeRevenueCatError(err))
      setError(message)
      if (!isAppStore()) toast(message)
    } finally {
      setRestoring(false)
      setLoadingMessage('')
    }
  }

  if (!isOpen) return null

  const safeTop = fullScreen ? 'pt-8 [@media(max-height:740px)]:pt-4' : 'pt-[max(2.5rem,env(safe-area-inset-top,2.5rem))]'

  const content = (
    <div className={`flex-1 flex flex-col justify-center px-5 md:px-6 lg:px-8 pb-[max(1.5rem,env(safe-area-inset-bottom,1.5rem))] ${safeTop}`}>
      {girl ? (
        <div data-testid="paywall-girl" className="mb-4 [@media(max-height:740px)]:mb-2">
          <div className="relative mx-auto w-full max-w-[360px] h-[min(34vh,280px)] min-h-[180px] [@media(max-height:740px)]:h-[26vh] [@media(max-height:740px)]:min-h-[150px] rounded-2xl overflow-hidden border border-brand-border bg-brand-surface shadow-[0_0_24px_rgba(214,51,108,0.25)]">
            {girl.videoUrl ? (
              <video
                src={girl.videoUrl}
                poster={girl.avatarUrl || undefined}
                autoPlay
                loop
                muted
                playsInline
                className="absolute inset-0 w-full h-full object-cover object-[50%_30%] [@media(max-height:740px)]:w-[42%]"
              />
            ) : girl.avatarUrl ? (
              <img src={girl.avatarUrl} alt={girl.name} className="absolute inset-0 w-full h-full object-cover object-[50%_30%] [@media(max-height:740px)]:w-[42%]" />
            ) : null}
            {/* A short screen puts her words beside her face, not over it (#1863) */}
            <div className="absolute inset-0 bg-gradient-to-t from-[#0f0a1a] via-[#0f0a1a]/30 to-transparent [@media(max-height:740px)]:hidden" />
            {girl.voiceUrl && (
              <button
                type="button"
                data-testid="paywall-voice"
                onClick={toggleVoice}
                className="absolute top-3 right-3 [@media(max-height:740px)]:top-auto [@media(max-height:740px)]:right-auto [@media(max-height:740px)]:bottom-2 [@media(max-height:740px)]:left-2 [@media(max-height:740px)]:px-2 [@media(max-height:740px)]:text-[0.7rem] z-10 whitespace-nowrap flex items-center gap-1.5 rounded-full bg-black/55 backdrop-blur px-3 py-1.5 text-[0.78rem] font-semibold text-white border border-white/15"
                aria-label={voicePlaying ? `Stop ${girl.name}'s voice` : `Hear ${girl.name}'s voice`}
              >
                <span aria-hidden="true">{voicePlaying ? '❚❚' : '▶'}</span>
                {voicePlaying ? 'Playing…' : 'Hear her voice'}
              </button>
            )}
            <div className="absolute left-0 right-0 bottom-0 p-3.5 [@media(max-height:740px)]:left-[42%] [@media(max-height:740px)]:top-0 [@media(max-height:740px)]:p-3 [@media(max-height:740px)]:flex [@media(max-height:740px)]:flex-col [@media(max-height:740px)]:justify-center">
              <div className="flex items-center gap-2 mb-1.5">
                <span className="w-2 h-2 rounded-full bg-green-400 shadow-[0_0_6px_rgba(74,222,128,0.9)]" />
                <span className="text-white font-bold text-lg leading-none">{girl.name}{girl.age ? `, ${girl.age}` : ''}</span>
                <span className="text-[0.7rem] text-green-300/90">online</span>
              </div>
              <div className="rounded-xl rounded-bl-sm bg-brand-card/90 border border-brand-border px-3 py-2 text-left">
                {girl.lineContext && <div className="text-[0.72rem] italic text-brand-muted mb-0.5">*{girl.lineContext}*</div>}
                <div className="text-[0.92rem] text-brand-text leading-snug">{girl.line}</div>
              </div>
            </div>
          </div>
          <div className="text-center mt-3 [@media(max-height:740px)]:mt-2">
            <h2 className="text-xl font-bold text-brand-text [@media(max-height:740px)]:text-lg">{girl.name} is waiting for you</h2>
            <p className="text-brand-text-secondary text-sm mt-1 [@media(max-height:740px)]:hidden">Subscribe to answer her. Cancel anytime.</p>
          </div>
        </div>
      ) : (
        <div className="text-center mb-5">
          <h2 className="text-xl font-bold text-brand-text">Unlock Everything</h2>
          <p className="text-brand-text-secondary text-sm mt-1">Meet your girlfriend. Cancel anytime.</p>
        </div>
      )}

      {/* Plan cards */}
      <div className="grid grid-cols-2 gap-2.5 mb-5 [@media(max-height:740px)]:mb-3">
        <button
          onClick={() => setSelectedPlan('monthly')}
          className={`relative rounded-lg p-4 [@media(max-height:740px)]:p-3 text-center cursor-pointer transition-all border-[1.5px] bg-brand-surface ${
            selectedPlan === 'monthly'
              ? 'border-brand-accent shadow-[0_0_16px_rgba(214,51,108,0.3)]'
              : 'border-brand-border hover:border-brand-muted'
          }`}
        >
          <div className={`w-[18px] h-[18px] rounded-full border-2 mx-auto mb-2 transition-all ${
            selectedPlan === 'monthly'
              ? 'border-brand-accent bg-brand-accent shadow-[inset_0_0_0_3px_#1a1128]'
              : 'border-brand-border'
          }`} />
          <div className="text-[0.75rem] text-brand-muted uppercase tracking-wide font-semibold mb-1">Monthly</div>
          <div className={`${priceSize} whitespace-nowrap font-extrabold text-brand-text leading-tight`}>{sub('monthly')?.priceString || '$19.99'}</div>
          <div className="text-[0.78rem] text-brand-text-secondary mt-0.5">per month</div>
        </button>

        <button
          onClick={() => setSelectedPlan('yearly')}
          className={`relative rounded-lg p-4 [@media(max-height:740px)]:p-3 text-center cursor-pointer transition-all border-[1.5px] bg-brand-surface ${
            selectedPlan === 'yearly'
              ? 'border-brand-accent shadow-[0_0_16px_rgba(214,51,108,0.3)]'
              : 'border-brand-border hover:border-brand-muted'
          }`}
        >
          <span className="absolute -top-[9px] left-1/2 -translate-x-1/2 bg-brand-accent text-white text-[0.65rem] font-bold px-2.5 py-0.5 rounded-full uppercase tracking-wide whitespace-nowrap">
            Best value
          </span>
          <div className={`w-[18px] h-[18px] rounded-full border-2 mx-auto mb-2 transition-all ${
            selectedPlan === 'yearly'
              ? 'border-brand-accent bg-brand-accent shadow-[inset_0_0_0_3px_#1a1128]'
              : 'border-brand-border'
          }`} />
          <div className="text-[0.75rem] text-brand-muted uppercase tracking-wide font-semibold mb-1">Yearly</div>
          <div className={`${priceSize} whitespace-nowrap font-extrabold text-brand-text leading-tight`}>{sub('yearly')?.priceString || '$99.99'}</div>
          <div className="text-[0.78rem] text-brand-text-secondary mt-0.5">per year</div>
          <div className="text-[0.7rem] text-green-400 font-semibold mt-1.5">{yearlyPerMonth ? `${yearlyPerMonth}/mo — ` : ''}save {savingsPercent}%</div>
        </button>
      </div>

      {/* Features */}
      <ul className="list-none p-0 mb-3 space-y-1.5">
        {(girl
          ? [`Unlimited messages with ${girl.name}`, 'She remembers everything you tell her', 'Her voice messages & photos']
          : ['Unlimited messages with your girlfriend', 'Unique personality & memory', 'Voice messages & photos']).map(f => (
          <li key={f} className="flex items-start gap-2 text-[0.85rem] text-brand-text-secondary">
            <span className="text-brand-accent font-bold text-[0.9rem] leading-none mt-px flex-shrink-0">✓</span>
            <span>{f}</span>
          </li>
        ))}
        {/* What the Google Play app does not have, said before the payment and not after it (#2274) */}
        {isAndroid() && (
          <>
            <li className="flex items-start gap-2 text-[0.85rem] text-brand-text-secondary">
              <span className="text-brand-accent font-bold text-[0.9rem] leading-none mt-px flex-shrink-0">✓</span>
              <span>Romance, flirting and kisses</span>
            </li>
            <li data-testid="paywall-content-note" className="flex items-start gap-2 text-[0.85rem] text-brand-text">
              <span className="text-brand-muted font-bold text-[0.9rem] leading-none mt-px flex-shrink-0">✕</span>
              <span>No explicit scenes or photos</span>
            </li>
          </>
        )}
      </ul>

      <div className="pt-3">
        <div className="space-y-5">
          {error && (
            <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-200">
              {error}
            </div>
          )}

          <button
            onClick={() => handleSubscribe(selectedPlan)}
            disabled={!!loading}
            className="w-full py-3.5 bg-brand-accent text-white rounded-xl font-semibold text-base hover:bg-brand-accent-hover transition-colors disabled:opacity-60"
          >
            {loading ? (loadingMessage || 'Processing...') : `Subscribe · ${sub(selectedPlan)?.priceString || (selectedPlan === 'yearly' ? '$99.99' : '$19.99')}/${selectedPlan === 'yearly' ? 'yr' : 'mo'}`}
          </button>

          {/* Subscription disclosure + legal links.
              App Store review requires the price, the billing period and links to
              Terms/EULA + Privacy to be visible on the paywall — do not remove. */}
          <p className="text-[0.72rem] text-brand-muted text-center leading-snug -mt-2">
            {selectedPlan === 'yearly'
              ? `${sub('yearly')?.priceString || '$99.99'} per year, billed today.`
              : `${sub('monthly')?.priceString || '$19.99'} per month, billed today.`}
            {' '}Auto-renews until cancelled. Cancel anytime.{' '}
            <button type="button" onClick={() => openLink('https://lovetta.ai/privacy.html')} className="text-brand-accent underline">Privacy Policy</button>
            {' · '}
            <button type="button" onClick={() => openLink('https://lovetta.ai/terms.html')} className="text-brand-accent underline">Terms of Service</button>
          </p>

          {isAppStore() && (
            <button
              onClick={handleRestore}
              disabled={restoring}
              data-testid="restore-purchases"
              className="block w-fit mx-auto -mt-2 px-3 py-2 text-[0.72rem] text-brand-muted underline hover:text-brand-text-secondary transition-colors"
            >
              {restoring ? 'Checking your purchases…' : 'Already subscribed? Restore Purchases'}
            </button>
          )}


          {onClose && dismissible && (
            <button
              onClick={() => {
                // Instrument paywall abandonment so we can split "client never
                // returned" from "client returned but bounced off Pricing" in
                // the funnel. Fire-and-forget — never blocks the close action.
                try {
                  const firstSession = typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('onboarding') === '1'
                  track('paywall_closed_without_subscribe', { surface: 'plan_modal', first_session: firstSession, path: window.location.pathname })
                } catch {}
                onClose()
              }}
              className="w-full py-3 text-brand-muted text-sm"
            >
              Skip for now
            </button>
          )}

          {footer}
        </div>
      </div>
    </div>
  )

  if (fullScreen) return (
    <div className="bg-brand-bg" style={{ height: pageHeight }}>
      <div className="app-scroll-region h-full overflow-y-auto">
        <div className="min-h-full flex flex-col">
          {header}
          {content}
        </div>
      </div>
    </div>
  )

  return (
    <div className="fixed inset-0 z-50 bg-brand-bg">
      <div className="app-shell-width h-full bg-brand-bg flex flex-col">
        {content}
      </div>
    </div>
  )
}
