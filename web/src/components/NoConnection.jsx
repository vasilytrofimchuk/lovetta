import { useCallback, useEffect, useState } from 'react'
import { isCapacitor } from '../lib/platform'
import { getAppPageHeight } from '../lib/layout'

/** The app has started but could not reach the server; the person is still signed in (#2896). */
export default function NoConnection({ error, onRetry }) {
  const [trying, setTrying] = useState(false)

  const retry = useCallback(async () => {
    setTrying(true)
    await onRetry()
    setTrying(false)
  }, [onRetry])

  useEffect(() => {
    window.addEventListener('online', retry)
    return () => window.removeEventListener('online', retry)
  }, [retry])

  return (
    <div className="bg-brand-bg flex flex-col items-center justify-center px-8 text-center" style={{ height: getAppPageHeight(isCapacitor()) }}>
      <h1 className="text-brand-text text-xl font-semibold">{error?.response ? 'Something went wrong' : 'No connection'}</h1>
      <p className="text-brand-text-secondary mt-2">{error?.response ? 'Please try again in a minute.' : 'Check your internet and try again.'}</p>
      <button
        type="button"
        onClick={retry}
        disabled={trying}
        className="mt-6 min-w-[160px] bg-brand-accent hover:bg-brand-accent-hover disabled:opacity-60 text-white font-medium px-6 py-3 rounded-xl transition-colors"
      >
        {trying ? 'Connecting…' : 'Try again'}
      </button>
    </div>
  )
}
