/**
 * Her recordings through our own server (tracker #2860). The app reads them by code (web/src/lib/sound.js), and the
 * storage's own address lets only <audio> in. Only the storage's audio/*.mp3 is given out, nothing else of it.
 */
const { Readable, pipeline } = require('stream');

const STORAGE = (process.env.R2_PUBLIC_URL || 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev').replace(/\/$/, '');
const PASSED_ON = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified'];

module.exports = async function voiceFile(req, res) {
  const key = req.params[0];
  if (!/^(demo\/)?[A-Za-z0-9_-]+\.mp3$/.test(key)) return res.sendStatus(404);
  // A person who leaves must not keep the storage's download open (tracker #1667).
  const abort = new AbortController();
  res.once('close', () => abort.abort());
  try {
    const upstream = await fetch(`${STORAGE}/audio/${key}`, { headers: req.headers.range ? { Range: req.headers.range } : {}, signal: abort.signal });
    if (!upstream.ok) {
      upstream.body?.cancel().catch(() => {});
      return res.sendStatus(upstream.status === 404 ? 404 : 502);
    }
    res.status(upstream.status);
    for (const h of PASSED_ON) { const v = upstream.headers.get(h); if (v) res.setHeader(h, v); }
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    pipeline(Readable.fromWeb(upstream.body), res, () => {});
  } catch (err) {
    if (abort.signal.aborted) return;
    console.warn('[voice-file]', err.message);
    if (!res.headersSent) res.sendStatus(502);
  }
};
