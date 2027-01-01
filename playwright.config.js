const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: './e2e',
  timeout: 15_000,
  retries: 0,
  workers: 4,
  reporter: [['list']],
  globalSetup: './e2e/global-setup.js',
  globalTeardown: './e2e/global-teardown.js',
  use: {
    headless: true,
    viewport: { width: 1280, height: 720 },
    screenshot: 'only-on-failure',
    video: 'off',
  },
  projects: [
    {
      name: 'default',
      testMatch: '**/*.test.js',
      testIgnore: [/demo-.*\.test\.js$/, /ai-real\.test\.js$/, /spend\.test\.js$/, /taste\.test\.js$/, /girl-pick\.test\.js$/],
    },
    {
      // Fills the day's spending limit, so it runs before the others, never beside them (#1731).
      name: 'spend',
      testMatch: ['spend.test.js'],
    },
    {
      // Its sweep judges every file in the library, also those of the holiday tests beside it.
      name: 'media',
      dependencies: ['spend'],
      testMatch: ['media-check.test.js'],
    },
    {
      // Switches the hard paywall on for everyone, so never beside the others (#1772).
      name: 'taste',
      dependencies: ['media'],
      testMatch: ['taste.test.js'],
    },
    {
      // The same switch, so after the previous one (#1863).
      name: 'girl-pick',
      dependencies: ['taste'],
      testMatch: ['girl-pick.test.js'],
    },
    {
      name: 'api',
      dependencies: ['girl-pick'],
      testMatch: ['support-open.test.js', 'tracking.test.js', 'admin.test.js', 'auth.test.js', 'email-domain.test.js', 'email-check.test.js', 'renewal-reminder.test.js', 'letters-apart.test.js', 'ios-billing.test.js', 'paywall.test.js', 'chat-insights.test.js', 'paid-features.test.js', 'chat-quality-report.test.js', 'money.test.js', 'winback.test.js', 'voice-limit.test.js', 'unsubscribe.test.js', 'reminder-retry.test.js', 'billing-guard.test.js', 'engagement.test.js', 'holidays.test.js', 'mature-setting.test.js', 'apology.test.js', 'journal.test.js', 'adults-only.test.js'],
    },
    {
      name: 'ai', // настоящий ИИ не зовёт; после групп, которые меняют общие настройки (трекер #1823)
      dependencies: ['girl-pick'],
      testMatch: ['ai.test.js', 'chat-quality.test.js', 'crisis.test.js', 'tip-ask.test.js', 'companion-mail.test.js', 'close-scene.test.js', 'photo-request.test.js', 'photo-ask.test.js', 'moves-on.test.js', 'false-alarms.test.js'],
    },
    {
      name: 'ui',
      // The shared server often runs many suites at once: a slow page is not a broken one (#3078).
      timeout: 120_000,
      expect: { timeout: 30_000 },
      testMatch: ['bundle.test.js', 'outdated.test.js', 'landing.test.js', 'admin-email.test.js', 'companion-chat.test.js', 'wizard-nav.test.js', 'chat-scroll.test.js', 'review-window.test.js', 'subscription-notice.test.js', 'taste-screen.test.js', 'girl-pick-screen.test.js', 'android-back.test.js', 'default-plan.test.js', 'store-price.test.js', 'toast-colour.test.js', 'low-screen.test.js', 'lost-answer.test.js', 'sound.test.js', 'journal-leave.test.js', 'refresh-blip.test.js', 'closed-storage.test.js'],
    },
    {
      name: 'ai-real',
      testMatch: ['ai-real.test.js', 'chat-scenarios.test.js'],
    },
    {
      name: 'demo',
      testMatch: /demo-.*\.test\.js$/,
      use: {
        browserName: 'chromium',
        video: 'on',
      },
    },
  ],
});
