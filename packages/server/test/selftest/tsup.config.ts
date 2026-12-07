import { defineConfig } from 'tsup'

// Bundles test/selftest/tool.ts for scripts/cloudflare/selftest-local.sh (run from packages/server).
// The output stays under packages/server/node_modules so the external packages (kysely,
// better-sqlite3) resolve; the TS-source workspace package is inlined.
export default defineConfig({
  entry: { tool: 'test/selftest/tool.ts' },
  splitting: false,
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  outDir: 'node_modules/.cache/sub2api-ticket-selftest',
  clean: true,
  noExternal: ['@sub2api-ticket/shared'],
})
