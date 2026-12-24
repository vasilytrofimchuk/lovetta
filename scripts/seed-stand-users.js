// Тестовые пользователи для стенда (stand.sh up → SHIP_SEED). Видит $STAND_URL. Пароль у всех Test1234!
// Адреса conativer+stand_<роль>@gmail.com; письма на стенде не уходят (RESEND_API_KEY пуст).
const BASE = process.env.STAND_URL;
const post = async (path, body, token) => {
  const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  return { status: r.status, data: await r.json().catch(() => ({})) };
};
(async () => {
  const roles = ['newbie', 'progress'];
  const out = {};
  for (const role of roles) {
    const email = `conativer+stand_${role}@gmail.com`;
    const s = await post('/api/auth/signup', { email, password: 'Test1234!', birthMonth: 6, birthYear: 1995, termsAccepted: true, privacyAccepted: true, aiConsentAccepted: true });
    if (!s.data.accessToken) throw new Error(`signup ${role}: ${s.status} ${JSON.stringify(s.data)}`);
    await fetch(BASE + '/api/user/ai-consent', { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${s.data.accessToken}` }, body: JSON.stringify({ granted: true }) });
    out[role] = { email, password: 'Test1234!', userId: s.data.user?.id };
  }
  console.log(JSON.stringify(out));
})().catch((e) => { console.error(e.message); process.exit(1); });
