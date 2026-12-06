import path from 'node:path'
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers'
import { defineConfig } from 'vitest/config'

// Runs tests inside workerd with a real (miniflare) D1 binding named DB.
// Migrations are shared with SQLite/wrangler (`migrations/sqlite`) and applied in test/worker/setup.ts.
export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, 'migrations/sqlite'))
  return {
    plugins: [
      cloudflareTest({
        miniflare: {
          // Newest date the bundled workerd supports (wrangler.jsonc pins the production date).
          compatibilityDate: '2026-08-01',
          compatibilityFlags: ['nodejs_compat'],
          d1Databases: ['DB'],
          bindings: { TEST_MIGRATIONS: migrations },
        },
      }),
    ],
    test: { include: ['test/worker/**/*.test.ts'], setupFiles: ['test/worker/setup.ts'] },
  }
})
