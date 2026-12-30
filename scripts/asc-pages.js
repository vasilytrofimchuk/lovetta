#!/usr/bin/env node
// App Store custom product pages (#1751): creates or refreshes them from web/ios/store/pages, then sends them to review.
//   node scripts/asc-pages.js                                  prepare only: pages, texts, screenshots, keywords
//   APPLE_REVIEW_CARD=<card> node scripts/asc-pages.js --submit   the same, then review (no app version involved)
//   node scripts/asc-pages.js --slot                           exit 0 when Apple can take one more submission (two at a time)
// Keywords can only be words of the latest approved version. Links: https://apps.apple.com/app/id6760726614?ppid=<page id>
const crypto = require('crypto'), fs = require('fs'), os = require('os'), path = require('path');
const KEY = 'N8F7ND6K6D', ISS = 'c4ffe75b-490f-40ce-813d-84050f986c54', APP = '6760726614', TYPE = 'APP_IPHONE_67';
const PAGES = [
  // No «roleplay» in any store text, name or caption: Apple refused 1.2 for it (guideline 1.1, 30.12.2026, #1587)
  { dir: 'create', name: 'Create Your Own', keywords: ['create'], promo: 'Design her yourself: her look, her name, her voice and personality. Then start talking. Subscription required.' },
  { dir: 'stories', name: 'Stories and Chat', keywords: ['story', 'chat'], promo: 'Set the scene and share any story with an AI girlfriend who has a character of her own. Subscription required.' },
  { dir: 'selfies', name: 'Selfies and Voice', keywords: ['voice'], promo: 'Ask her for a selfie, get a new photo every day and hear her voice in the chat. Subscription required.' },
  { dir: 'anime', name: 'Anime Girlfriend', keywords: [], promo: 'Your anime AI girlfriend: chat, selfies and stories in anime style, or design your own. Subscription required.' },
];
const SUBMIT = process.argv.includes('--submit');
if (SUBMIT && !process.env.APPLE_REVIEW_CARD) { console.error('APPLE_REVIEW_CARD=<card> is required'); process.exit(1); }
const key = fs.readFileSync(`${os.homedir()}/.appstoreconnect/private_keys/AuthKey_${KEY}.p8`, 'utf8');
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
function token() {
  const n = Math.floor(Date.now() / 1000), h = b64({ alg: 'ES256', kid: KEY, typ: 'JWT' }), p = b64({ iss: ISS, iat: n, exp: n + 1100, aud: 'appstoreconnect-v1' });
  return `${h}.${p}.${crypto.sign('sha256', Buffer.from(`${h}.${p}`), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}
async function api(method, p, body) {
  const r = await fetch(`https://api.appstoreconnect.apple.com${p}`, { method, headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${p} ${r.status} ${t.slice(0, 700)}`);
  return t ? JSON.parse(t).data : null;
}
const EDITABLE = ['PREPARE_FOR_SUBMISSION', 'REJECTED', 'READY_FOR_REVIEW'];

async function pageOf(p) {
  let page = (await api('GET', `/v1/apps/${APP}/appCustomProductPages?limit=70`)).find(x => x.attributes.name === p.name);
  if (!page) {
    page = await api('POST', '/v1/appCustomProductPages', {
      data: { type: 'appCustomProductPages', attributes: { name: p.name }, relationships: { app: { data: { type: 'apps', id: APP } }, appCustomProductPageVersions: { data: [{ type: 'appCustomProductPageVersions', id: '${v}' }] } } },
      included: [
        { type: 'appCustomProductPageVersions', id: '${v}', relationships: { appCustomProductPageLocalizations: { data: [{ type: 'appCustomProductPageLocalizations', id: '${l}' }] } } },
        { type: 'appCustomProductPageLocalizations', id: '${l}', attributes: { locale: 'en-US', promotionalText: p.promo } },
      ],
    });
  }
  return page;
}

async function preparePage(p, page) {
  const version = (await api('GET', `/v1/appCustomProductPages/${page.id}/appCustomProductPageVersions`)).find(v => EDITABLE.includes(v.attributes.state));
  if (!version) { console.log(p.name, 'has no editable version, skipped'); return null; }
  const loc = (await api('GET', `/v1/appCustomProductPageVersions/${version.id}/appCustomProductPageLocalizations`)).find(l => l.attributes.locale === 'en-US');
  if (loc.attributes.promotionalText !== p.promo) await api('PATCH', `/v1/appCustomProductPageLocalizations/${loc.id}`, { data: { type: 'appCustomProductPageLocalizations', id: loc.id, attributes: { promotionalText: p.promo } } });
  let set = (await api('GET', `/v1/appCustomProductPageLocalizations/${loc.id}/appScreenshotSets`)).find(s => s.attributes.screenshotDisplayType === TYPE);
  if (!set) set = await api('POST', '/v1/appScreenshotSets', { data: { type: 'appScreenshotSets', attributes: { screenshotDisplayType: TYPE }, relationships: { appCustomProductPageLocalization: { data: { type: 'appCustomProductPageLocalizations', id: loc.id } } } } });
  const shots = () => api('GET', `/v1/appScreenshotSets/${set.id}/appScreenshots`);
  const dir = path.join(__dirname, '../web/ios/store/pages', p.dir);
  const files = fs.readdirSync(dir).filter(f => /^ios\d+\.png$/.test(f)).sort().map(f => fs.readFileSync(path.join(dir, f)));
  const sums = files.map(b => crypto.createHash('md5').update(b).digest('hex'));
  if ((await shots()).map(s => s.attributes.sourceFileChecksum).join() !== sums.join()) {
    for (const s of await shots()) await api('DELETE', `/v1/appScreenshots/${s.id}`);
    for (const [i, buf] of files.entries()) {
      const r = await api('POST', '/v1/appScreenshots', { data: { type: 'appScreenshots', attributes: { fileName: `${p.dir}${i + 1}.png`, fileSize: buf.length }, relationships: { appScreenshotSet: { data: { type: 'appScreenshotSets', id: set.id } } } } });
      for (const op of r.attributes.uploadOperations) {
        const x = await fetch(op.url, { method: op.method, headers: Object.fromEntries(op.requestHeaders.map(h => [h.name, h.value])), body: buf.subarray(op.offset, op.offset + op.length) });
        if (!x.ok) throw new Error(`upload ${x.status}`);
      }
      await api('PATCH', `/v1/appScreenshots/${r.id}`, { data: { type: 'appScreenshots', id: r.id, attributes: { uploaded: true, sourceFileChecksum: sums[i] } } });
    }
  }
  const end = Date.now() + 80000;
  for (;;) {
    const l = await shots();
    if (l.some(s => s.attributes.assetDeliveryState.state === 'FAILED')) throw new Error(`${p.name}: a screenshot was refused`);
    if (l.length === files.length && l.every(s => s.attributes.assetDeliveryState.state === 'COMPLETE')) break;
    if (Date.now() > end) throw new Error(`${p.name}: screenshots are still being processed`);
    await new Promise(r => setTimeout(r, 3000));
  }
  const rel = `/v1/appCustomProductPageLocalizations/${loc.id}`;
  const have = (await api('GET', `${rel}/searchKeywords`)).map(k => k.id);
  const add = p.keywords.filter(k => !have.includes(k));
  if (add.length) await api('POST', `${rel}/relationships/searchKeywords`, { data: add.map(id => ({ type: 'appKeywords', id })) });
  console.log(p.name, '|', files.length, 'screenshots | keywords:', (await api('GET', `${rel}/searchKeywords`)).map(k => k.id).join(', ') || '—', '|', `https://apps.apple.com/app/id${APP}?ppid=${page.id}`);
  return version;
}

const submissions = states => api('GET', `/v1/reviewSubmissions?filter[app]=${APP}&filter[platform]=IOS&filter[state]=${states}`);

(async () => {
  if (process.argv.includes('--slot')) {
    const busy = await submissions('WAITING_FOR_REVIEW,IN_REVIEW,UNRESOLVED_ISSUES,CANCELING,COMPLETING');
    console.log('in flight:', busy.map(s => `${s.id} ${s.attributes.state}`).join(', ') || 'none');
    process.exit(busy.length < 2 ? 0 : 1);
  }
  const pages = [];
  for (const p of PAGES) pages.push(await pageOf(p)); // one at a time: Apple answers 500 to parallel creates
  const done = await Promise.allSettled(PAGES.map((p, i) => preparePage(p, pages[i])));
  const bad = done.filter(d => d.status === 'rejected');
  if (bad.length) throw new Error(bad.map(b => b.reason.message).join('\n'));
  const versions = done.map(d => d.value).filter(Boolean);
  if (!SUBMIT || !versions.length) return;
  // A submission Apple had no room for stays as a draft with its items: send that one
  let sub = (await submissions('READY_FOR_REVIEW'))[0];
  if (!sub) sub = await api('POST', '/v1/reviewSubmissions', { data: { type: 'reviewSubmissions', attributes: { platform: 'IOS' }, relationships: { app: { data: { type: 'apps', id: APP } } } } });
  const added = (await api('GET', `/v1/reviewSubmissions/${sub.id}/items?include=appCustomProductPageVersion,appStoreVersion&limit=50`)).map(i => i.relationships?.appCustomProductPageVersion?.data?.id);
  if (added.some(id => !versions.some(v => v.id === id))) throw new Error(`the draft submission ${sub.id} holds something else — look before sending`);
  for (const v of versions.filter(v => !added.includes(v.id))) await api('POST', '/v1/reviewSubmissionItems', { data: { type: 'reviewSubmissionItems', relationships: { reviewSubmission: { data: { type: 'reviewSubmissions', id: sub.id } }, appCustomProductPageVersion: { data: { type: 'appCustomProductPageVersions', id: v.id } } } } });
  const sent = await api('PATCH', `/v1/reviewSubmissions/${sub.id}`, { data: { type: 'reviewSubmissions', id: sub.id, attributes: { submitted: true } } });
  console.log('sent', sub.id, sent.attributes.state, versions.length, 'pages');
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
