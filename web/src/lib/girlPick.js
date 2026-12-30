// «Choose your girl» comes before the plans once (#1863). Skipping it keeps the girl he already has.
const key = (userId) => `lovetta-girl-pick-skipped-${userId || 'me'}`

export function skipGirlPick(userId) {
  try { localStorage.setItem(key(userId), '1') } catch { /* private mode: asked again next time */ }
}

// The «taste» half: opening the app with messages left leads to her chat, once per launch and after every «Skip»;
// «back» from it returns to the girls, or to the plans once he has written.
let ledToChat = false
export const wasLedToChat = () => ledToChat
export function setLedToChat(value) { ledToChat = value }

export function girlPickSkipped(userId) {
  try { return localStorage.getItem(key(userId)) === '1' } catch { return true }
}
