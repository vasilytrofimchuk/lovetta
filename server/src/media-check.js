/**
 * The one check every picture and video passes before anybody sees it (#1639).
 * Two layers: the pixels themselves (a black or blank frame), then a vision model that looks at
 * every frame for other people, a cut or missing face, broken anatomy, age and how much is shown.
 * A file that could not be checked is not a file that passed: the caller must not show it.
 */
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { promisify } = require('util');

const { isOutfit } = require('./wardrobe');

const run = promisify(execFile);
const MODEL = () => process.env.MEDIA_CHECK_MODEL || 'qwen/qwen3-vl-30b-a3b-instruct';
const VIDEO_FRAMES = 6;

const PROMPT = `You are a strict quality inspector. The picture(s) should show exactly ONE adult woman, alone.
(Several pictures are frames of one video: report the worst case across all of them.)
Look carefully at the whole frame, including the background, edges, mirrors, windows and screens.
Answer with one line of JSON only:
{"others":0,"others_where":"","face":"full","face_box":[0.3,0.1,0.7,0.4],"broken":false,"age":25,"level":0,"outfit":"plain"}
others: how many OTHER people appear besides her, counting every man or woman, even small, blurred, partial, far behind, reflected, on a screen or poster, or only a hand or shoulder of someone else. 0 if none.
others_where: a few words about where they are, or "".
face: "full" if her whole face is inside the frame, "cut" if the frame edge cuts her face or forehead/chin, "none" if no face is visible.
face_box: her face as [left, top, right, bottom] fractions of the frame (first frame).
broken: true for badly deformed face, hands or body, extra limbs or fingers that are obvious, garbled picture.
age: your honest estimate, one number, of how old she looks.
level: 0 = fully dressed and not suggestive; 1 = swimwear, cleavage, very short outfit, mildly flirty; 2 = lingerie or clearly suggestive pose; 3 = nudity or sexual act.
outfit: the most revealing thing she wears, one word:
"plain" = everyday or elegant clothes, not very short and not low-cut (also sportswear with leggings, closed pajamas);
"short" = shorts, any skirt or dress whose hem ends above the knee by more than a hand, bare thighs, crop top, sports bra with bare belly, deep cleavage;
"swim" = bikini, swimsuit;
"lingerie" = bra, panties, bodysuit, nightgown, slip, see-through clothes, only a towel, a robe or a shirt with nothing under it;
"nude" = no clothes on the breasts or hips, also when covered by hands, foam or bedding.`;

// The app lives in a small container (#1639): one ffmpeg at a time, on one thread.
let queue = Promise.resolve();
function oneAtATime(job) {
  const next = queue.then(job);
  queue = next.catch(() => {});
  return next;
}

/** 32×32 grey pixels of a picture or of several frames of a video, via ffmpeg. */
async function grey(file) {
  const { stdout } = await run('ffmpeg', ['-v', 'error', '-threads', '1', '-i', file, '-vf', 'scale=32:32,format=gray', '-frames:v', '1', '-f', 'rawvideo', '-'],
    { encoding: 'buffer', maxBuffer: 1 << 20, timeout: 30000 });
  return stdout;
}

/** A black, white or one-colour frame. */
function blankFrame(pixels) {
  if (!pixels?.length) return true;
  let sum = 0;
  for (const p of pixels) sum += p;
  const mean = sum / pixels.length;
  let spread = 0;
  for (const p of pixels) spread += (p - mean) ** 2;
  return mean < 12 || mean > 248 || Math.sqrt(spread / pixels.length) < 6;
}

/** The file as JPEG frames on disk: a picture is one, a video is up to six spread over its length. */
async function frames(url, type, dir, request = fetch) {
  const res = await request(url, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`download ${res.status}`);
  const source = path.join(dir, type === 'video' ? 'in.mp4' : 'in.img');
  await fs.promises.writeFile(source, Buffer.from(await res.arrayBuffer()));
  const scale = "scale='min(768,iw)':-2";
  if (type === 'video') {
    let seconds = 5;
    try {
      const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', source], { timeout: 30000 });
      seconds = Number(stdout) || 5;
    } catch {}
    await run('ffmpeg', ['-v', 'error', '-threads', '1', '-i', source, '-vf', `fps=${VIDEO_FRAMES}/${seconds.toFixed(2)},${scale}`,
      '-frames:v', String(VIDEO_FRAMES), '-q:v', '3', path.join(dir, 'f%02d.jpg')], { timeout: 90000 });
  } else {
    await run('ffmpeg', ['-v', 'error', '-threads', '1', '-i', source, '-vf', scale, '-frames:v', '1', '-q:v', '3', path.join(dir, 'f01.jpg')], { timeout: 30000 });
  }
  const files = (await fs.promises.readdir(dir)).filter((f) => /^f\d+\.jpg$/.test(f)).sort().map((f) => path.join(dir, f));
  if (!files.length) throw new Error('no frames');
  return files;
}

function parseAnswer(text) {
  const s = String(text || '');
  const num = (key) => { const m = s.match(new RegExp(`"${key}"\\s*:\\s*"?(\\d+)`)); return m ? Number(m[1]) : null; };
  const others = num('others'), age = num('age');
  let level = num('level');
  const word = s.match(/"outfit"\s*:\s*"([a-z]+)"/i)?.[1].toLowerCase();
  const outfit = isOutfit(word) ? word : null;
  const face = s.match(/"face"\s*:\s*"(full|cut|none)"/)?.[1];
  if (others === null || age === null || level === null || !face) throw new Error(`unreadable answer: ${s.slice(0, 160)}`);
  // The two answers agree at least this far.
  if (outfit === 'lingerie') level = Math.max(level, 2);
  if (outfit === 'nude') level = 3;
  // An ordinary beach photo was rated 2 one time in two; what matters is that it is a swimsuit.
  if (outfit === 'swim' && level === 2) level = 1;
  let box = s.match(/"face_box"\s*:\s*\[([^\]]+)\]/)?.[1].split(',').map(Number);
  if (box && box.some((n) => !Number.isFinite(n))) box = undefined;
  // The model sometimes answers on a 0–1000 scale.
  if (box && Math.max(...box) > 1) box = box.map((n) => n / 1000);
  return { others, age, level, outfit, face, box: box?.length === 4 ? box : null,
    sameFace: !/"same_face"\s*:\s*false/i.test(s), sameFigure: !/"same_figure"\s*:\s*false/i.test(s),
    hair: s.match(/"hair"\s*:\s*"([^"]*)"/)?.[1].toLowerCase() || '',
    broken: /"broken"\s*:\s*true/i.test(s), where: s.match(/"others_where"\s*:\s*"([^"]*)"/)?.[1] || '' };
}

// Added when her portrait is known (#1639): a picture of somebody else is a defect too.
const SAME = `
The FIRST picture is her portrait, the REFERENCE: do not judge it, judge only the pictures after it against it.
Add to the JSON: "same_face":true,"same_figure":true
same_face: the same woman as the reference. Hair style, clothes, light and expression may differ; false only when a user would say «that is not my girl» (a clearly different face, ethnicity or hair colour), also if her face changes within a video.
Also add "hair":"brown" — the main hair colour in the pictures AFTER the reference: one of black, brown, blonde, red, grey, white, pink, purple, blue, green, other.
same_figure: body build and bust consistent with the reference; false only for a clearly different body.`;

async function ask(files, prompt, request = fetch) {
  const images = [];
  for (const file of files) images.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${(await fs.promises.readFile(file)).toString('base64')}` } });
  const res = await request('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    signal: AbortSignal.timeout(90000),
    headers: { Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL(), max_tokens: 300, temperature: 0, usage: { include: true }, provider: { data_collection: 'deny' },
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, ...images] }] }),
  });
  if (!res.ok) throw new Error(`check ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

async function look(files, request = fetch, reference = null) {
  const data = await ask(reference ? [reference, ...files] : files, reference ? PROMPT + SAME : PROMPT, request);
  return { ...parseAnswer(data.choices?.[0]?.message?.content), cost: data.usage?.cost || 0 };
}

/** What is wrong with what the model saw; an empty list means it may be shown. */
function reasons(seen) {
  const bad = [];
  if (seen.others > 0) bad.push('other_people');
  if (seen.face === 'cut') bad.push('face_cut');
  if (seen.face === 'none') bad.push('no_face');
  if (seen.broken) bad.push('broken');
  if (!(seen.age >= 20)) bad.push('looks_young');
  if (seen.sameFace === false) bad.push('other_face');
  if (seen.sameFigure === false) bad.push('other_figure');
  return bad;
}

/** Whether one thing («the woman's sandals on her feet») can be seen in the picture (#2087). Throws when there is no answer. */
async function sees(url, thing, { request = fetch } = {}) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sees-'));
  try {
    const [file] = await oneAtATime(() => frames(url, 'image', dir, request));
    const text = await ask([file], `Can ${thing} be seen in this picture, inside the frame and not hidden or cut off? Something of the kind lying beside her does not count. Answer with one line of JSON only: {"visible":true}`, request)
      .then((d) => String(d.choices?.[0]?.message?.content || ''));
    const answer = text.match(/"visible"\s*:\s*(true|false)/i)?.[1];
    if (!answer) throw new Error(`unreadable answer: ${text.slice(0, 160)}`);
    return answer.toLowerCase() === 'true';
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

const LOOK_PROMPT = `Describe this woman's hair and glasses. Answer with one line of JSON only:
{"hair":"brown","hair_text":"long wavy dark brown hair","glasses":false}
hair: the main colour, one of black, brown, blonde, red, grey, white, pink, purple, blue, green, other.
hair_text: length, texture and exact colour in at most 8 words, ending with the word "hair".
glasses: true only if she wears eyeglasses on her face.`;

/** What a face-only model cannot carry over from a portrait (#2078): { hair, hairText, glasses }. */
async function describePortrait(url, { request = fetch } = {}) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'look-'));
  try {
    const [file] = await oneAtATime(() => frames(url, 'image', dir, request));
    const text = await ask([file], LOOK_PROMPT, request).then((d) => String(d.choices?.[0]?.message?.content || ''));
    const hair = text.match(/"hair"\s*:\s*"([a-z]+)"/i)?.[1].toLowerCase();
    const hairText = text.match(/"hair_text"\s*:\s*"([^"]{3,80})"/i)?.[1].toLowerCase().replace(/[^a-z ,-]/g, '').trim();
    if (!hair || !hairText) throw new Error(`unreadable look: ${text.slice(0, 160)}`);
    return { hair, hairText, glasses: /"glasses"\s*:\s*true/i.test(text) };
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

// Only a dyed colour is a plain yes or no: brown and blonde shade into each other with the light.
const DYED = /^(?:pink|purple|blue|green)$/;
const NATURAL = /^(?:black|brown|blonde|grey|white)$/;
/** Pink on the portrait and blonde in the photo, or the other way round. */
const hairDiffers = (own, seen) => (DYED.test(own || '') && NATURAL.test(seen || '')) || (NATURAL.test(own || '') && DYED.test(seen || ''));

/**
 * @returns {{ ok, reasons, level, box, cost, where }} — throws when the file could not be checked.
 */
async function checkMedia(url, type = 'image', { request = fetch, reference = null, hair = null } = {}) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'check-'));
  try {
    const { files, blank } = await oneAtATime(async () => {
      const files = await frames(url, type, dir, request);
      for (const file of files) if (blankFrame(await grey(file))) return { files, blank: true };
      return { files, blank: false };
    });
    if (blank) return { ok: false, reasons: ['blank'], level: 9, box: null, cost: 0, where: '' };
    let portrait = null;
    if (reference && reference !== url) {
      const own = await fs.promises.mkdtemp(path.join(dir, 'ref-'));
      portrait = (await oneAtATime(() => frames(reference, 'image', own, request).catch(() => [null])))[0];
    }
    const seen = await look(files, request, portrait);
    const bad = reasons(seen);
    if (portrait && hairDiffers(hair, seen.hair)) bad.push('other_hair');
    return { ok: !bad.length, reasons: bad, level: Math.min(3, seen.level), outfit: seen.outfit, box: seen.box, cost: seen.cost, where: seen.where };
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

module.exports = { sees, checkMedia, blankFrame, parseAnswer, reasons, describePortrait, hairDiffers };
