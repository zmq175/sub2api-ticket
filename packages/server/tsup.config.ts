import { defineConfig } from 'tsup'

// Node production bundles: dist/node.js (server) and dist/cli.js (bin/sub2api-ticket). Native/
// runtime deps (better-sqlite3, pg, hono, ...) stay external and come from node_modules; the
// TS-source workspace package is inlined. No code splitting: each entry checks
// `import.meta.url === argv[1]` to decide whether it is the program, which only holds for code
// inside the entry file itself (not for a shared chunk).
export default defineConfig({
  entry: { node: 'src/runtime/node.ts', cli: 'src/cli/main.ts' },
  splitting: false,
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  outDir: 'dist',
  clean: true,
  sourcemap: true,
  noExternal: ['@sub2api-ticket/shared'],
})
