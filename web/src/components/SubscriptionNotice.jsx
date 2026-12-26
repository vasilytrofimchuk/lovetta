import { useEffect, useState } from 'react'
import api from '../lib/api'
import { isCapacitor } from '../lib/platform'
import { FALLBACK_SUBSCRIPTION_PRICES, getSubscriptionOfferings } from '../lib/revenuecat'

/**
 * Says before sign-up that the app is paid (tracker #1767): people met the price only after creating an account.
 * Full billed prices, the store's own ones in the apps (Apple 3.1.2); without them no price is shown there,
 * because dollars would be wrong outside the US.
 */
export default function SubscriptionNotice({ className = '' }) {
  const native = isCapacitor()
  const [required, setRequired] = useState(false)
  const [prices, setPrices] = useState(native ? null : FALLBACK_SUBSCRIPTION_PRICES)

  useEffect(() => {
    api.get('/api/app-config').then(({ data }) => setRequired(data.subscriptionRequired === true)).catch(() => {})
  }, [])

  // The store answers only after its SDK has started, a moment after the app opens.
  useEffect(() => {
    if (!native || !required) return
    let timer
    let tries = 0
    let gone = false
    const ask = async () => {
      const found = await getSubscriptionOfferings()
      if (gone) return
      if (found?.monthly?.priceString && found?.yearly?.priceString) setPrices(found)
      else if (++tries < 5) timer = setTimeout(ask, 1500)
    }
    ask()
    return () => { gone = true; clearTimeout(timer) }
  }, [native, required])

  if (!required) return null
  return (
    <p data-testid="subscription-notice" className={`text-center text-sm text-brand-text-secondary ${className}`}>
      <span className="block font-semibold text-brand-text">Subscription required</span>
      {prices && <span>{prices.monthly.priceString}/month or {prices.yearly.priceString}/year</span>}
    </p>
  )
}
