#!/usr/bin/env node
// App Store: take the waiting iOS version back from review, replace its iPhone screenshots, send it again.
//   APPLE_REVIEW_CARD=<card> node scripts/asc-resubmit.js <version> [dir with ios1..N.png]
// The build and the texts stay as they are. The «сверка Apple-ИИ» comment must already be on the card.
const crypto = require('crypto'), fs = require('fs'), os = require('os'), path = require('path');
const KEY = 'N8F7ND6K6D', ISS = 'c4ffe75b-490f-40ce-813d-84050f986c54', APP = '6760726614', TYPE = 'APP_IPHONE_67';
if (!process.env.APPLE_REVIEW_CARD) { console.error('APPLE_REVIEW_CARD=<card> is required'); process.exit(1); }
const key = fs.readFileSync(`${os.homedir()}/.appstoreconnect/private_keys/AuthKey_${KEY}.p8`, 'utf8');
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
function token() {
  const n = Math.floor(Date.now() / 1000), h = b64({ alg: 'ES256', kid: KEY, typ: 'JWT' }), p = b64({ iss: ISS, iat: n, exp: n + 1100, aud: 'appstoreconnect-v1' });
  return `${h}.${p}.${crypto.sign('sha256', Buffer.from(`${h}.${p}`), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}
async function api(method, p, data) {
  const r = await fetch(`https://api.appstoreconnect.apple.com${p}`, { method, headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' }, body: data ? JSON.stringify({ data }) : undefined });
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${p} ${r.status} ${t.slice(0, 500)}`);
  return t ? JSON.parse(t).data : null;
}
const until = async (what, f, ms = 80000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise(r => setTimeout(r, 3000));
  }
};
(async () => {
  const [ver, dir = path.join(__dirname, '../web/ios/store/screenshots')] = process.argv.slice(2);
  const files = fs.readdirSync(dir).filter(f => /^ios\d+\.png$/.test(f)).sort().map(f => path.join(dir, f));
  if (!ver || !files.length) throw new Error('usage: asc-resubmit.js <version> [dir]');
  const version = async () => (await api('GET', `/v1/apps/${APP}/appStoreVersions?filter[versionString]=${ver}&filter[platform]=IOS`))[0];
  const v = await version();
  const editable = s => ['PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED', 'REJECTED', 'METADATA_REJECTED'].includes(s);
  if (v.attributes.appStoreState === 'WAITING_FOR_REVIEW') {
    // Only the submission that holds this version; others of the app are left alone
    for (const s of await api('GET', `/v1/reviewSubmissions?filter[app]=${APP}&filter[platform]=IOS&filter[state]=WAITING_FOR_REVIEW`)) {
      const items = await api('GET', `/v1/reviewSubmissions/${s.id}/items?include=appStoreVersion`);
      if (!items.some(i => i.relationships.appStoreVersion?.data?.id === v.id)) continue;
      await api('PATCH', `/v1/reviewSubmissions/${s.id}`, { type: 'reviewSubmissions', id: s.id, attributes: { canceled: true } });
      console.log('taken back', s.id);
    }
  }
  console.log('state', await until('editable', async () => { const s = (await version()).attributes.appStoreState; return editable(s) && s; }));
  const loc = (await api('GET', `/v1/appStoreVersions/${v.id}/appStoreVersionLocalizations`)).find(l => l.attributes.locale === 'en-US');
  const set = (await api('GET', `/v1/appStoreVersionLocalizations/${loc.id}/appScreenshotSets`)).find(s => s.attributes.screenshotDisplayType === TYPE);
  const shots = () => api('GET', `/v1/appScreenshotSets/${set.id}/appScreenshots`);
  for (const s of await shots()) await api('DELETE', `/v1/appScreenshots/${s.id}`);
  const ids = [];
  for (const f of files) {
    const buf = fs.readFileSync(f);
    const r = await api('POST', '/v1/appScreenshots', { type: 'appScreenshots', attributes: { fileName: path.basename(f), fileSize: buf.length }, relationships: { appScreenshotSet: { data: { type: 'appScreenshotSets', id: set.id } } } });
    for (const op of r.attributes.uploadOperations) {
      const x = await fetch(op.url, { method: op.method, headers: Object.fromEntries(op.requestHeaders.map(h => [h.name, h.value])), body: buf.subarray(op.offset, op.offset + op.length) });
      if (!x.ok) throw new Error(`upload ${x.status}`);
    }
    await api('PATCH', `/v1/appScreenshots/${r.id}`, { type: 'appScreenshots', id: r.id, attributes: { uploaded: true, sourceFileChecksum: crypto.createHash('md5').update(buf).digest('hex') } });
    ids.push(r.id);
  }
  const done = await until('screenshots processed', async () => {
    const l = await shots();
    if (l.some(s => s.attributes.assetDeliveryState.state === 'FAILED')) throw new Error('a screenshot was refused');
    return l.length === files.length && l.every(s => s.attributes.assetDeliveryState.state === 'COMPLETE') && l;
  });
  if (done.map(s => s.id).join() !== ids.join()) throw new Error('screenshot order differs');
  console.log('screenshots', done.map(s => s.attributes.fileName).join(' '));
  const sub = await api('POST', '/v1/reviewSubmissions', { type: 'reviewSubmissions', attributes: { platform: 'IOS' }, relationships: { app: { data: { type: 'apps', id: APP } } } });
  await api('POST', '/v1/reviewSubmissionItems', { type: 'reviewSubmissionItems', relationships: { reviewSubmission: { data: { type: 'reviewSubmissions', id: sub.id } }, appStoreVersion: { data: { type: 'appStoreVersions', id: v.id } } } });
  await api('PATCH', `/v1/reviewSubmissions/${sub.id}`, { type: 'reviewSubmissions', id: sub.id, attributes: { submitted: true } });
  console.log('sent', sub.id, await until('waiting', async () => { const s = (await version()).attributes.appStoreState; return s === 'WAITING_FOR_REVIEW' && s; }));
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
