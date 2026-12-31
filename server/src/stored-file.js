/**
 * Files of the storage through our own server.
 * Her recordings (#2860): the app reads them by code (web/src/lib/sound.js), and the storage lets only <audio> in.
 * Photos, portraits and videos (#2946): some networks close the storage's address, and a person there saw not one picture;
 * what did not load from the storage is asked for here (web/src/lib/mediaFallback.js).
 */
const { Readable, pipeline } = require('stream');

const STORAGE = (process.env.R2_PUBLIC_URL || 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev').replace(/\/$/, '');
const PASSED_ON = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified'];

const storedFile = (allowed, folder) => async (req, res) => {
  const key = req.params[0];
  if (!allowed.test(key)) return res.sendStatus(404);
  // A person who leaves must not keep the storage's download open (tracker #1667).
  const abort = new AbortController();
  res.once('close', () => abort.abort());
  try {
    const upstream = await fetch(`${STORAGE}/${folder}${key}`, { headers: req.headers.range ? { Range: req.headers.range } : {}, signal: abort.signal });
    if (!upstream.ok) {
      upstream.body?.cancel().catch(() => {});
      return res.sendStatus([404, 416].includes(upstream.status) ? upstream.status : 502);
    }
    res.status(upstream.status);
    for (const h of PASSED_ON) { const v = upstream.headers.get(h); if (v) res.setHeader(h, v); }
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    pipeline(Readable.fromWeb(upstream.body), res, () => {});
  } catch (err) {
    if (abort.signal.aborted) return;
    console.warn('[stored-file]', err.message);
    if (!res.headersSent) res.sendStatus(502);
  }
};

module.exports = {
  voiceFile: storedFile(/^(demo\/)?[A-Za-z0-9_-]+\.mp3$/, 'audio/'),
  mediaFile: storedFile(/^(?:images|videos|avatars)\/(?:[A-Za-z0-9_-]+\/){0,3}[A-Za-z0-9_-]+\.(?:png|jpe?g|webp|mp4)$/, ''),
};
