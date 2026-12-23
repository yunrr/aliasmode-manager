import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

// Set before Playwright imports so its transform cache and temporary Edge profile stay project-local.
const scratch = fileURLToPath(new URL('../../.runtime/T06/e2e-tmp/', import.meta.url))
await mkdir(scratch, { recursive: true })
process.env.TMP = scratch
process.env.TEMP = scratch
process.env.TMPDIR = scratch
process.env.PWTEST_CACHE_DIR = fileURLToPath(new URL('../../.runtime/T06/playwright-cache/', import.meta.url))
