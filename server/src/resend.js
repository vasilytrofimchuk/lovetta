// The player's line whose answer never came: the connection broke or a deploy replaced the server (tracker #2134).
// The app sends the same line again with `resendAfter` — the id of the last reply it has (null: none). The line is
// then stored once, and never answered twice: while the first try is still being answered, the second waits for it.
const answering = new Map(); // talk → promise of the answer being written

/**
 * @param talk { table, where, params, reply } — the rows of one conversation, the role of the one who answers
 * @returns {{ stored: boolean, answered: boolean, release: () => void }} call release() when the answer is over.
 */
async function claimAnswer(pool, { table, where, params, reply = 'assistant' }, content, resendAfter) {
  const key = JSON.stringify([table, ...params]);
  const resend = resendAfter !== undefined;
  if (resend) while (answering.has(key)) await answering.get(key);
  let done;
  const running = new Promise((resolve) => { done = resolve; });
  answering.set(key, running);
  const release = () => {
    if (answering.get(key) === running) answering.delete(key);
    done();
  };
  if (!resend) return { stored: false, answered: false, release };
  try {
    // Everything written since the last reply the app has
    const { rows } = await pool.query(
      `SELECT role, content FROM ${table} WHERE ${where}
          AND created_at > COALESCE((SELECT created_at FROM ${table} WHERE ${where} AND id::text = $${params.length + 1}), '-infinity')
        ORDER BY created_at`, [...params, String(resendAfter || '')]);
    const at = rows.map((m) => m.role === 'user' && m.content === content).lastIndexOf(true);
    return { stored: at >= 0, answered: at >= 0 && rows.slice(at + 1).some((m) => m.role === reply), release };
  } catch (err) {
    release();
    throw err;
  }
}

module.exports = { claimAnswer };
