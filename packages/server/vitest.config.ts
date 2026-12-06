import { defineConfig } from 'vitest/config'

export default defineConfig({
  // test/worker runs only under vitest.workers.config.ts (workerd).
  // smtp-contract.ts is included so CI can run it by path; it skips itself without TEST_SMTP_HOST.
  test: {
    include: ['test/**/*.test.ts', 'test/smtp-contract.ts'],
    exclude: ['test/worker/**', 'node_modules/**'],
  },
})
