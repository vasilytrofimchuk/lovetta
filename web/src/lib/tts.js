import api from './api';

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

let loading = 0;
export const isAudioLoading = () => loading > 0;

export async function waitForMessageAudio(...args) {
  loading += 1;
  try { return await askForAudio(...args); } finally { loading -= 1; }
}

async function askForAudio(messageId, {
  timeoutMs = 20000,
  pollDelayMs = 2000,
  source,
} = {}) {
  if (!messageId) throw new Error('messageId required');

  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    try {
      const { data } = await api.post('/api/chat/tts', { messageId, source });
      if (data?.audioUrl) return data;
    } catch (err) {
      // Permission denied (e.g. auto_audio off) — don't retry
      if (err.response?.status === 403) throw err;
      // Server error — retry unless timeout
      if (Date.now() - startedAt + pollDelayMs >= timeoutMs) {
        throw err;
      }
    }

    const remaining = timeoutMs - (Date.now() - startedAt);
    if (remaining <= 0) break;
    await sleep(Math.min(pollDelayMs, remaining));
  }

  return { audioUrl: null, error: 'Audio generation timed out' };
}
