import { z } from 'zod'
import type { TrustedCore } from './windows.js'

export type StandalonePreferences = { core: TrustedCore | null; closeToTray: boolean }

export const StandalonePreferencesSchema = z.strictObject({
  core: z.strictObject({
    // Canonical Windows image/path validation belongs to CoreHost, including at launch.
    path: z.string().min(1).max(32_767),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  }).nullable(),
  closeToTray: z.boolean(),
}) satisfies z.ZodType<StandalonePreferences>
