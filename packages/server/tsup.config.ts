import { defineConfig } from 'tsup'

// Node production bundle: dist/node.js. Native/runtime deps (better-sqlite3, pg, hono, ...) stay
// external and come from node_modules; the TS-source workspace package is inlined.
export default defineConfig({
  entry: { node: 'src/runtime/node.ts' },
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  outDir: 'dist',
  clean: true,
  sourcemap: true,
  noExternal: ['@sub2api-ticket/shared'],
})
