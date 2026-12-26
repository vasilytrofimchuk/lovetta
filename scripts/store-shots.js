#!/usr/bin/env node
// Store screenshots in the original App Store style (preset «elegant» of appstore_editor.html): real app screens
// from the stand, framed and captioned. Needs a running stand (scripts/stand.sh up).
//   DATABASE_URL=<stand db> STAND_URL=http://127.0.0.1:<port> node scripts/store-shots.js [outDir]
// → <outDir>/ios1..5.png (1320×2868), play1..5.png (1080×1920). Uploads nothing.
const fs = require('fs'), path = require('path'), http = require('http');
const { Client } = require('pg');
const { chromium } = require('playwright');
const ROOT = path.join(__dirname, '..');
const OUT = path.resolve(process.argv[2] || path.join(ROOT, 'tmp/store-shots'));
const BASE = process.env.STAND_URL, DB = process.env.DATABASE_URL;
if (!BASE || !/_stand_/.test(DB || '')) { console.error('STAND_URL and a *_stand_* DATABASE_URL are required'); process.exit(1); }
const R2 = 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev';
const EMMA = 'https://store-shots.local/emma.png'; // her photo from the first App Store set, cut from 3-chat.png
const JADE = `${R2}/images/14c4b4c5-60e1-46c6-91e2-1558f6ddd72c/ddcc7aff-8f3c-4f61-82a4-b786a2e5b74d.png`;
const ORDER = ['Isabella', 'Ruby', 'Rei', 'Zara', 'Jade', 'Mei']; // first in the gallery: varied looks, all 20+
const CHATS = [ // [name, minutes since the last message, messages]
  ['Emma', 2, [
    ['assistant', "That's going to be a great story to tell later. What made you decide to go head-first and try triathlon training?"],
    ['user', 'Send me selfie'],
    ['assistant', "Oh my, you're so sweet! Of course, handsome, I'll take a selfie for you since you asked so nicely.", EMMA]]],
  ['Jade', 34, [
    ['user', 'Finally home. Long day'],
    ['assistant', 'Saved you a spot in the hammock 🌅', JADE],
    ['user', 'Wish I was there right now'],
    ['assistant', 'Me too. Tell me everything, I have all evening for you 💕']]],
  ['Isabella', 180, [['user', 'Good night'], ['assistant', 'Good night, handsome. Dream of me tonight 😘']]],
  ['Sophia', 420, [['user', 'I finished the book!'], ['assistant', 'You finished it? Come here, I want to hear every thought you had']]],
  ['Zara', 900, [['user', 'I got the job!'], ['assistant', "I knew you'd get it. Dinner is on you tonight 😉"]]],
];
const HEADS = ['Design Your\nDream AI Girlfriend', 'Unlimited Chat\n& AI Selfies', 'Someone To\nCome Home To', 'Unique AI Soul\n& Roleplay', 'AI Companions\nFor Every Mood'];

async function seed() {
  const db = new Client({ connectionString: DB }); await db.connect();
  const { rows: [u] } = await db.query("SELECT id FROM users WHERE email='conativer+stand_progress@gmail.com'");
  await db.query('DELETE FROM user_companions WHERE user_id=$1', [u.id]);
  await db.query('DELETE FROM subscriptions WHERE user_id=$1', [u.id]);
  await db.query("INSERT INTO subscriptions(user_id,plan,status,current_period_end) VALUES($1,'monthly','active',NOW()+interval '30 days')", [u.id]);
  await db.query('UPDATE companion_templates SET sort_order = 100 + id');
  for (const [i, n] of ORDER.entries()) await db.query('UPDATE companion_templates SET sort_order=$1 WHERE name=$2', [i, n]);
  const ids = {};
  for (const [name, ago, msgs] of CHATS) {
    const { rows: [c] } = await db.query(`INSERT INTO user_companions(user_id,template_id,name,personality,avatar_url,traits,communication_style,age)
      SELECT $1,id,name,personality,avatar_url,traits,communication_style,age FROM companion_templates WHERE name=$2 RETURNING id`, [u.id, name]);
    const { rows: [v] } = await db.query('INSERT INTO conversations(user_id,companion_id,created_at) VALUES($1,$2,NOW()-interval \'40 days\') RETURNING id', [u.id, c.id]);
    // Earlier days of talking, so the header shows a real relationship level and not «Just met»
    await db.query("INSERT INTO messages(conversation_id,role,content,created_at) SELECT $1,'user','Hey you',NOW()-(d||' days')::interval FROM generate_series(1,16) d", [v.id]);
    for (const [i, [role, text, media]] of msgs.entries())
      await db.query("INSERT INTO messages(conversation_id,role,content,media_url,media_type,created_at) VALUES($1,$2,$3,$4,$5,NOW()-($6||' minutes')::interval)",
        [v.id, role, text, media || null, media ? 'image' : null, ago + msgs.length - 1 - i]);
    ids[name] = c.id;
  }
  await db.end();
  return ids;
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const ids = await seed();
  const login = await (await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'conativer+stand_progress@gmail.com', password: 'Test1234!' }) })).json();
  if (!login.accessToken) throw new Error('login: ' + JSON.stringify(login));
  // The page under the frame: static files from the repo, so the canvas stays exportable
  const srv = http.createServer((q, r) => fs.readFile(path.join(ROOT, decodeURIComponent(q.url.split('?')[0])), (e, b) => { r.writeHead(e ? 404 : 200, { 'Content-Type': q.url.endsWith('.html') ? 'text/html' : 'application/octet-stream' }); r.end(b); })).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const STATIC = `http://127.0.0.1:${srv.address().port}`;
  const browser = await chromium.launch();
  try {
    const cut = await browser.newPage();
    await cut.goto(`${STATIC}/scripts/logo_editor.html`, { waitUntil: 'domcontentloaded' });
    const crop = (file, x, y, w, h) => cut.evaluate(async ([u, x, y, w, h]) => {
      const i = await createImageBitmap(await (await fetch(u)).blob()); const c = document.createElement('canvas'); c.width = w; c.height = h;
      c.getContext('2d').drawImage(i, -x, -y); return c.toDataURL('image/png').split(',')[1];
    }, [`/public/assets/appsotre/${file}`, x, y, w, h]);
    const emma = Buffer.from(await crop('3-chat.png', 49, 1021, 838, 1117), 'base64');
    const bar = await crop('3-chat.png', 0, 0, 1320, 186);

    const TOP = 62, BOTTOM = 14;
    const ctx = await browser.newContext({ viewport: { width: 440, height: 956 - TOP - BOTTOM }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, locale: 'en-US', timezoneId: 'America/Los_Angeles' });
    await ctx.addInitScript(([a, r]) => { Math.random = () => 0.999999; /* the gallery shuffle keeps the order */ localStorage.setItem('lovetta-token', a); localStorage.setItem('lovetta-refresh-token', r || ''); localStorage.setItem('lovetta-pwa-dismissed', '1'); }, [login.accessToken, login.refreshToken]);
    await ctx.route(/accounts\.google\.com|tiktok|googletagmanager|sentry|\/s\/o\.js/, r => r.abort());
    await ctx.route(EMMA, r => r.fulfill({ body: emma, contentType: 'image/png' }));
    const page = await ctx.newPage();
    const raws = [];
    const snap = async () => {
      await page.waitForTimeout(1500);
      await page.waitForFunction(() => [...document.images].every(i => i.complete), null, { timeout: 20000 });
      raws.push((await page.screenshot()).toString('base64'));
    };
    const go = async p => { await page.goto(`${BASE}/my${p}`, { waitUntil: 'load' }); await page.waitForTimeout(2500); };
    await go('/create'); await page.getByText('Choose a Soul').first().click(); await snap();
    await go(`/chat/${ids.Emma}`); await snap();
    await go(`/chat/${ids.Jade}`); await snap();
    await go(`/chat/${ids.Isabella}`); await page.getByText('Isabella', { exact: true }).first().click(); await snap();
    await go('/');
    // One-off prompts (rate the app, create another) are not what the store should show
    await page.evaluate(() => {
      const list = [...document.querySelectorAll('*')];
      for (const t of ['Enjoying Lovetta?', 'Based on your chats']) {
        let e = list.find(x => x.children.length === 0 && x.textContent.trim() === t);
        while (e && e.parentElement && !/Emma/.test(e.parentElement.textContent)) e = e.parentElement;
        if (e) e.style.display = 'none';
      }
    });
    await snap();

    const ed = await browser.newPage();
    await ed.goto(`${STATIC}/scripts/appstore_editor.html`, { waitUntil: 'load' });
    await ed.waitForFunction(() => document.querySelectorAll('canvas').length > 0);
    await ed.evaluate(() => document.fonts.load('600 120px Sora', 'Design'));
    for (const [i, raw] of raws.entries()) for (const [kind, w, h] of [['ios', 1320, 2868], ['play', 1080, 1920]]) {
      const png = await ed.evaluate(async ([raw, bar, head, w, h, top]) => {
        const img = async s => { const i = new Image(); i.src = 'data:image/png;base64,' + s; await i.decode(); return i; };
        const full = document.createElement('canvas'); full.width = 1320; full.height = 2868;
        const f = full.getContext('2d'); f.fillStyle = '#0f0a1a'; f.fillRect(0, 0, 1320, 2868);
        f.drawImage(await img(bar), 0, 0); f.drawImage(await img(raw), 0, top * 3);
        if (w !== 1320) { f.fillStyle = '#0f0a1a'; f.fillRect(400, 0, 520, 180); } window.NO_ISLAND = w !== 1320;
        full.complete = true; images[0] = full; document.getElementById('headline0').value = head;
        const big = renderOne(0, true);
        if (w === 1320) return big.toDataURL('image/png').split(',')[1];
        // Google Play allows at most 2:1 — same picture on a wider background, less air above and below
        const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d');
        const grad = g.createLinearGradient(0, 0, 0, h); grad.addColorStop(0, '#140e28'); grad.addColorStop(1, '#080414'); g.fillStyle = grad; g.fillRect(0, 0, w, h);
        const k = 0.7, W = 1320 * k; g.drawImage(big, 0, 60, 1320, h / k, (w - W) / 2, 0, W, h);
        return c.toDataURL('image/png').split(',')[1];
      }, [raw, bar, HEADS[i], w, h, TOP]);
      fs.writeFileSync(path.join(OUT, `${kind}${i + 1}.png`), Buffer.from(png, 'base64'));
    }
    console.log('ok', OUT);
  } finally { await browser.close(); srv.close(); }
})().catch(e => { console.error(e); process.exit(1); });
