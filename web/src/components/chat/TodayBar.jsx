/** Under the chat header: today's photo and the countdown to the 30-day surprise. */
export default function TodayBar({ today, companionName, taking, onTakePhoto, onOpenGift }) {
  const photo = today?.dailyPhoto?.available
  const gift = today?.gift
  if (!photo && !gift) return null
  return (
    <div data-testid="today-bar" className="app-page-gutter pt-2 flex gap-2">
      {photo && (
        <button onClick={onTakePhoto} disabled={taking}
          className="flex-1 py-2 px-3 rounded-lg bg-brand-accent/10 border border-brand-accent/30 text-sm text-brand-text hover:bg-brand-accent/20 transition-colors disabled:opacity-50">
          📸 {companionName}'s photo of the day
        </button>
      )}
      {gift && (
        <button onClick={onOpenGift}
          className={`${photo ? '' : 'flex-1'} py-2 px-3 rounded-lg bg-brand-surface border border-brand-border text-sm text-brand-text-secondary hover:border-brand-accent/40 transition-colors`}>
          🎁 {gift.daysLeft > 0 ? `Surprise in ${gift.daysLeft} day${gift.daysLeft === 1 ? '' : 's'}` : 'Surprise is near'}
        </button>
      )}
    </div>
  )
}
