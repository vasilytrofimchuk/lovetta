#!/usr/bin/env node
// Store screenshots in the original App Store style (preset «elegant» of appstore_editor.html): real app screens
// from the stand, framed and captioned. Needs a running stand (scripts/stand.sh up).
//   DATABASE_URL=<stand db> STAND_URL=http://127.0.0.1:<port> node scripts/store-shots.js [outDir] [set]
// set: main (the store page, default) or a personal page — create, roleplay, selfies, anime.
// → <outDir>/ios1..N.png (1320×2868), play1..N.png (1080×1920). Uploads nothing.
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
const SCARLETT = `${R2}/images/5dde5e3d-39a1-44f5-9782-521747182d85/065bede2-498a-4a8a-aeaa-e6d8e881bf05.png`, SCARLETT_AVATAR = `${R2}/avatars/custom/d7ede44e-5676-4672-868b-3704ca0399dd.jpg`;
const ZARA = `${R2}/images/8fdee8cc-6b5c-4280-ab9b-a005f7648abf/f0d2983e-f101-4203-86f0-2d300d28fbef.png`, SOPHIA = `${R2}/images/8419a090-9b20-4092-bd9b-a22bd3b22bf4/b9d328d2-76e4-4160-9ae2-895d100f20a0.png`;
const REI = `${R2}/images/0cf88831-e77f-43c3-ac7e-56a88570ef6b/015cd2ec-d2b9-4899-9f04-5bca31087d6f.jpg`, YUKI = `${R2}/images/359cd4d6-c75f-40cd-8990-f9e836a0a41a/c94dbecd-0079-4cb0-b212-a8fab45c1585.png`;
const ORDER = ['Isabella', 'Ruby', 'Rei', 'Zara', 'Jade', 'Mei', 'Yuki']; // first in the gallery: varied looks, all 20+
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
  ['Isabella', 180, [
    ['assistant', 'Pick a place for us tonight. Anywhere in the world'],
    ['user', 'Paris. A tiny cafe, and we have never met'],
    ['assistant', 'Oh, I like this game already. You start 😏'],
    ['user', '*opens the door of a tiny cafe in Paris* Is this seat taken?'],
    ['assistant', '[scene: Paris, rain on the window] *looks up from her book* Only if you promise not to be boring.'],
    ['user', 'I just missed the last train'],
    ['assistant', "*slides you her cup* Then the night is ours. Tell me who you are, stranger. And I'll know if you lie 😉"]]],
  ['Sophia', 420, [
    ['user', 'What are you up to?'],
    ['assistant', "Morning light, a good book, and I keep thinking about you", SOPHIA],
    ['user', 'Read me something'],
    ['assistant', 'Come closer then. Chapter one 📖']]],
  ['Zara', 900, [
    ['user', 'Detective, you wanted to see me?'],
    ['assistant', '[scene: Her office, midnight] Close the door. You saw her last.', ZARA],
    ['user', 'And if I say nothing?'],
    ['assistant', "*leans in* Then we'll be here until morning"]]],
  ['Scarlett', 1200, [
    ['user', 'You are exactly how I imagined you'],
    ['assistant', 'Good work 😌 Now come sit with me', SCARLETT],
    ['user', 'What should we do tonight?'],
    ['assistant', 'Your playlist, my terrible dancing']]],
  ['Rei', 1500, [
    ['user', 'Send me a selfie?'],
    ['assistant', "Since you asked so nicely… don't stare too long 💜", REI],
    ['user', 'Too late'],
    ['assistant', "I've already figured you out, you know"]]],
  ['Yuki', 1800, [
    ['user', 'Still awake?'],
    ['assistant', 'An old library, and you on my mind', YUKI],
    ['user', 'Save me a seat'],
    ['assistant', 'Always. Tell me about your day']]],
];
const SCARLETT_SOUL = "She's a painter with a messy studio and a loud laugh. Teases you, remembers every little thing, and always has a plan for the weekend.";
const SETS = {
  main: [
    ['Design Your\nDream AI Girlfriend', s => s.gallery()],
    ['Unlimited Chat\n& AI Selfies', s => s.chat('Emma')],
    ['Someone To\nCome Home To', s => s.chat('Jade')],
    ['Unique AI Soul\n& Roleplay', s => s.profile('Isabella')],
    ['AI Companions\nFor Every Mood', s => s.home()]],
  create: [
    ['Create Your Own\nAI Girlfriend', s => s.creator()],
    ['Choose Her Voice\n& Personality', s => s.creator(true)],
    ['Then\nMeet Her', s => s.chat('Scarlett')],
    ['Or Pick\nA Ready Soul', s => s.gallery()]],
  roleplay: [
    ['Roleplay\nAny Story', s => s.chat('Zara')],
    ['You Set\nThe Scene', s => s.chat('Isabella')],
    ['Every Soul Has\nA Character', s => s.profile('Zara')],
    ['A Different Story\nIn Every Chat', s => s.home()]],
  selfies: [
    ['Ask Her\nFor A Selfie', s => s.chat('Emma')],
    ['A New Photo\nEvery Day', s => s.chat('Jade')],
    ['Hear Her Voice\nIn Every Message', s => s.chat('Sophia')],
    ['Pick The Voice\nYou Like', s => s.creator(true)]],
  anime: [
    ['Your Anime\nAI Girlfriend', s => s.gallery('Anime')],
    ['Chat & Selfies\nIn Anime Style', s => s.chat('Rei')],
    ["She's There\nEvery Evening", s => s.chat('Yuki')],
    ['Unique AI Soul\n& Roleplay', s => s.profile('Rei')]],
};
const SET = SETS[process.argv[3] || 'main'];
if (!SET) { console.error('set: ' + Object.keys(SETS).join(', ')); process.exit(1); }

async function seed() {
  const db = new Client({ connectionString: DB }); await db.connect();
  const { rows: [u] } = await db.query("SELECT id FROM users WHERE email='conativer+stand_progress@gmail.com'");
  await db.query('DELETE FROM user_companions WHERE user_id=$1', [u.id]);
  await db.query('DELETE FROM subscriptions WHERE user_id=$1', [u.id]);
  await db.query("INSERT INTO subscriptions(user_id,plan,status,current_period_end) VALUES($1,'monthly','active',NOW()+interval '30 days')", [u.id]);
  await db.query('UPDATE companion_templates SET sort_order = 100 + id');
  for (const [i, n] of ORDER.entries()) await db.query('UPDATE companion_templates SET sort_order=$1 WHERE name=$2', [i, n]);
  // The anime page shows the four girls of 19+; the store must not see «18» next to a drawn face
  await db.query("UPDATE companion_templates SET is_active = NOT ($1 AND style='anime' AND age < 19)", [process.argv[3] === 'anime']);
  const ids = {};
  for (const [name, ago, msgs] of CHATS) {
    const { rows: [c] } = await db.query(`INSERT INTO user_companions(user_id,template_id,name,personality,avatar_url,traits,communication_style,age)
      SELECT $1,id,name,personality,avatar_url,traits,communication_style,age FROM companion_templates WHERE name=$2 RETURNING id`, [u.id, name === 'Scarlett' ? 'Ruby' : name]);
    if (name === 'Scarlett') await db.query('UPDATE user_companions SET template_id=NULL, name=$2, personality=$3, avatar_url=$4 WHERE id=$1', [c.id, name, SCARLETT_SOUL, SCARLETT_AVATAR]);
    const { rows: [v] } = await db.query('INSERT INTO conversations(user_id,companion_id,created_at) VALUES($1,$2,NOW()-interval \'40 days\') RETURNING id', [u.id, c.id]);
    // Earlier days of talking, so the header shows a real relationship level and not «Just met»
    await db.query("INSERT INTO messages(conversation_id,role,content,created_at) SELECT $1,'user','Hey you',NOW()-((d+3)||' days')::interval FROM generate_series(1,16) d", [v.id]);
    await db.query("INSERT INTO messages(conversation_id,role,content,created_at) VALUES($1,'assistant','Today was a good day. Because of you 💕',NOW()-interval '3 days')", [v.id]);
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
      // Animated avatars: the first frame, not a blink
      await page.evaluate(() => Promise.all([...document.querySelectorAll('video')].map(v => new Promise(r => { v.pause(); v.loop = false; if (!v.currentTime) return r(); v.onseeked = r; setTimeout(r, 1500); v.currentTime = 0; }))));
      await page.waitForTimeout(300);
      raws.push((await page.screenshot()).toString('base64'));
    };
    const go = async p => { await page.goto(`${BASE}/my${p}`, { waitUntil: 'load' }); await page.waitForTimeout(2500); };
    const screens = {
      async gallery(style) { await go('/create'); await page.getByText('Choose a Soul').first().click(); if (style) await page.getByRole('button', { name: style, exact: true }).click(); },
      async chat(name) { await go(`/chat/${ids[name]}`); },
      async profile(name) { await go(`/chat/${ids[name]}`); await page.getByText(name, { exact: true }).first().click(); },
      async home() {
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
      },
      async creator(bottom) {
        await go('/create'); await page.getByText('Be the Creator').first().click();
        await page.locator(`img[src="${SCARLETT_AVATAR}"]`).click();
        await page.locator('.fixed.inset-0.z-50 video').click({ timeout: 2500 }).catch(() => {}); // her preview clip, when she has one
        await page.getByPlaceholder('Give her a name...').fill('Scarlett');
        await page.locator('textarea').fill(SCARLETT_SOUL);
        for (const t of ['playful', 'artistic', 'caring']) { await page.getByPlaceholder('e.g. playful').fill(t); await page.getByPlaceholder('e.g. playful').press('Enter'); }
        await page.evaluate(() => document.activeElement?.blur());
        await page.getByTestId('companion-create-scroll-region').evaluate((e, b) => { e.scrollTop = b ? e.scrollHeight : 0; }, !!bottom);
      },
    };
    for (const [, open] of SET) { await open(screens); await snap(); }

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
      }, [raw, bar, SET[i][0], w, h, TOP]);
      fs.writeFileSync(path.join(OUT, `${kind}${i + 1}.png`), Buffer.from(png, 'base64'));
    }
    console.log('ok', OUT);
  } finally { await browser.close(); srv.close(); }
})().catch(e => { console.error(e); process.exit(1); });
