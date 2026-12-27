// «Choose your girl» comes before the plans once (#1863). Skipping it keeps the girl he already has.
const key = (userId) => `lovetta-girl-pick-skipped-${userId || 'me'}`

export function skipGirlPick(userId) {
  try { localStorage.setItem(key(userId), '1') } catch { /* private mode: asked again next time */ }
}
export function girlPickSkipped(userId) {
  try { return localStorage.getItem(key(userId)) === '1' } catch { return true }
}
