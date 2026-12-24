// One way to raise an alarm: the tracker tells the work group; card: 'now' also files a board card
// (one a day per key) for an agent to repair the cause (#1508).
async function trackerAlert({ key, level = 'alert', text, sms, card }) {
  if (process.env.NODE_ENV === 'test' || !process.env.TRACKER_TOKEN) return;
  try {
    const res = await fetch('https://selectic.games/api/alert', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Token': process.env.TRACKER_TOKEN },
      body: JSON.stringify({ project: 'lovetta', key, level, text, sms, card }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) console.error(`[alert] ${key} not accepted: ${res.status}`);
  } catch (err) {
    console.error(`[alert] ${key} failed:`, err.message);
  }
}

module.exports = { trackerAlert };
