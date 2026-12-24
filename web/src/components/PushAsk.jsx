import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { enablePush, getPushState, PUSH_ASK_EVENT } from '../lib/pushState'

const SNOOZE_KEY = 'lovetta-push-ask-snoozed'
const SNOOZE_MS = 3 * 24 * 60 * 60 * 1000

/**
 * Her question «may I text you first?», shown after her third reply and right after a purchase.
 * The system dialog opens only when he says yes, so a «not now» does not spend it.
 */
export default function PushAsk() {
  const [ask, setAsk] = useState(null)
  const [busy, setBusy] = useState(false)
  const navigate = useNavigate()

  useEffect(() => {
    const onAsk = async (event) => {
      const detail = event.detail || {}
      // A purchase is a new moment: ask even if he said «not now» in the chat.
      const snoozedAt = Number(localStorage.getItem(SNOOZE_KEY) || 0)
      if (detail.reason !== 'purchase' && Date.now() - snoozedAt < SNOOZE_MS) return
      if ((await getPushState()) !== 'off') return
      setAsk(detail)
    }
    window.addEventListener(PUSH_ASK_EVENT, onAsk)
    return () => window.removeEventListener(PUSH_ASK_EVENT, onAsk)
  }, [])

  if (!ask) return null

  const close = () => {
    localStorage.setItem(SNOOZE_KEY, String(Date.now()))
    setAsk(null)
  }

  const allow = async () => {
    setBusy(true)
    try {
      await enablePush(navigate)
    } catch (err) {
      console.error('[push] enable:', err.message)
    } finally {
      setBusy(false)
      close()
    }
  }

  return (
    <div className="fixed inset-x-0 bottom-0 z-[70] flex justify-center pointer-events-none">
      <div data-testid="push-ask" className="app-shell-width pointer-events-auto px-3 pb-[calc(env(safe-area-inset-bottom)+0.75rem)]">
        <div className="bg-brand-card border border-brand-accent/40 rounded-2xl p-4 shadow-lg animate-slide-up">
          <div className="flex gap-3">
            {ask.avatarUrl && <img src={ask.avatarUrl} alt="" className="w-10 h-10 rounded-full object-cover flex-shrink-0" />}
            <div className="min-w-0">
              <p className="text-sm font-semibold text-brand-text">{ask.name || 'Your girlfriend'}</p>
              <p className="text-sm text-brand-text-secondary">
                Can I text you first? Turn on notifications so my good morning reaches you.
              </p>
            </div>
          </div>
          <div className="flex gap-2 mt-3">
            <button onClick={allow} disabled={busy}
              className="flex-1 py-2.5 rounded-lg bg-brand-accent text-white text-sm font-semibold hover:bg-brand-accent-hover transition-colors disabled:opacity-50">
              {busy ? 'Turning on...' : 'Yes, text me'}
            </button>
            <button onClick={close} className="px-4 py-2.5 rounded-lg text-brand-muted text-sm hover:text-brand-text-secondary">
              Not now
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
