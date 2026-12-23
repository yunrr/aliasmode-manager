import { join } from 'node:path'
import { defineConfig } from '@playwright/test'

const root = process.env.T08_RUN_ROOT
if (!root) throw new Error('Use the gated pnpm test:electron runner')

export default defineConfig({
  testMatch: 'manager.spec.ts',
  outputDir: join(root, 'test-results'),
  reporter: 'json', // run.mjs allows only fixed step names and statuses into evidence.
  use: { screenshot: 'off', trace: 'off', video: 'off' },
  workers: 1,
  retries: 0,
  timeout: 80_000,
  globalTimeout: 100_000,
  expect: { timeout: 7_000 },
})
