import path from 'node:path'
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

// Runs tests inside workerd with a real (miniflare) D1 binding named DB.
// Migrations are shared with SQLite/wrangler (`migrations/sqlite`) and applied in test/worker/setup.ts.
export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, 'migrations/sqlite'))
  return {
    plugins: [
      cloudflareTest({
        miniflare: {
          compatibilityDate: '2026-12-01',
          compatibilityFlags: ['nodejs_compat'],
          d1Databases: ['DB'],
          r2Buckets: ['ATTACHMENTS'],
          assets: {
            directory: path.join(import.meta.dirname, 'test/worker/fixtures/assets'),
            binding: 'ASSETS',
            assetConfig: { not_found_handling: 'single-page-application' },
          },
          bindings: { TEST_MIGRATIONS: migrations },
        },
      }),
    ],
    test: {
      include: ['test/worker/**/*.test.ts'],
      setupFiles: ['test/worker/setup.ts'],
      // Node-side: a local SMTP server for the workerd socket round trip (test/worker/mail.test.ts).
      globalSetup: ['test/worker/global-setup.ts'],
    },
  }
})
