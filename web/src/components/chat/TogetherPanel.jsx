import { useState } from 'react'
import api from '../../lib/api'

/** In her sheet: how close you are, the 30-day surprise and what she remembers. */
export default function TogetherPanel({ companion, today }) {
  const [memories, setMemories] = useState(null)
  const [open, setOpen] = useState(false)
  const [error, setError] = useState('')
  const rel = today?.relationship
  const gift = today?.gift

  const toggle = async () => {
    const next = !open
    setOpen(next)
    if (!next) return
    try {
      const { data } = await api.get(`/api/companions/${companion.id}/memory`)
      setMemories(data.memories || [])
      setError('')
    } catch {
      setError('Could not load. Try again.')
    }
  }

  const forget = async (id) => {
    try {
      await api.delete(`/api/companions/${companion.id}/memory/${id}`)
      setMemories((list) => list.filter((m) => m.id !== id))
      setError('')
    } catch {
      setError('Could not delete. Try again.')
    }
  }

  return (
    <div className="mb-4 space-y-3">
      {rel && (
        <div data-testid="relationship" className="rounded-xl bg-brand-surface/50 border border-brand-border p-3">
          <div className="flex items-baseline justify-between mb-2">
            <span className="text-sm font-semibold text-brand-text">{rel.name}</span>
            <span className="text-xs text-brand-muted">Level {rel.level} of {rel.levels} · {rel.days} day{rel.days === 1 ? '' : 's'} of talking</span>
          </div>
          <div className="h-1.5 rounded-full bg-brand-border overflow-hidden">
            <div className="h-full bg-brand-accent rounded-full" style={{ width: `${Math.max(4, Math.round((rel.level - 1 + rel.progress) / rel.levels * 100))}%` }} />
          </div>
          {rel.next && (
            <p className="text-xs text-brand-muted mt-2">{rel.next.daysLeft} more day{rel.next.daysLeft === 1 ? '' : 's'} to “{rel.next.name}”</p>
          )}
        </div>
      )}

      {gift && (
        <div data-testid="gift-countdown" className="rounded-xl bg-brand-surface/50 border border-brand-border p-3">
          <p className="text-sm font-semibold text-brand-text">
            🎁 {gift.daysLeft > 0 ? `${gift.daysLeft} day${gift.daysLeft === 1 ? '' : 's'} to her surprise` : 'Her surprise is near'}
          </p>
          <p className="text-xs text-brand-muted mt-1">A new look and a video from {companion.name} when your second month together begins.</p>
        </div>
      )}

      <div className="rounded-xl bg-brand-surface/50 border border-brand-border p-3">
        <button onClick={toggle} aria-expanded={open} className="w-full flex items-center justify-between text-sm font-semibold text-brand-text">
          <span>What she remembers about you</span>
          <span className="text-brand-muted">{open ? '−' : '+'}</span>
        </button>
        {open && (
          <div data-testid="memory-list" className="mt-2">
            {error && <p className="text-xs text-red-400">{error}</p>}
            {memories && !memories.length && (
              <p className="text-xs text-brand-muted">Nothing yet. Tell her about yourself and it will show up here.</p>
            )}
            {memories?.map((m) => (
              <div key={m.id} className="flex items-start justify-between gap-2 py-1.5 border-t border-brand-border/50 first:border-t-0">
                <span className="text-sm text-brand-text-secondary">{m.text}</span>
                <button onClick={() => forget(m.id)} aria-label={`Forget: ${m.text}`} title="Forget this"
                  className="text-brand-muted hover:text-red-400 px-2 text-lg leading-none">×</button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
