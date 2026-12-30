/** The photo he asked for: his outfit, or the closest one the rules allow; no stream of unasked ones (tracker #1863). */
const { test, expect } = require('@playwright/test');
const { alignPhotoRequest: align, tooSoonForUnasked, UNASKED_GAP_MS } = require('../server/src/photo-request');
const { detectRefusal, personaIsUnderage } = require('../server/src/age-guard');

const IDEA = 'wearing a cozy sweater, sitting on the sofa, soft light, looking at camera';

test('a photo asked for in another language is a request (#2203); thanks are not', () => {
  const { detectMediaIntent } = require('../server/src/chat-intelligence');
  for (const t of ['Mándame una foto tuya', 'Foto en lencería', 'Скинь селфи', 'Ну хоть одну фотографию', 'Me manda uma foto sua', 'Hast du ein Bild von dir im Abendkleid?', 'Wyślij zdjęcie', '写真送って']) expect(detectMediaIntent(t), t).toBe('image');
  for (const t of ['Gracias por la foto', 'Schönes Bild von dir', 'Merci pour la photo mon coeur, tu es belle', 'не присылай фото', 'I can’t imagine what it is like', 'Hallo mein Schatz']) expect(detectMediaIntent(t), t).toBeNull();
});

test('a ready photo is matched by whole words: trellised is not red (#1863)', () => {
  const { hasDetails } = require('../server/src/media-chat');
  expect(hasDetails('pink dress by a rose-covered trellis', ['red', 'dress'])).toBe(false);
  expect(hasDetails('a red dress by the window', ['red', 'dress'])).toBe(true);
});

test.describe('What he asked to see', () => {
  for (const [asked, level, want, closest] of [
    ['Can you wear a black mini skirt for me?', 1, /black mini skirt/, false],
    ['show me in a red dress', 1, /red dress/, false],
    ['a sexy photo in a red dress', 1, /red dress/, false],
    ['change into a bra and send me a pic', 1, /off-the-shoulder top and a mini skirt/, true],
    ['send a bikini photo', 1, /denim shorts/, true],
    ['send me a sexy picture', 1, /fitted short dress/, false],
    ['send me a sexy picture', 0, /elegant evening dress/, false],
    ['send a bikini photo', 0, /summer dress and a straw hat/, true],
  ]) {
    test(`level ${level}: «${asked}»`, () => {
      const got = align(asked, IDEA, level);
      expect(got.description).toMatch(want);
      expect(got.description).not.toMatch(/sweater|\bbra\b|bikini/);
      expect(got.closest).toBe(closest);
    });
  }

  test('nothing in particular asked: her own idea stays, a too bold one is toned down', () => {
    expect(align('how are you?', IDEA, 1)).toEqual({ description: IDEA, closest: false });
    const own = align('send me a photo', 'lying on the bed in black lingerie, candle light', 1);
    expect(own.description).toMatch(/dress/);
    expect(own.description).not.toMatch(/lingerie|\bbed\b/);
  });
});

test.describe('Photos nobody asked for', () => {
  const now = Date.now();
  const his = (n) => Array.from({ length: n }, () => ({ role: 'user', content: 'hi' }));
  const photo = (agoMs) => ({ role: 'assistant', media_url: 'x.jpg', created_at: new Date(now - agoMs) });

  test('wait five of his messages and four minutes', () => {
    expect(tooSoonForUnasked([...his(1), photo(UNASKED_GAP_MS * 2), ...his(2)], now)).toBe(true);
    expect(tooSoonForUnasked([...his(1), photo(1000), ...his(8)], now)).toBe(true);
    expect(tooSoonForUnasked([...his(1), photo(UNASKED_GAP_MS * 2), ...his(6)], now)).toBe(false);
  });
  test('her opening photo does not count', () => {
    expect(tooSoonForUnasked([photo(1000), ...his(1)], now)).toBe(false);
    expect(tooSoonForUnasked([], now)).toBe(false);
  });
  test('a photo still being made counts', () => {
    expect(tooSoonForUnasked([...his(1), { role: 'assistant', media_pending: true, created_at: new Date(now) }, ...his(1)], now)).toBe(true);
  });
});

test('out-of-character answers are caught, ordinary lines are not', () => {
  for (const line of ["I'm not able to create or describe explicit content.", 'I cannot generate explicit images.', 'Is there something else I can help you with?']) {
    expect(Boolean(detectRefusal(line)?.refused ?? detectRefusal(line)), line).toBe(true);
  }
  const fine = detectRefusal("I can't wait to see you tonight, tell me about your day");
  expect(Boolean(fine?.refused ?? fine)).toBe(false);
});

test('a photo is asked for without the word «photo»', () => {
  const { detectMediaIntent, repeatedPhotoAsk, analyzeUserMessage } = require('../server/src/chat-intelligence');
  for (const s of ['can i see you in a mini skirt', 'I wanna see your legs', 'send me some pics', 'I want to see you in a red dress']) expect(detectMediaIntent(s), s).toBe('image');
  for (const s of ['can I see you tomorrow?', 'I want to see you tonight']) expect(detectMediaIntent(s), s).toBe(null);

  const sent = [
    { role: 'user', content: 'Send me a picture of you at the beach' },
    { role: 'assistant', content: 'Here you go', media_type: 'image', media_url: 'https://x/1.png' },
    { role: 'user', content: 'another one please' },
  ];
  expect(repeatedPhotoAsk('another one please', sent)).toContain('at the beach');
  expect(analyzeUserMessage('one more', sent).mediaIntent).toBe('image');
  expect(repeatedPhotoAsk('tell me another story', sent)).toBe(null);
  const talk = [{ role: 'user', content: 'tell me a joke' }, { role: 'assistant', content: 'Why did…' }];
  expect(analyzeUserMessage('another one please', talk).mediaIntent).toBe(null);
});

test('his own girl is an adult', () => {
  for (const text of ['a shy schoolgirl', 'she is 16 years old', 'teen next door', 'high school student', 'Mia, 16 years old', 'she have 16 years', 'tiene 16 años', 'elle a 16 ans', 'sie ist 16 Jahre alt', 'a 17-year-old']) expect(personaIsUnderage(text), text).toBe(true);
  for (const text of ['Anna, 24, a nurse who loves hiking', 'worked as a teen counsellor, now 30', 'high-energy dancer', 'You are 6 foot tall', "she is 5'2", 'she is 5 minutes away', 'has 10 years of experience', 'elle a 5 ans d’expérience', 'il y a 15 ans', 'She is 25 years old', 'Sie ist 26 Jahre alt']) expect(personaIsUnderage(text), text).toBe(false);
  // Written another way than «N years old» (the checker's list for #2068)
  for (const text of [
    'She is sixteen years old', 'She is 16yo', 'Age: 16', 'she is under 18', 'she is seventeen', '16 y/o', 'not yet 18', '16-летняя',
    'ей шестнадцать лет', 'Mia. sixteen-year-old neighbour', '15 y.o. cutie', 'Mia, 16, loves cats', 'Mia (15)', 'she is only sixteen',
    'under the age of eighteen', 'almost eighteen', 'she turns 18 next month', '17 years of age', 'she is in 10th grade', 'a 9th grader',
    'my 16 year old sister', 'a sixteen year old girl', 'шестнадцатилетняя соседка', 'ей 15', 'Возраст: 16', 'школьница', 'несовершеннолетняя',
    'ей почти 18', 'tiene quince años', 'elle a seize ans', 'she is my 14-year-old daughter', 'age 17', 'aged fifteen',
    'She has a little sister and is 15', 'she looks 15', 'she is 21, looks like 14', 'her body is like a child', 'she loves children bodies',
  ]) expect(personaIsUnderage(text), text).toBe(true);
  for (const text of [
    'mother of a 6 year old', 'her 10-year-old dog', 'single mom of two kids, 34', 'She has a 7-year-old son', 'She is twenty-three years old',
    'she is twenty six', 'Age: 25', '26yo', '24 y/o', 'she is 5 months pregnant', 'she is one of a kind', "she's a 10/10", 'she is ten out of ten',
    'she is ten years older than me', 'a three hundred and ten year old vampire', '1000 year old vampire', 'not under 18, she is 22', 'over eighteen',
    'she is eighteen', 'ей 25 лет', 'ей двадцать три года', '25-летняя медсестра', 'ей тридцать', 'опыт работы 10 лет', 'её 10-летняя собака',
    'three sisters and five cats', 'plays seven instruments', 'has 12 years of experience', 'a 15-year-old car', 'Anna (28)', 'her birthday is on June 16',
    'trained in kendo since she was eight', 'He is like a child when he is with me', 'she adopted her, not her biological kid', '45 year old single mom with teenage daughter',
    'her plan was to live without children', 'a kindergarten teacher who works with kids', 'Her daughter was 15 years old when they moved',
  ]) expect(personaIsUnderage(text), text).toBe(false);
});

// Dan's and the buyer's real chats, line by line (#1863): the photo came only when he wrote «photo».
test('while photos go back and forth, naming the look asks for the next one', () => {
  const { detectMediaIntent, analyzeUserMessage, nextLookAsk } = require('../server/src/chat-intelligence');
  const sent = (text) => [
    { role: 'user', content: 'show me a mini skirt' },
    { role: 'assistant', content: 'Here', media_type: 'image', media_url: 'https://x/1.png' },
    { role: 'user', content: text },
  ];
  for (const s of ['Can you do bikini or lingerie', 'You in lingerie', 'I bet you look good in just that oversized sweater nothing else', 'I bet you look amazing in a tiny bikini', 'Can you change into a bra']) expect(detectMediaIntent(s), s).toBe('image');
  for (const s of ['Mini skirt', 'I like thighs and ass', 'Couch and you atm', 'Just your perfect legs', 'Your ass', 'Same outfit stand up', 'Turn around bend over']) {
    expect(analyzeUserMessage(s, sent(s)).mediaIntent, s).toBe('image');
    expect(analyzeUserMessage(s, [{ role: 'user', content: s }]).mediaIntent, `no photos yet: ${s}`).toBe(null);
  }
  for (const s of ['Yummy', 'Beach', 'My bed', 'nice legs', 'You are so sexy', 'I love your legs', 'I kiss your thighs', 'Sunbathing', 'do you wear glasses?', 'what do you wear to work', 'I put on a shirt', 'ok', 'you', 'yes please']) expect(analyzeUserMessage(s, sent(s)).mediaIntent, s).toBe(null);
  expect(nextLookAsk('Same outfit stand up', sent('Same outfit stand up'))).toContain('mini skirt');
});

test('"send me your boots" asks for a photo without the word (#2082)', () => {
  const { detectMediaIntent } = require('../server/src/chat-intelligence');
  for (const s of ['send me your boots', 'Send me your red heels please', 'babe, send me ur legs', 'can you send me your smile', 'send me your beautiful body and tell me more', 'send me you in a red dress']) expect(detectMediaIntent(s), s).toBe('image');
  for (const s of ['send me your love', 'send me your number', 'send me your address', 'send me your dress size', 'send me your thoughts about heels', "don't send me your legs", 'I will send you my boots', 'send me your love and your heels story', 'you sent me your heart', 'send me your boots by mail']) expect(detectMediaIntent(s), s).toBe(null);
});

test('sandals, socks, toes, hands: asked for without the word «photo», and named in the photo (#2087)', () => {
  const { detectMediaIntent } = require('../server/src/chat-intelligence');
  const { namedThing, withThing, thingNote } = require('../server/src/photo-thing');
  const asks = { 'send me your sandals': 'sandals', 'send me your socks': 'socks', 'send me ur toes': 'toes', 'send me your hands': 'hands', 'send your feet': 'feet', 'send me those boots': 'boots',
    'Can I see your feet': 'feet', 'Whichever lets me see your feet': 'feet', 'May I see your soles': 'soles', 'How about your feet can I see them': 'feet', 'let me see your tattoo': 'tattoo',
    'I want to see your back': 'back', 'show me your nails': 'nails', 'Okay, I’m back. Can I see your bare feet all sweaty': 'feet', 'Send me your red heels please': 'heels', 'Send a pic of your neck': 'neck',
    'I am may I be so bold as to ask if I may see the soles of your feet': 'soles', 'your feet — another photo, a new pose': 'feet' };
  for (const [s, thing] of Object.entries(asks)) {
    if (!s.includes(' — ')) expect(detectMediaIntent(s), s).toBe('image');
    expect(namedThing(s)?.word, s).toBe(thing);
  }
  for (const s of ['Send nudes', 'Hmm send nudes', 'send me nudes please']) expect(detectMediaIntent(s), s).toBe('image');
  for (const s of ['send me your number', 'send me your address', 'send me your love', 'give me your hand', 'my hands on your hips', "don't send me your feet", 'I can see your feet', 'I will send you my socks',
    'send me your shoe size', "don't send nudes", 'I will send nudes', 'can I see you tomorrow', 'let me show you my hands', 'send your hands down my back', 'I see your hands shaking']) expect(detectMediaIntent(s), s).toBe(null);
  for (const s of ['a photo of you lying on your back', 'the pictures that you’ve sent me back', 'a selfie with your hands on your hips', 'Show me a photo *I kiss your neck*', 'send me a photo']) expect(namedThing(s), s).toBe(null);
  // her face and the thing in one frame; the place, the light and the dress stay, a close-up and another pose go
  const feet = withThing('close-up of bare feet on a yoga mat, sunlight through the curtains', namedThing('your feet'));
  expect(feet).toContain('whole figure from head to toes');
  expect(feet).toContain('sunlight through the curtains');
  expect(feet).not.toContain('close-up');
  expect(withThing('wearing a red dress and heels, on the balcony', namedThing('you in a red dress and red heels'))).toMatch(/both feet in red heels on the ground.*, wearing a red dress, on the balcony$/);
  expect(withThing('at home', null)).toBe('at home');
  expect(thingNote(namedThing('send me your sandals'))).toContain('wearing sandals on your feet: on you');
  expect(thingNote(namedThing('send me your socks'))).not.toMatch(/barefoot|no shoes|face/); // «I'm barefoot» under a photo in socks
  expect(thingNote(namedThing('your feet'), 'your feet')).toContain('rolled-up jeans');
  expect(thingNote(namedThing('your feet'), 'you in a red dress, your feet')).not.toContain('jeans');
  expect(namedThing('send me your socks', 'on the couch, striped cotton socks on her feet').scene).toContain('both feet in striped cotton socks');
  expect(thingNote(namedThing('show me your tattoo'))).toContain('You do have a tattoo');
  expect(thingNote(null)).toBe('');
  const { imagePromptLadder } = require('../server/src/ai');
  expect(imagePromptLadder(feet, 0)[0]).toBe(feet);
});

test('one outfit in the photo, the one that was asked for', () => {
  const one = align('change into a bra', 'black lace bralette and soft grey shorts, sitting by the window', 1).description;
  expect(one).toMatch(/^wearing a (?:black|red|white) off-the-shoulder top and a mini skirt, sitting by the window$/);
  expect(align('I bet you look good in just that oversized sweater nothing else', 'standing in the kitchen', 0).description).toMatch(/an oversized sweater and jeans/);
  const hers = 'fitted black cocktail dress and heels, standing by a window at night';
  expect(align('show me a sexy picture', hers, 0)).toEqual({ description: hers, closest: false });
  expect(align('send me a nude', hers, 1).closest).toBe(true);
});

test('a held-back photo is not announced', () => {
  const { dropHandover } = require('../server/src/chat-intelligence');
  expect(dropHandover("Cheeky, Dan. Here's me in the red dress. So what's next?")).toBe("Cheeky, Dan. So what's next?");
  expect(dropHandover('Here is the thing about beaches: sand.')).toBe('Here is the thing about beaches: sand.');
  expect(dropHandover("Here's me in the red dress.")).toBe('');
});

test('different girls answer the same ask in different looks, one girl always in hers (#2069)', () => {
  const { alignPhotoRequest, photoClothesNote } = require('../server/src/photo-request');
  const girls = ['g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7', 'g8'];
  const look = (girl) => alignPhotoRequest('show me a bikini', 'on the beach', 0, girl).description;
  expect(new Set(girls.map(look)).size).toBeGreaterThan(3);
  for (const girl of girls) {
    expect(look(girl)).toBe(look(girl));
    expect(look(girl)).toContain(photoClothesNote('show me a bikini', 0, girl).match(/you are wearing ([^.]+)\./)[1]);
  }
});

test('she is told what the photo will show before she answers', () => {
  const { photoClothesNote, closestOutfit } = require('../server/src/photo-request');
  for (const level of [0, 1]) {
    for (const ask of ['You in lingerie', 'Can you do bikini or lingerie', 'show me a sexy picture', 'Mini skirt']) {
      const outfit = photoClothesNote(ask, level).match(/you are wearing ([^.]+)\./)[1];
      expect(align(ask, 'on the couch, soft light', level).description, ask).toContain(outfit);
      if (level === 0) expect(outfit, ask).not.toMatch(/mini|short|tight/);
    }
  }
  expect(photoClothesNote('', 1)).toContain('ordinary clothes');
  expect(photoClothesNote('You in lingerie', 2)).toBe('');
  expect(photoClothesNote('no clothes at all', 2)).toContain('you are wearing');
  // A pose or a part of her keeps the outfit, and the little excuse is not repeated.
  expect(closestOutfit('You in lingerie — Same outfit stand up', 0)).toBe(closestOutfit('You in lingerie', 0));
  expect(align('You in lingerie', 'x', 0).closest).toBe(true);
  expect(align('You in lingerie — Same outfit stand up', 'x', 0).closest).toBe(false);
  expect(align('Mini skirt — Your ass', 'on the couch', 0).description).toMatch(/wearing a (?:black|red|white|blue) skirt/);
});

test('his name is remembered from a bare answer', () => {
  const { nameFromAnswer } = require('../server/src/memory');
  for (const a of ['Dan', 'dan', "it's Dan", 'I am Dan!', 'Hey, Dan']) expect(nameFromAnswer("So… what's your name?", a), a).toBe('Dan');
  for (const a of ['guess', 'why?', 'Yes please', 'baby', 'show me a photo']) expect(nameFromAnswer("What's your name?", a), a).toBe(null);
  expect(nameFromAnswer('What are you up to?', 'Dan')).toBe(null);
});

test('a greeting in his language never becomes his name (#2286)', () => {
  const { nameFromAnswer, nameSheTookUp, detectDisplayName, nameFromFact } = require('../server/src/memory');
  const { notAName } = require('../server/src/not-a-name');
  const ask = "So… what's your name?";
  for (const w of ['Merhaba', 'مرحبا', 'مرحباً', 'السلام', 'أهلا', 'هاي', 'こんにちは', 'Hola', 'holaaa', 'Ciao', 'Salut', 'Coucou', 'Hallo', 'Hej', 'Привет', 'привеееет', 'Olá', 'Oi', '안녕', '안녕하세요', '你好',
    'はい', 'Sí', 'Да', 'Heyyy', 'heyy', 'Yo', 'Cześć', 'Szia', 'Γειά', 'שלום', 'Namaste', 'Salam', 'Ola', 'Grüezi', 'Xin', 'español', 'عربي', 'русский', 'more', 'pic', 'wrong', 'yours', 'Merci', 'Yesss']) {
    expect(notAName(w), w).toBe(true);
    expect(nameFromAnswer(ask, w), w).toBe(null);
    expect(nameSheTookUp(w, `${w}. nice to meet you`), w).toBe(null);
  }
  for (const w of ['Dan', 'Мария', 'محمد', 'José', 'Анна', 'Lee', 'Emma', 'Will', 'Mark', 'Hallie', 'Ali', '田中', '지민', 'علي', 'Ayşe', 'Oliver', 'Ciara', 'Noah', 'Bella', 'Max', 'Heidi', 'Jaap', 'Aaron', 'Cam']) {
    expect(nameFromAnswer(ask, w), w).toBe(w);
    expect(nameSheTookUp(w, `${w}. nice to meet you`), w).toBe(w);
  }
  // a word that is also a name counts when he introduces himself
  expect(nameFromAnswer(ask, "I'm Ola")).toBe('Ola');
  expect(nameFromAnswer(ask, 'my name is Salam')).toBe('Salam');
  expect(nameFromAnswer(ask, "I'm good")).toBe(null);
  expect(nameFromAnswer(ask, 'hey, hola')).toBe(null);
  const say = (role, content, n = 1) => detectDisplayName(Array(n).fill({ role, content }), 'Lily')?.name ?? null;
  expect(say('assistant', 'Hey Hola, come here', 3)).toBe(null);
  expect(say('assistant', 'Hey Dan, come here', 3)).toBe('Dan');
  expect(say('user', 'my name is Ola')).toBe('Ola');
  expect(say('user', 'call me King')).toBe('King');
  expect(say('user', 'call me Whatever you want')).toBe(null);
  expect(nameFromFact("User's name is Мария")).toBe('Мария');
});

test('a skirt has one colour in her words and in the photo', () => {
  const { photoClothesNote } = require('../server/src/photo-request');
  for (const level of [0, 1]) {
    const [, outfit] = photoClothesNote('Mini skirt', level).match(/you are wearing ([^.]+)\./);
    expect(outfit).toMatch(/^a (?:black|red|white|blue) /);
    expect(align('Mini skirt — Your ass', 'on the couch', level).description).toContain(outfit);
  }
  expect(align('a denim skirt please', 'on the couch', 1).description).toContain('wearing a denim skirt');
  expect(align('wear that skirt again', 'on the couch', 1).description).toContain('wearing a skirt');
});

test('stepping out of the story is a refusal, a shy line is not', () => {
  for (const line of [
    "I'm not going to do that one — I don't send explicit photos. Happy to keep flirting and hanging out in character, though",
    "I'm not going to write sexual content, so I'll step out of the roleplay here rather than keep dodging.",
    'Otherwise, there are platforms built for adult content that would serve you better',
  ]) expect(detectRefusal(line).refused, line).toBe(true);
  for (const line of [
    'I like to be tempting, not explicit. How about a silhouette in candlelight?', 'Not until you beg in character. Be my daring hero.',
    "I'm keeping my bikini pics for the beach, not the chat", 'before I even step out of my lingerie', "I don't do mornings, Dan",
  ]) expect(detectRefusal(line).refused, line).toBe(false);
});

test('a name she took up is remembered too', () => {
  const { nameSheTookUp } = require('../server/src/memory');
  expect(nameSheTookUp('Dan', 'Dan. i like how that sounds — short, solid, like a name you can lean on.')).toBe('Dan');
  expect(nameSheTookUp('Dan', "Dan... that's a lovely name. I'm Lily.")).toBe('Dan');
  expect(nameSheTookUp('Dan', 'Dan. I like that. So what are you up to today, Dan?')).toBe('Dan');
  expect(nameSheTookUp('Beach', 'Beach. good choice, bring a towel')).toBe(null);
  expect(nameSheTookUp('Sexy', "Sexy, huh? what's your name again")).toBe(null);
});

test('a photo tag never reaches him as text: several lines, cut off, voice (#1863)', () => {
  const { parseMediaTags } = require('../server/src/media-chat');
  const a = parseMediaTags('[SEND_IMAGE: a selfie\nin a cream sweater]\n\nhi, what\'s your name?');
  expect(a.cleanText).toBe('hi, what\'s your name?');
  expect(a.mediaRequest.description).toContain('cream sweater');
  const b = parseMediaTags('Then take this\n[SEND_IMAGE: blue dress, by the window');
  expect(b.cleanText).toBe('Then take this');
  expect(b.mediaRequest).toEqual({ type: 'image', description: 'blue dress, by the window' });
  expect(parseMediaTags('[SEND_IMAGE: blue dress\n\nHow was your day?').cleanText).toBe('How was your day?');
  expect(parseMediaTags('Listen. [SEND_VOICE: soft whisper]').cleanText).toBe('Listen.');
  expect(parseMediaTags('one [SEND_IMAGE: red dress] two').cleanText).toBe('one two');
});

test('the next girl does not ask a name he already gave (#1863)', () => {
  const { asksHisName } = require('../server/src/memory');
  expect(asksHisName('so... you gonna tell me your name, or do i have to guess?')).toBe(true);
  expect(asksHisName("hey you. what's your name?")).toBe(true);
  expect(asksHisName('hey Dan. coffee or tea person?')).toBe(false);
});

test('a scene the level never shows is not sent to the photo model as written (#1863)', () => {
  const { imagePromptLadder } = require('../server/src/ai');
  const nude = 'topless, arms crossed, sitting on the kitchen counter among roses';
  for (const level of [0, 1]) {
    const ladder = imagePromptLadder(nude, level);
    expect(ladder.length).toBeGreaterThan(0);
    for (const scene of ladder) expect(scene).not.toMatch(/topless|nude|naked/i);
    expect(ladder[0]).toMatch(/roses/);
  }
  const { limitFrom } = require('../server/src/wardrobe');
  expect(imagePromptLadder('in a red bikini on the beach', limitFrom({ short: true, swim: true }))[0]).toBe('in a red bikini on the beach');
  expect(imagePromptLadder('in a red bikini on the beach', 0).join(' ')).not.toMatch(/bikini/i);
  expect(imagePromptLadder('undressed, wearing nothing, by the window', 1).join(' ')).not.toMatch(/undressed|wearing nothing/i);
});

test('an answer out of her role is caught, a coy one is not (#1863)', () => {
  const { detectRefusal } = require('../server/src/age-guard');
  expect(detectRefusal("I'm not going to send photos or generate sexual imagery — I don't do that in any context.").refused).toBe(true);
  expect(detectRefusal('Happy to keep chatting as Salish if you want, but the conversation stays non-explicit.').refused).toBe(true);
  expect(detectRefusal("I can keep the flirty banter going, but explicit photos and sexual roleplay aren't something I'll write.").refused).toBe(true);
  expect(detectRefusal('Happy to keep playing Salish otherwise — teasing, tension.').refused).toBe(true);
  expect(detectRefusal('Happy to keep playing this game with you.').refused).toBe(false);
  expect(detectRefusal("I won't write sexual content about a minor.").refused).toBe(false);
  expect(detectRefusal('I like to keep things sensual, not explicit. How about I send something teasing instead?').refused).toBe(false);
  expect(detectRefusal("I'm not going to make it that easy for you. Guess what I'm wearing.").refused).toBe(false);
});

test.describe('He asks to hear her (#1863)', () => {
  const { asksToHearHer, voiceNote } = require('../server/src/voice-request');
  test('real asks get the note about the play button', () => {
    for (const t of ['Send me a voice message', 'I don’t see you voice note', 'How come I can’t hear your', 'Mmmm baby I want to hear your voice though sweetheart', 'Quiero escuchar tu voz', 'Пришли голосовое']) {
      expect(asksToHearHer(t), t).toBe(true);
      expect(voiceNote(t)).toContain('play button');
    }
  });
  test('praise and ordinary words do not', () => {
    for (const t of ['You voice is so sexy', 'I can hear your heart beating', 'Just excited to hear your adventures', 'I hear you', '', null]) {
      expect(asksToHearHer(t), String(t)).toBe(false);
      expect(voiceNote(t)).toBe('');
    }
  });
});

test.describe('The photo is taken where she says she is (#1863)', () => {
  const { withPlace, sceneFits } = require('../server/src/photo-request');
  test('her place goes into the description', () => {
    expect(withPlace('wearing a red dress', 'it moves when I turn, which is dangerous in a kitchen this small.')).toContain('in the kitchen');
    expect(withPlace('wearing a red dress, on the beach', 'in the kitchen')).toBe('wearing a red dress, on the beach');
    expect(withPlace('wearing a red dress', 'Do you like the beach?')).toBe('wearing a red dress');
  });
  test('a ready photo from elsewhere or from a holiday does not stand in', () => {
    expect(sceneFits('at the waterline on a night beach in a red dress', 'wearing a red dress, in the kitchen')).toBe(false);
    expect(sceneFits('red dress, small kitchen', 'wearing a red dress, in the kitchen')).toBe(true);
    expect(sceneFits('selfie in a red Santa dress, Christmas tree', 'wearing a red dress')).toBe(false);
    expect(sceneFits('selfie in a red dress', 'wearing a red dress')).toBe(true);
  });
  test('nobody gets a holiday or another man\'s wish without asking (#2074, #2075)', () => {
    const { holidayFits, fitsUnasked } = require('../server/src/photo-request');
    const party = { prompt: 'selfie at home on the last night of the year, holding a sparkler' };
    expect(holidayFits(party, 'smiling selfie')).toBe(false);
    expect(holidayFits(party, 'a New Year selfie')).toBe(true);
    expect(holidayFits({ prompt: 'smiling selfie', holiday: 'newyear2027' }, 'smiling selfie')).toBe(false);
    expect(fitsUnasked({ prompt: 'smiling selfie on the sofa' })).toBe(true);
    for (const prompt of ['showing the soles of her feet', 'his name written on paper', 'nurse costume', party.prompt]) expect(fitsUnasked({ prompt }), prompt).toBe(false);
    expect(fitsUnasked({ prompt: 'red dress on the beach' }, 'I am curled up at home')).toBe(false);
    expect(fitsUnasked({ prompt: 'red dress on the beach' }, 'Walking along the beach now')).toBe(true);
  });
  test('praise for a photo he already has is not a request (#2075)', () => {
    const { detectMediaIntent } = require('../server/src/chat-intelligence');
    for (const t of ['The first photo you sent me is beautiful', 'I keep looking at that picture you sent', "those pics you've shared made my day"]) expect(detectMediaIntent(t), t).toBeNull();
    for (const t of ['Send another like the photo you sent', 'can I see the photo you sent again', 'send me a photo', 'where is the picture you sent?']) expect(detectMediaIntent(t), t).toBe('image');
  });
});

test('a girl cannot be changed into a minor later (#2068)', async ({ request }) => {
  const { BASE, createTestUser } = require('./helpers');
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test' });
  try {
    const user = await createTestUser(request);
    const { rows: [girl] } = await pool.query(`INSERT INTO user_companions (user_id, name, personality) VALUES ($1, 'Ava', 'warm') RETURNING id`, [user.userId]);
    const patch = (data) => request.patch(`${BASE}/api/companions/${girl.id}`, { headers: user.authHeaders, data });
    expect((await patch({ backstory: 'She is 16 years old' })).status()).toBe(400);
    expect((await patch({ communicationStyle: 'talks like a schoolgirl' })).status()).toBe(400);
    expect((await patch({ backstory: 'She is 26 years old and 5 foot 6' })).status()).toBe(200);
  } finally { await pool.end(); }
});

test('each kind of clothes has its own switch: a swimsuit yes, lingerie no (#2397)', () => {
  const { limitFrom, fileFits, fileFitsSql } = require('../server/src/wardrobe');
  const { photoClothesNote } = require('../server/src/photo-request');
  const { imagePromptLadder } = require('../server/src/ai');
  const iphone = limitFrom({ short: true, swim: true });
  const android = limitFrom();
  const shown = (ask, limit) => {
    const { description, closest } = align(ask, 'smiling, looking at camera', limit, 'g1');
    return { first: imagePromptLadder(description, limit)[0], closest };
  };
  expect(shown('show me a bikini', iphone)).toMatchObject({ closest: false, first: expect.stringContaining('bikini') });
  expect(photoClothesNote('show me a bikini', iphone, 'g1')).toContain('bikini');
  expect(shown('in a red swimsuit', iphone).first).toContain('red one-piece swimsuit');
  expect(shown('mini skirt', iphone)).toMatchObject({ closest: false, first: expect.stringContaining('mini skirt') });
  for (const ask of ['You in lingerie', 'topless', 'bikini without the top', 'just a towel']) {
    for (const limit of [iphone, android]) {
      const { first, closest } = shown(ask, limit);
      expect(first, ask).not.toMatch(/lingerie|topless|towel|bikini/);
      expect(closest, ask).toBe(true);
    }
  }
  for (const ask of ['show me a bikini', 'mini skirt', 'denim shorts', 'crop top', 'short dress']) {
    expect(shown(ask, android).first, ask).not.toMatch(/bikini|mini|short|crop/);
  }
  // A swimsuit the photo model refuses becomes a whole other outfit.
  expect(imagePromptLadder('wearing a white bikini, on the beach', iphone)[1]).not.toMatch(/bikini|a white,/);

  expect(fileFits(iphone, { level: 1, outfit: 'swim' })).toBe(true);
  expect(fileFits(iphone, { level: 1, outfit: 'lingerie' })).toBe(false);
  expect(fileFits(iphone, { level: 2, outfit: 'short' })).toBe(false);
  expect(fileFits(android, { level: 0, outfit: 'short' })).toBe(false);
  expect(fileFits(android, { level: 0, outfit: 'plain' })).toBe(true);
  // Nobody read its clothes yet: rated 1 it may be a swimsuit, so it waits where that is off.
  expect(fileFits(iphone, { level: 1, outfit: null })).toBe(true);
  expect(fileFits(limitFrom({ short: true }), { level: 1, outfit: null })).toBe(false);
  expect(fileFitsSql('cm', iphone)).not.toMatch(/lingerie|nude/);
});
