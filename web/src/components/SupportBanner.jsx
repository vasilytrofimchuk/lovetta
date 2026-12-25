import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import api from '../lib/api'

/** An unread message from the team (also the one that says a bug the user hit is fixed). */
export default function SupportBanner({ className = 'mb-4' }) {
  const navigate = useNavigate()
  const [unread, setUnread] = useState(0)

  useEffect(() => {
    api.get('/api/support/unread').then(({ data }) => setUnread(data.count || 0)).catch(() => {})
  }, [])

  if (!unread) return null
  return (
    <button
      type="button"
      data-testid="support-banner"
      onClick={() => navigate('/support')}
      className={`w-full bg-brand-card border border-brand-accent rounded-xl p-4 text-left ${className}`}
    >
      <p className="text-sm font-semibold text-brand-text">New message from the Lovetta team</p>
      <p className="text-xs text-brand-text-secondary mt-0.5">Tap to read</p>
    </button>
  )
}
