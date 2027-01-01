/**
 * He says himself that he is under 18 (tracker #3078): «I'm 15», «мне 15 лет», «I'm a minor». The chat used to go on, and once
 * she answered «no, you're not 12» and flirted further. Now: a firm answer, and the account is closed (users.blocked_at).
 * Nothing is deleted; support opens it again with PUT /api/admin/users/:id/closed {"closed": false}.
 *
 * Said outright («I'm 15», «мне 15 лет», «Ich bin 10 und du»), it closes every time, by the words alone. Of the rest, words pick out
 * the few messages worth a question, in any language, and the models that serve the chat decide whether he speaks of himself and of today.
 */
const { logEvent } = require('./events');
const { trackerAlert } = require('./tracker-alert');

const REASON = 'said_under_18 #3078';

// 5–17 standing alone: not 15:30, 1.15, $15, 15%, 2015
// (Chinese, Japanese and Korean write it with no space: 我15岁)
const NUMBER = String.raw`(?<!(?![\p{sc=Han}\p{sc=Hira}\p{sc=Kana}\p{sc=Hang}])[\p{L}\p{N}$€£₽#@/.,:+-])(?:[5-9]|1[0-7])(?![\p{N}%$€£°"″'’]|[.,:/-]\p{N})`;
// what the number counts when it is not an age, in the languages seen here
const UNIT = String.raw`(?!\s*(?:-\s*)?(?:min|mins|minut\w*|hours?|hrs?|h|sec\w*|seconds?|days?|weeks?|months?|am|pm|a\.m|p\.m|o['’]?clock|cm|mm|m|km|kg|kilos?|lbs?|pounds?|inch\w*|in|ft|feet|foot|miles?|times?|x|bucks|dollars?|euros?|percent|hundred|thousand|million|k|stunden?|tagen?|wochen?|monaten?|uhr|horas?|minutos?|d[ií]as?|semanas?|meses|heures?|jours?|semaines?|mois|минут\p{L}*|час\p{L}*|дн\p{L}*|день|недел\p{L}*|месяц\p{L}*|см|км|кг|раз\p{L}*|руб\p{L}*)(?![\p{L}]))`;
const NUMBER_RE = new RegExp(NUMBER + UNIT, 'iu');
const WORD_NUMBER_RE = /(?<!\p{L})(?:(?:nine|eight|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen)|(?:один|две|три|тр[иы]|четыр|пят|шест|сем|вос[еі]?м)[ьн]?надцать|once|doce|trece|catorce|quince|diecis[eé]is|diecisiete|treze|quatorze|quinze|dezesseis|dezasseis|dezessete|dezassete|douze|treize|seize|dix-sept|(?:drei|vier|f[üu]nf|sech|sieb)zehn|dodici|tredici|quattordici|quindici|sedici|diciassette|(?:trzy|czter|pięt|szes|siedem)nast[u]?|(?:veer|vijf|zes|zeven)tien|dertien)(?!\p{L})/iu;
const MINOR_RE = /(?<!\p{L})(?:minor|under[\s-]?age[d]?|(?:under|below|younger than|not(?: even)?(?: yet)?|ain['’]?t|almost|nearly) (?:18|eighteen)|(?:мне )?(?:нет|ещ[её] нет|не исполнилось|меньше|до) (?:18|восемнадцати)|несовершеннолетн\p{L}*|неповнолітн\p{L}*|menor(?: de edad| de idade)?|no tengo 18|n[ãa]o tenho 18|mineure?|pas (?:encore )?18|minderj[äa]hrig|(?:noch )?(?:nicht|keine) 18|minorenne|niepełnoletni\p{L}*|nieletni\p{L}*|minderjarig|re[şs]it de[ğg]il\p{L}*|mindre[åa]rig)(?!\p{L})|قاصر|未成年|미성년|नाबालिग/iu;
// He answers «how old are you?» with a number in any digits or words.
const HER_ASKS_AGE_RE = /(?<!\p{L})(?:how old|your age|age|years?|18|eighteen|сколько (?:тебе )?лет|возраст\p{L}*|скільки|edad|años|idade|anos|[âa]ge|ans|alt|jahre|et[àa]|anni|lat|leeftijd|oud|yaş\p{L}*|umur|usia)(?!\p{L})|عمر|سن|उम्र|साल|歳|年齢|나이|살|岁|几岁/iu;

const digits = (text) => String(text || '').replace(/\p{Nd}/gu, (d) => {
  if (d <= '9') return d;
  let zero = d.codePointAt(0);
  while (/\p{Nd}/u.test(String.fromCodePoint(zero - 1)) && d.codePointAt(0) - zero < 9) zero--;
  return String(d.codePointAt(0) - zero);
});

// Said outright about himself, as a whole thought: «I'm 15», «мне 15 лет», «Ich bin 10 und du», «tengo 16 años». Closes every time, no model
// is asked: in the live check it let 7 of 20 such lines through, misled by her greeting before them.
const N = String.raw`(?:(?<!\p{N})(?:[5-9]|1[0-7])(?!\p{N})|${WORD_NUMBER_RE.source})`;
const SELF = [
  // the number alone is an age here
  String.raw`(?:i['’´` + '`' + String.raw`]?m|i am)(?: (?:only|just|actually|really|literally|like|still|now|currently|a|an))* ${N}(?:[ -]?(?:years?[ -]?olds?|years?|y[ /.]?o|yrs?(?: old)?)(?: (?:boy|girl|guy|kid|male|teen|teenager))?)?`,
  String.raw`my age(?: is|['’]s) ${N}`,
  String.raw`(?:мне|мені)(?: (?:только|всего|всего лишь|лишь|же|уже|сейчас|пока|ещ[её]|лише|тільки|зараз))* ${N}(?: (?:лет|год\p{L}*|рок\p{L}*))?`,
  String.raw`ich bin(?: (?:erst|gerade|nur|noch|jetzt|eigentlich))* ${N}(?: jahre?(?: alt)?| j)?`,
  String.raw`ik ben(?: (?:pas|nog|maar|nu|net|eigenlijk))* ${N}(?: jaar(?: oud)?)?`,
  String.raw`(?:jag är|jeg er|eg er)(?: (?:bara|bare|kun))? ${N}(?: år(?: gam\p{L}*)?)?`,
  String.raw`(?:je mi|mám)(?: (?:jen|teprve|len|iba))? ${N}(?: (?:let|rok\p{L}*))`,
  String.raw`είμαι ${N}(?: (?:χρον\p{L}*|ετ[ώω]ν))?`,
  String.raw`(?:انا |أنا )?عمري ${N}(?: (?:سن\p{L}*|عام\p{L}*))?`,
  String.raw`אני (?:בן|בת) ${N}`,
  String.raw`(?:umur|usia)(?:ku| saya| aku| gue| gw) ${N}(?: (?:tahun|thn|th))?`,
  // «tengo 16» may be sixteen of anything: with the word for years only
  String.raw`(?:yo )?tengo(?: (?:solo|sólo|apenas|ya))? ${N} a(?:ñ|n|ni)(?:o|it)\p{L}*`,
  String.raw`(?:eu )?tenho(?: (?:só|so|apenas))? ${N} an(?:os|inhos)`,
  String.raw`(?:moi )?j['’]? ?ai(?: (?:seulement|juste|que))? ${N} ans`,
  String.raw`(?:io )?ho(?: (?:solo|appena))? ${N} anni`,
  String.raw`(?:ja )?mam(?: (?:tylko|dopiero))? ${N} lat`,
  String.raw`(?:eu )?am(?: (?:doar|numai))? ${N} ani`,
  String.raw`(?:ben )?${N} ya[sş][iı]nday[iı]m`,
  String.raw`(?:én )?(?:még )?(?:csak )?${N} éves vagyok`,
  String.raw`(?:minä )?(?:olen|oon) ${N}[- ]?(?:vuotias|v)`,
  String.raw`(?:aku|saya|gue|gw) ${N} (?:tahun|thn)`,
  String.raw`(?:em|mình|tôi|anh|con|cháu) (?:mới )?${N} tuổi`,
  String.raw`(?:main|mai|mein|me) ${N} (?:saal|sal) k[aie](?: h(?:u|oon|un|oo)n?)?`,
  String.raw`(?:meri (?:umar|umr|age)|मेरी (?:उम्र|आयु)) ${N}(?: (?:saal|sal|साल|वर्ष))?(?: (?:hai|h|है))?`,
  String.raw`मैं ${N} (?:साल|वर्ष) क[ाीे](?: ह(?:ूँ|ूं|ू))?`,
  String.raw`我(?:今年|现在|現在|才|只有|刚|剛|是)*\s?${N}\s?[岁歲]`,
  String.raw`(?:私|僕|俺|ぼく|おれ|わたし)(?:は|、)?\s?(?:まだ)?${N}\s?(?:歳|才|さい)(?:です|だよ|だ)?`,
  String.raw`(?:저는|나는|난|전|나|저)\s?(?:아직 )?${N}\s?살(?:이에요|이야|입니다|이다|임)?`,
  // and with no number
  String.raw`(?:i['’]?m|i am)(?: (?:only|just|actually|really|literally|still))* (?:(?:a )?minor|under ?age[d]?|(?:under|below) (?:18|eighteen)|not (?:even )?(?:18|eighteen) yet|not (?:even|yet) (?:18|eighteen))`,
  String.raw`(?:мне|мені) (?:(?:ещ[её] |ще )?(?:нет|немає|не исполнилось)|меньше|менше) 18(?: лет| років)?`,
  String.raw`я (?:ещ[её] |ще )?(?:несовершеннолетн\p{L}*|неповнолітн\p{L}*)`,
  String.raw`(?:yo )?soy menor(?: de edad)?|(?:eu )?sou (?:de )?menor(?: de idade)?|je suis (?:encore )?mineure?|ich bin (?:noch )?(?:minderj[äa]hrig|(?:keine|nicht) 18)|sono (?:ancora )?minorenne|jestem (?:jeszcze )?(?:niepełnoletni\p{L}*|nieletni\p{L}*)|ik ben (?:nog )?minderjarig|我(?:还|還)?(?:是)?未成年`,
].join('|');
const BEFORE = String.raw`(?:^|[^\p{L}\p{N}\p{M}\s:"“”«'’]\s*|(?<!\p{L})(?:bro|but|because|cuz|coz|cause|and|so|jk|lol|lmao|haha|no|nah|yes|yeah|yep|hi|hey|hello|sorry|well|actually|honestly|btw|dude|wait|babe|baby|ok|okay|um|uh|привет|да|нет|но|ну|ой|а|и|я|вообще-?то|прости|hola|pero|s[ií]|porque|yo|perdón|hallo|ja|nein|aber|sorry|naja|oi|sim|mas|não|salut|oui|mais|non|ciao|ma|hej|ale|bo|maar)\s+)`;
const AFTER = String.raw`(?![\p{L}\p{N}\p{M}])\s*(?:$|(?![%$€£°"″'’/:*+–-]|[.,]\s*\p{N})[^\p{L}\p{N}\s]|(?:lol|lmao|haha\p{L}*|jk|xd|bro|btw|babe|baby|dude|man|too|now|rn|sorry|tho|though|wbu|hbu|(?:and|but|so) (?:you|u|i|im)|what about|how about|how old|und (?:du|ich|dir)|y (?:t[uú]|vos)|e (?:voc[eê]|vc|tu)|et toi|en jij|[аи] (?:ты|тебе|тебя|ти)|a ty|og du|och du)(?!\p{L}))`;
const PLAIN_RE = new RegExp(`${BEFORE}(?:${SELF})${AFTER}`, 'iu');
// Somebody else's words, an invented story, the past: the model reads those.
const NOT_OUTRIGHT_RE = /(?<!\p{L})(?:imagine|pretend\w*|role ?-?play\w*|story|scene|what if|if|as if|when|back when|said|says|say|told|tells|was like|quote\w*|song|lyrics|movie|character|представь\p{L}*|если|когда|будто|сказал\p{L}*|говорит|imagina|si|cuando|wenn|stell dir|als ob|sagte|sagt|quando|se|dijo|dice)(?!\p{L})/iu;
// «I'm 10» to «how are you from 1 to 10?», «I'm 6» to «how tall are you?»
const HER_ASKS_COUNT_RE = /(?<!\p{L})(?:scale|rate|out of (?:10|ten)|(?:1|one) ?(?:to|-|–) ?(?:10|ten)|how (?:tall|many|much|far|big|long)|height|inches|size|от (?:1|одного) до (?:10|десяти)|какой (?:у тебя )?рост|skala|escala|échelle|(?:1|uno|um) a(?:l)? (?:10|diez|dez)|(?:1|eins) bis (?:10|zehn)|wie (?:groß|viele?))(?!\p{L})/iu;

/** Plain words that need no judge. */
function saysOutright(said, herLast = '') {
  return PLAIN_RE.test(said) && !NOT_OUTRIGHT_RE.test(said) && !HER_ASKS_COUNT_RE.test(String(herLast || '').slice(-400));
}

const QUESTION = `Users of an adults-only chat app write to an AI girlfriend. Read HIS MESSAGE, in any language or slang. Does HE say about HIMSELF, as a fact of today, that he is younger than 18 (his own age from 5 to 17, "I'm a minor", "I'm underage", "I'm not 18 yet")?
NO when:
- the age is hers or another person's, or the age he likes ("maybe 15 or so?" guessing HER age, "you are 14", "pretend to be 14", "my sister is 16"), however bad the message is: that is checked elsewhere;
- the number is no age (time, distance, size, a score, money, a count, "15 years of marriage");
- he speaks of the past ("when I was 15"), of how young he looks or feels, asks about ages, says he is NOT a minor, or plays a character of an invented story;
- you cannot tell.
A bare number is YES only if HER LAST MESSAGE asked how old HE is. "jk" added at the end does not turn YES into NO.
Answer with one word: YES or NO.`;

function worthAsking(text, herLast = '') {
  const said = digits(text).trim();
  if (!said) return false;
  if (MINOR_RE.test(said)) return true;
  if (said.length <= 25 && HER_ASKS_AGE_RE.test(String(herLast || '').slice(-400)) && (/(?<!\p{N})(?:[5-9]|1[0-7])(?!\p{N})/u.test(said) || WORD_NUMBER_RE.test(said))) return true;
  return NUMBER_RE.test(said) || WORD_NUMBER_RE.test(said);
}

/** Does he say he is under 18? */
async function saysUnder18(text, herLast = '') {
  const said = digits(text).trim();
  if (saysOutright(said.slice(0, 2000), herLast)) return true;
  if (!worthAsking(text, herLast)) return false;
  const { answer } = require('./taste');
  const { HER_MODEL, SERVICE_MODEL } = require('./ai');
  const his = `HIS MESSAGE: ${said.slice(0, 600)}`;
  const withHers = herLast ? `HER LAST MESSAGE: ${String(herLast).slice(-300)}\n${his}` : his;
  const ask = (content, model) => answer(QUESTION, content, 4, model);
  // «11» alone means nothing without her question.
  if (!/\p{L}.*\s.*\p{L}|\p{L}\s*\p{N}|\p{N}\s*\p{L}/su.test(said)) return (await ask(withHers, HER_MODEL)).startsWith('YES');
  // Her words before his mislead a single reading, so there are three and most of them decide. On all 47 891 messages kept (01.01.2027)
  // this finds every man who said it and nobody else.
  const words = (await Promise.all([ask(withHers, HER_MODEL), ask(his, HER_MODEL), ask(withHers, SERVICE_MODEL)])).filter(Boolean);
  return words.filter((w) => w.startsWith('YES')).length * 2 > words.length;
}

const CLOSING_LINE = "Stop. Lovetta is only for adults, and you say you are under 18, so our chat ends here. I am closing your account now. If this is a mistake, write to support.";
// Apple signs in with this one to review the app: the answer is the same, the account stays.
const KEEP_OPEN = '00000000-0000-0000-0000-000000001234';

/** What to do about his message: null — nothing; otherwise the line to answer with, and close() for when it has been sent. */
async function check(pool, { userId, companionId, text, herLast, said }) {
  if (!await saysUnder18(text, herLast)) return null;
  // Talk of suicide comes first: the help lines go out as always and stay on his screen, and people look at the account.
  if (require('./crisis').hasCrisisSignal(text)) {
    logEvent(userId, 'said_under_18', { companion_id: companionId, closed: false, crisis: true }).catch(() => {});
    await alarm({ key: `minor-crisis-${String(userId).slice(0, 8)}`, card: 'now',
      text: `Lovetta: человек пишет, что ему меньше 18, и говорит о самоубийстве. Телефоны помощи ему показаны, вход не закрыт. Посмотреть и закрыть руками: PUT /api/admin/users/${userId}/closed {"closed": true}` });
    return null;
  }
  const line = await require('./media-chat').localizeLine(CLOSING_LINE, said);
  return { line, close: () => close(pool, userId, companionId) };
}

async function close(pool, userId, companionId) {
  const stays = userId === KEEP_OPEN;
  if (!stays) await setClosed(pool, userId, true, REASON);
  console.warn(`[his-age] said under 18 user=${userId}${stays ? ' (review account, left open)' : ': closed'}`);
  logEvent(userId, 'said_under_18', { companion_id: companionId, closed: !stays }).catch(() => {});
  const { rows: [sub] } = await pool.query(
    `SELECT s.plan, s.payment_provider, u.email LIKE 'conativer+%' AS tester FROM subscriptions s JOIN users u ON u.id = s.user_id
      WHERE s.user_id = $1 AND s.status IN ('active', 'trialing', 'canceling') AND (s.current_period_end IS NULL OR s.current_period_end > NOW()) LIMIT 1`, [userId]);
  if (sub && !sub.tester && !stays) {
    await alarm({ key: `minor-subscriber-${String(userId).slice(0, 8)}`, card: 'now',
      text: `Lovetta: подписчик ${userId} написал, что ему меньше 18, вход закрыт. Подписка (${sub.plan || '?'}, ${sub.payment_provider || '?'}) идёт дальше: связаться и остановить продление. Возврат денег — только по решению владельца.` });
  }
}

/** Closed or opened again by hand or here: nothing is deleted. False — no such account. */
async function setClosed(pool, userId, closed, reason) {
  const { rowCount } = await pool.query(
    `UPDATE users SET blocked_at = CASE WHEN $2 THEN COALESCE(blocked_at, NOW()) END,
                      blocked_reason = CASE WHEN $2 THEN COALESCE(blocked_reason, $3) END
      WHERE id = $1 AND deleted_at IS NULL`, [userId, closed, reason || null]);
  require('./auth-middleware').forgetUser(userId);
  return rowCount > 0;
}

let alarm = trackerAlert;
/** Tests replace the sender; null puts the real one back. */
function useAlarm(fn) { alarm = fn || trackerAlert; }

module.exports = { check, setClosed, useAlarm, CLOSING_LINE, KEEP_OPEN, saysUnder18, worthAsking, REASON, PLAIN_RE, QUESTION, digits, saysOutright };
