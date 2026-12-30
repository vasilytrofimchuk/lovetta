// The answer never came because the connection broke or the server was being replaced (tracker #2134): ask again
// quietly instead of making him type the line twice.
const WAITS = [1500, 3000, 5000, 8000, 10000]

export const RECONNECTING = 'Connection lost. Trying again…'
/** The server is away for a moment (being replaced), not refusing. */
export const serverAway = (status) => status === 502 || status === 503 || status === 504

/**
 * @param {() => Promise<'ok'|'lost'>} send  sends the line again
 * @param {() => boolean} alive              false once he has left this conversation
 * @returns {Promise<'ok'|'lost'|'left'>}
 */
export async function askAgain(send, alive, waits = WAITS) {
  for (const wait of waits) {
    await new Promise((resolve) => setTimeout(resolve, wait))
    if (!alive()) return 'left'
    if ((await send()) !== 'lost') return 'ok'
  }
  return 'lost'
}

/** Id of the last reply on the screen: the server tells by it whether the answer has been written meanwhile (lines the app adds itself are not replies). */
export const lastReplyId = (messages) => [...messages].reverse().find((m) => m.role === 'assistant' && m.id && !/^(tip-promo|value-prompt)-/.test(m.id))?.id ?? null
