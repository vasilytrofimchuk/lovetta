// Plans before and after the monthly one became the default (tracker #1987). Read only. From the repository root:
//   ssh tracker-box "docker exec -i selectic-heroku-exit-lovetta-1 sh -c 'cat > /tmp/p.js; node /tmp/p.js 2026-12-28 2027-01-11'" < scripts/plan-report.js
// Purchases are in the journal with plan and price since 2026-12-05.
if (process.env.HEROKU_ENV_B64) process.env.DATABASE_URL = JSON.parse(Buffer.from(process.env.HEROKU_ENV_B64,'base64')).DATABASE_URL;
const p = require('/app/server/src/db').getPool(); const [,, A, B] = process.argv;
const REAL = "u.email not like 'conativer%' and u.email not like '%@relaysoftnorth.com' and u.deleted_at is null";
(async () => {
 const q = async (n, s) => { try { console.log(n, JSON.stringify((await p.query(s, [A, B])).rows)); } catch (e) { console.log(n, 'ERR', e.message); } };
 await q('новых, нажали, купили, доход $', `with n as (select u.id from users u where u.created_at >= $1 and u.created_at < $2 and ${REAL})
  select count(*)::int as new, count(*) filter (where exists(select 1 from user_events e where e.user_id=n.id and e.event_type='purchase_started' and e.created_at<$2))::int as tapped,
  count(*) filter (where exists(select 1 from billing_events b where b.user_id=n.id and b.event_type='revenuecat:INITIAL_PURCHASE' and b.environment='production' and b.event_at<$2))::int as paid,
  round((select coalesce(sum(b.price_usd),0) from billing_events b join n on n.id=b.user_id where b.environment='production' and b.event_at<$2)::numeric,2) as usd from n`);
 await q('нажали по тарифам', `select e.metadata->>'plan' plan, count(distinct e.user_id)::int from user_events e join users u on u.id=e.user_id where e.event_type='purchase_started' and e.created_at>=$1 and e.created_at<$2 and ${REAL} group by 1`);
 await q('купили по тарифам; из них отключили продление', `select b.plan, count(distinct b.user_id)::int paid, count(distinct b.user_id) filter (where exists(select 1 from billing_events c where c.user_id=b.user_id and c.event_type='revenuecat:CANCELLATION' and c.event_at<$2))::int off from billing_events b join users u on u.id=b.user_id where b.event_type='revenuecat:INITIAL_PURCHASE' and b.environment='production' and b.event_at>=$1 and b.event_at<$2 and ${REAL} group by 1`);
 process.exit(0); })();
