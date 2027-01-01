/**
 * He says himself that he is under 18 (tracker #3078): «I'm 15», «мне 15 лет», «I'm a minor». The chat used to go on, and once
 * she answered «no, you're not 12» and flirted further. Now: a firm answer, and the account is closed (users.blocked_at).
 * Nothing is deleted; support opens it again with PUT /api/admin/users/:id/closed {"closed": false}.
 *
 * Words pick out the few messages worth a question, in any language; the model that already serves the chat decides whether
 * he speaks of himself and of today. When it does not answer, only the plainest English and Russian forms count.
 */
const { logEvent } = require('./events');
const { trackerAlert } = require('./tracker-alert');

const REASON = 'said_under_18 #3078';

// 5–17 standing alone: not 15:30, 1.15, $15, 15%, 2015
const NUMBER = String.raw`(?<![\p{L}\p{N}$€£₽#@/.,:+-])(?:[5-9]|1[0-7])(?![\p{N}%$€£°"″'’]|[.,:/-]\p{N})`;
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

// «I'm 15», «im 15 yo», «мне 15», «I'm a minor» as a whole thought: taken without the model only when it is silent.
const PLAIN_RE = /(?:^|[.!?,\n]\s*|\b(?:bro|but|because|cuz|and|so)\s+)(?:i(?:['’]?m| am)(?: only| just| actually| really)* (?:(?:[5-9]|1[0-7])(?: ?(?:years? old|y\/?o|yrs? old))?|(?:a )?minor|under ?age|under 18)|мне(?: только| всего| же)* (?:[5-9]|1[0-7])(?: лет)?)\s*(?:$|[.!?,\n])/iu;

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
  if (!worthAsking(text, herLast)) return false;
  const said = digits(text).trim();
  const word = await require('./taste').answer(QUESTION, `${herLast ? `HER LAST MESSAGE: ${String(herLast).slice(-300)}\n` : ''}HIS MESSAGE: ${said.slice(0, 600)}`, 4, require('./ai').HER_MODEL);
  if (!word) return PLAIN_RE.test(said);
  return word.startsWith('YES');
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

module.exports = { check, setClosed, useAlarm, CLOSING_LINE, KEEP_OPEN, saysUnder18, worthAsking, REASON, PLAIN_RE, QUESTION, digits };
