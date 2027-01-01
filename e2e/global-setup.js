/**
 * Global setup — start server on a random free port with test DB, run migrations.
 */

const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');

// Suites run side by side when each has its own port file and TEST_DATABASE_URL.
const PORT_FILE = process.env.E2E_PORT_FILE || path.join(__dirname, '.test-port');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

// A minute: 15 s were not enough for a fresh base when the machine is busy with other suites.
async function waitForServer(url, maxRetries = 120) {
  for (let i = 0; i < maxRetries; i++) {
    try {
      await new Promise((resolve, reject) => {
        const req = http.get(url, (res) => {
          res.resume();
          resolve();
        });
        req.on('error', reject);
        req.setTimeout(500, () => { req.destroy(); reject(new Error('timeout')); });
      });
      return;
    } catch {
      await new Promise(r => setTimeout(r, 500));
    }
  }
  throw new Error('Server did not start');
}

function runCommand(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'pipe', cwd: process.cwd() });
    child.on('error', reject);
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`${cmd} ${args.join(' ')} exited ${code}`)));
  });
}

module.exports = async function globalSetup() {
  // Build React app so UI tests work against server on random port
  console.log('[setup] Building React app...');
  if (!process.env.E2E_SKIP_BUILD) await runCommand('npm', ['-w', 'web', 'run', 'build']);

  const testDbUrl = process.env.TEST_DATABASE_URL || 'postgres://localhost:5432/lovetta_test';
  const port = await getFreePort();

  fs.writeFileSync(PORT_FILE, String(port));

  // Load .env to get API keys for real API tests
  try { process.loadEnvFile('.env'); } catch {}

  const server = spawn('node', ['server/index.js'], {
    env: {
      ...process.env,
      DATABASE_URL: testDbUrl,
      PORT: String(port),
      NODE_ENV: 'test',
      ADMIN_TOKEN: 'test-admin-token',
      TRACKER_TOKEN: 'test-tracker-token', // the tracker's calls in (support-open)
      JWT_SECRET: 'test-jwt-secret-000',
      JWT_REFRESH_SECRET: 'test-refresh-secret-000',
      SITE_URL: `http://localhost:${port}`,
      LIST_UNSUBSCRIBE_HEADER: '1', // as in production
      REVENUECAT_SECRET_KEY: process.env.REVENUECAT_SECRET_KEY || 'test-revenuecat-secret',
      // Same fallbacks as e2e/ios-billing.test.js signs its events with. Without them a checkout
      // with no .env (a fresh worktree, CI) answered «Stripe not configured» and the tip-webhook
      // test failed there while passing on any machine that had a .env.
      STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY || 'test-stripe-secret',
      STRIPE_WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET || 'test-stripe-webhook-secret',
      RESEND_API_KEY: '',
      RESEND_INBOUND_SECRET: '',
    },
    stdio: 'pipe',
    cwd: process.cwd(),
  });

  server.stdout.on('data', (d) => process.stdout.write('[server] ' + d));
  server.stderr.on('data', (d) => process.stderr.write('[server] ' + d));

  globalThis.__SERVER_PROCESS__ = server;

  await waitForServer(`http://localhost:${port}/api/health`);
  console.log('[setup] Server ready on port', port);
};
