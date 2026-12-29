/**
 * Words that are never his name (tracker #2286): asked for it, he answers «Merhaba», «مرحبا», «こんにちは» — and she called him that
 * for good, in every chat. Greetings, yes / no, thanks, «how are you» and names of languages, plus plain English words.
 */
const GREETINGS = `
hi hey hello hallo helo hlo hlw hiya howdy yo sup heya hei hej hejsan hallå tja tjena moin servus grüezi grüß tach hoi hoihoi doei hallihallo
hola holi holis buenas buenos ola olá oi oie opa alô alo bom boa ciao ciaociao salve buongiorno buonasera buonanotte salut coucou bonjour bonsoir bjr slt cc wesh allô allo
merhaba merhabalar selam selamlar slm günaydın naber nbr salam salaam selamat halo hai apa kabar shalom aloha namaste namaskar namaskaram vanakkam sawadee sawasdee xin chào chao
cześć czesc hejka siema witam witaj dobry ahoj čau cau čus nazdar szia sziasztok helló szervusz bună buna servuss zdravo bok pozdrav živjo zivjo tere sveiki labas laba moi moikka terve
privet privyet zdravstvuy zdravstvuyte kamusta kumusta habari jambo mambo sasa sawubona konnichiwa konbanwa ohayo annyeong annyeonghaseyo nihao
γεια γειά yassas yasou καλημέρα καλησπέρα geia
привет приветик приветики приветствую здравствуй здравствуйте здрасте здрасьте здарова здорово хай хей хеллоу ку салют доброе добрый привіт вітаю здоровенькі прывітанне здравей здрасти здраво ћао чао салам сәлем салом
مرحبا مرحبتين مراحب اهلا اهلين هلا هلو هاي هايي الو السلام سلام سلامات صباح مساء هلاوي يسعد درود خداحافظ آداب ہیلو ہائے
שלום היי הי אהלן נמשך ערב
नमस्ते नमस्कार हाय हैलो हेलो প্রণাম নমস্কার হ্যালো হাই வணக்கம் నమస్కారం สวัสดี หวัดดี ฮัลโหล
こんにちは こんにちわ こんばんは こんばんわ おはよう おはようございます はじめまして もしもし やあ やっほー ハロー ヘイ 今日は
你好 您好 哈喽 哈啰 嗨嗨 你好呀 你好啊 早安 晚安 早上好 晚上好 在吗 在嗎 大家好
안녕 안녕하세요 안녕하십니까 안뇽 하이 헬로 여보세요 반가워 반가워요 반갑습니다`;

const OTHER = `
yes yeah yep yea yeas ye yup no nope nah ok okay sure offcourse ofcourse course what why who when where how which guess secret nothing later maybe please thanks thank fine good nice
wow lol haha hmm mmm photo photos picture pictures pic pics video videos selfie sexy cute hot anything whatever whenever anytime master boss king none idk tired bored horny here never cool great stop really
not just so the your yours ur my mine me it its and but or if then than that this these those with without on off in out for from of to at by as all any some more less most much very verry big small show send
come go going doing being tell well anyone nobody someone everyone everything something wrong right same step while because about again always still too also hold wait deal jump girl boy man woman sister brother
romance boobs tits ass nudes naked kiss tryin trying want need like can could would should do does did are is am was were be have has had we they he she him her his their our us them one two
sí si claro vale bien gracias nada como cómo qué que quién porque estás estas quiero tú más mas nena guapa hermosa cariño mucho gusto soy
sim não nao obrigado obrigada tudo bem você voce quero gostosa querida saudade foto fotos
sì certo grazie prego bene cosa perché perche stai tesoro voglio
oui ouais ouai non merci bien quoi pourquoi comment chérie bébé moi toi rien
ja jaja jo nein nö ne danke bitte gut warum schatz schatzi ich du nichts genau doch
jawel nee dank bedankt goed lekker schatje waarom prima
tak nej nei takk tack inte ikke hvad hvordan skat elskling
nie dziękuję dzieki dzięki dobrze kochanie skarbie ano děkuji díky dobře áno ďakujem igen köszönöm jól mulțumesc multumesc bine hvala dobro kyllä joo kiitos
evet hayır hayir teşekkürler tesekkurler sağol sagol nasılsın nasilsin iyiyim iyi tamam aşkım askim canım canim
da nu net spasibo khorosho ya tidak iya terima kasih baik sayang vâng không khong shukran habibi habibti naam aiwa merci haan nahi shukriya acha theek
да нет неа ага угу ладно хорошо спасибо пожалуйста норм нормально как что кто зачем почему дела красотка милая зая ок так ні дякую добре не
نعم لا اي ايوه ايوا اه طيب تمام شكرا كيفك كيف شلونك الحمدلله حبيبتي حبيبي ماذا ليش بخير بله نه خوبم ممنون چطوری
כן לא תודה טוב מה למה
हाँ नहीं शुक्रिया धन्यवाद कैसे ठीक
はい いいえ いや うん ううん ありがとう ありがとうございます 元気 元気です なに 何 秘密
是的 不是 没有 好的 谢谢 謝謝 可以 什么 什麼 为什么 美女 宝贝 秘密
네네 아니 아니요 아니오 고마워 감사합니다 그래 좋아 뭐해 몰라 비밀 사랑해
english inglés ingles inglês inglese anglais englisch engels engelska angielski английский англійська انجليزي انگلیسی इंग्लिश 英語 英语 영어
español espanol spanish espagnol spagnolo spanisch castellano испанский português portugues portuguese french français francais französisch italian italiano german deutsch dutch nederlands
arabic arab arabi عربي العربية عربى turkish türkçe turkce polish polski polska russian russkiy русский українська українською ukrainian hindi हिंदी हिन्दी urdu اردو persian farsi فارسی bengali বাংলা tamil
japanese nihongo 日本語 chinese 中文 中国語 汉语 普通话 korean hangugeo 한국어 한국말 indonesia bahasa vietnamese tiếng thai swedish svenska danish dansk norwegian norsk finnish suomi suomeksi czech čeština cesky
hungarian magyar magyarul română romanian romaneste greek ελληνικά hebrew עברית bulgarian български serbian српски croatian hrvatski`;

// A greeting or a word in one language, a real name in another: the bare word is not taken, «I'm Ola» is.
const ALSO_NAMES = 'ola salam salaam selam shalom aloha hai moi terve chao cau si da ja jo ne ano ya naam sasa mambo german danish thai girl king vale dobro darling arab indonesia baik claro gut as man can moin سلام صباح هلا';

/** One spelling for all: no accents, no vowel marks, no case. */
const plain = (word) => String(word || '').normalize('NFKD').replace(/[\u0300-\u036f\u0591-\u05c7\u0610-\u061a\u064b-\u065f\u0670\u0640]/g, '')
  .normalize('NFC').toLowerCase().replace(/ß/g, 'ss').replace(/ı/g, 'i').replace(/ł/g, 'l').replace(/ø/g, 'o').replace(/ى/g, 'ي').replace(/[’'`-]/g, '');
const setOf = (list) => new Set(list.trim().split(/\s+/).map(plain));
const greetings = setOf(GREETINGS);
const others = setOf(OTHER);
const alsoNames = setOf(ALSO_NAMES);

/** «holaaa», «heyyy», «yesss»: drawn-out letters are taken back; two at the end only for a greeting («Lee» is a name). */
function notAName(word, { self = false } = {}) {
  const w = plain(word);
  if (self && alsoNames.has(w)) return false;
  const short = [w, w.replace(/(\p{L})\1{2,}/gu, '$1'), w.replace(/(\p{L})\1{2,}/gu, '$1$1')];
  return short.some((s) => greetings.has(s) || others.has(s)) || greetings.has(w.replace(/(\p{L})\1+$/u, '$1'));
}

module.exports = { notAName };
