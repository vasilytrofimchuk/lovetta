import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import api from '../lib/api'
import { getAppPageHeight } from '../lib/layout'

export default function VerifyEmail() {
  const pageHeight = getAppPageHeight()
  const [searchParams] = useSearchParams()
  const token = searchParams.get('token')
  // verifying, success, already, expired, error
  const [status, setStatus] = useState('verifying')
  // idle, sending, sent, failed
  const [resend, setResend] = useState('idle')

  useEffect(() => {
    if (!token) {
      setStatus('error')
      return
    }

    api.get(`/api/auth/verify-email?token=${encodeURIComponent(token)}`)
      .then(({ data }) => setStatus(data?.alreadyVerified ? 'already' : 'success'))
      .catch((err) => setStatus(err?.response?.data?.code === 'expired' ? 'expired' : 'error'))
  }, [token])

  async function sendNewLink() {
    setResend('sending')
    try {
      const { data } = await api.post('/api/auth/verify-email/resend', { token })
      if (data?.alreadyVerified) {
        setStatus('already')
        return
      }
      setResend('sent')
    } catch {
      setResend('failed')
    }
  }

  const continueButton = (
    <Link
      to="/"
      className="inline-block px-6 py-3 bg-brand-accent text-white rounded-lg font-semibold hover:bg-brand-accent-hover transition-colors"
    >
      Continue to Lovetta
    </Link>
  )

  return (
    <div className="bg-brand-bg" style={{ height: pageHeight }}>
      <div className="app-scroll-region h-full overflow-y-auto flex items-center justify-center p-4">
        <div className="app-auth-shell text-center">
          {status === 'verifying' && (
            <>
              <div className="w-8 h-8 border-2 border-brand-accent border-t-transparent rounded-full animate-spin mx-auto mb-4" />
              <p className="text-brand-text-secondary">Verifying your email...</p>
            </>
          )}

          {(status === 'success' || status === 'already') && (
            <>
              <div className="text-4xl mb-4">&#10003;</div>
              <h2 className="text-xl font-bold mb-2">
                {status === 'success' ? 'Email verified!' : 'Already verified'}
              </h2>
              <p className="text-brand-text-secondary mb-6">
                {status === 'success'
                  ? 'Your email has been verified successfully.'
                  : 'Your email was already verified — you are all set.'}
              </p>
              {continueButton}
            </>
          )}

          {status === 'expired' && (
            <>
              <h2 className="text-xl font-bold mb-2">This link has expired</h2>
              <p className="text-brand-text-secondary mb-6">
                Verification links work for 24 hours. We can send you a fresh one.
              </p>
              {resend === 'sent' ? (
                <p className="text-brand-text mb-6">A new link is on its way — check your inbox.</p>
              ) : (
                <button
                  type="button"
                  onClick={sendNewLink}
                  disabled={resend === 'sending'}
                  className="inline-block px-6 py-3 bg-brand-accent text-white rounded-lg font-semibold hover:bg-brand-accent-hover transition-colors disabled:opacity-60 mb-4"
                >
                  {resend === 'sending' ? 'Sending...' : 'Send me a new link'}
                </button>
              )}
              {resend === 'failed' && (
                <p className="text-brand-text-secondary mb-4">
                  Could not send it right now — please try again in a little while.
                </p>
              )}
              <div>
                <Link to="/login" className="text-brand-accent hover:underline">
                  Go to login
                </Link>
              </div>
            </>
          )}

          {status === 'error' && (
            <>
              <h2 className="text-xl font-bold mb-2 text-brand-error">Verification failed</h2>
              <p className="text-brand-text-secondary mb-6">
                This link is not valid. Please use the latest verification email we sent you.
              </p>
              <Link to="/login" className="text-brand-accent hover:underline">
                Go to login
              </Link>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
