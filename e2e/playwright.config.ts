import { defineConfig, devices } from '@playwright/test'

const MOCK = 4100
const TICKET = 4101
// In-process SMTP sink (smtp-sink.ts): SMTP on 2525, JSON inspection API on 2580.
const SINK_HTTP = 2580

// The ticket server runs the production bundle (`pnpm --filter @sub2api-ticket/server build` and
// `pnpm --filter @sub2api-ticket/web build` must have run). The database and attachment directory live in a throwaway .tmp directory.
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: { trace: 'retain-on-failure', ...devices['Desktop Chrome'] },
  projects: [
    {
      name: 'chromium',
      testIgnore: ['email.spec.ts', 'backup.spec.ts', 'screenshots.spec.ts'],
      use: { ...devices['Desktop Chrome'] },
    },
    // After the other specs, so the archive it downloads and checks holds their tickets.
    {
      name: 'backup',
      testMatch: 'backup.spec.ts',
      dependencies: ['chromium'],
      use: { ...devices['Desktop Chrome'] },
    },
    // Runs after the other specs: they assert ticket numbers and run with email disabled, and the
    // server (and its database) is shared by every spec.
    {
      name: 'email',
      testMatch: 'email.spec.ts',
      dependencies: ['chromium'],
      use: { ...devices['Desktop Chrome'] },
    },
    // README images (docs/images): only with SCREENSHOTS=1, on a fresh server of its own:
    // `SCREENSHOTS=1 pnpm --filter @sub2api-ticket/e2e exec playwright test --project screenshots`.
    ...(process.env.SCREENSHOTS === '1'
      ? [
          {
            name: 'screenshots',
            testMatch: 'screenshots.spec.ts',
            use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } },
          },
        ]
      : []),
  ],
  webServer: [
    {
      command: 'tsx smtp-sink.ts',
      url: `http://127.0.0.1:${SINK_HTTP}/messages`,
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      command: 'tsx mock-sub2api.ts',
      url: `http://localhost:${MOCK}/api/v1/user/profile`,
      // 401 is a fine "it is up" signal.
      ignoreHTTPSErrors: true,
      env: { MOCK_PORT: String(MOCK), TICKET_URL: `http://localhost:${TICKET}` },
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      command: 'rm -rf .tmp && mkdir -p .tmp && node ../packages/server/dist/node.js',
      url: `http://localhost:${TICKET}/healthz`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: {
        PORT: String(TICKET),
        DB_DRIVER: 'sqlite',
        SQLITE_PATH: './.tmp/tickets.db',
        STORAGE_DRIVER: 'local',
        STORAGE_DIR: './.tmp/attachments',
        WEB_DIST: '../packages/web/dist',
        SUB2API_BASE_URL: `http://localhost:${MOCK}`,
        PUBLIC_URL: `http://localhost:${TICKET}`,
        APP_SECRET: 'e2e-secret-e2e-secret-e2e-secret-0123456789',
        BOOTSTRAP_ADMIN_EMAILS: 'admin@e2e.test',
        LOG_LEVEL: 'warn',
        // Scheduler ticks every second and counts each tick as a "minute" (coalesce + deliver run
        // every tick), so notification mail arrives within seconds.
        SCHEDULER_INTERVAL_MS: '1000',
      },
    },
  ],
})
