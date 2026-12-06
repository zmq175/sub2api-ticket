import { defineConfig } from 'vitest/config'

export default defineConfig({
  // test/worker runs only under vitest.workers.config.ts (workerd).
  test: { include: ['test/**/*.test.ts'], exclude: ['test/worker/**', 'node_modules/**'] },
})
