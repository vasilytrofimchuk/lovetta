/**
 * Global teardown — stop server, clean test DB, remove port file.
 */

const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');

const PORT_FILE = process.env.E2E_PORT_FILE || path.join(__dirname, '.test-port');

module.exports = async function globalTeardown() {
  const server = globalThis.__SERVER_PROCESS__;
  if (server) {
    server.kill('SIGTERM');
    await new Promise(r => setTimeout(r, 500));
    try { server.kill('SIGKILL'); } catch {}
  }

  try { fs.unlinkSync(PORT_FILE); } catch {}

  const testDbUrl = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';
  try {
    const pool = new Pool({ connectionString: testDbUrl });
    await pool.query(`
      DROP TABLE IF EXISTS admin_emails CASCADE;
      DROP TABLE IF EXISTS apns_subscriptions CASCADE;
      DROP TABLE IF EXISTS app_feedback CASCADE;
      DROP TABLE IF EXISTS backup_companion_age_v CASCADE;
      DROP TABLE IF EXISTS bak_app_settings_telegram_ CASCADE;
      DROP TABLE IF EXISTS bak_telegram_users_ CASCADE;
      DROP TABLE IF EXISTS bak_users_telegram_id_ CASCADE;
      DROP TABLE IF EXISTS companion_emails CASCADE;
      DROP TABLE IF EXISTS companion_memories CASCADE;
      DROP TABLE IF EXISTS content_reports CASCADE;
      DROP TABLE IF EXISTS conversation_scene_state CASCADE;
      DROP TABLE IF EXISTS conversation_summaries CASCADE;
      DROP TABLE IF EXISTS custom_avatars CASCADE;
      DROP TABLE IF EXISTS daily_moments CASCADE;
      DROP TABLE IF EXISTS email_reminders CASCADE;
      DROP TABLE IF EXISTS fcm_subscriptions CASCADE;
      DROP TABLE IF EXISTS ios_tip_intents CASCADE;
      DROP TABLE IF EXISTS leads CASCADE;
      DROP TABLE IF EXISTS media_checks CASCADE;
      DROP TABLE IF EXISTS holiday_failures CASCADE;
      DROP TABLE IF EXISTS generation_spend CASCADE;
      DROP TABLE IF EXISTS media_drops CASCADE;
      DROP TABLE IF EXISTS online_snapshots CASCADE;
      DROP TABLE IF EXISTS push_subscriptions CASCADE;
      DROP TABLE IF EXISTS reactivation_messages CASCADE;
      DROP TABLE IF EXISTS referral_commissions CASCADE;
      DROP TABLE IF EXISTS referral_payouts CASCADE;
      DROP TABLE IF EXISTS retention_touches CASCADE;
      DROP TABLE IF EXISTS subscription_gifts CASCADE;
      DROP TABLE IF EXISTS subscription_grants CASCADE;
      DROP TABLE IF EXISTS support_chats CASCADE;
      DROP TABLE IF EXISTS support_messages CASCADE;
      DROP TABLE IF EXISTS user_events CASCADE;
      DROP TABLE IF EXISTS user_preferences CASCADE;
      DROP TABLE IF EXISTS user_profile CASCADE;
      DROP TABLE IF EXISTS value_prompt_events CASCADE;
      DROP TABLE IF EXISTS companion_media CASCADE;
      DROP TABLE IF EXISTS messages CASCADE;
      DROP TABLE IF EXISTS conversations CASCADE;
      DROP TABLE IF EXISTS user_companions CASCADE;
      DROP TABLE IF EXISTS companion_templates CASCADE;
      DROP TABLE IF EXISTS user_companion_cost_balance CASCADE;
      DROP TABLE IF EXISTS api_consumption CASCADE;
      DROP TABLE IF EXISTS tips CASCADE;
      DROP TABLE IF EXISTS billing_events CASCADE;
      DROP TABLE IF EXISTS subscriptions CASCADE;
      DROP TABLE IF EXISTS refresh_tokens CASCADE;
      DROP TABLE IF EXISTS users CASCADE;
      DROP TABLE IF EXISTS app_settings CASCADE;
      DROP TABLE IF EXISTS visitors CASCADE;
      DROP TABLE IF EXISTS _migrations CASCADE;
      DROP TYPE IF EXISTS _migrations CASCADE;
    `);
    await pool.end();
    console.log('[teardown] Test tables dropped');
  } catch (err) {
    console.warn('[teardown] Could not clean DB:', err.message);
  }
};
