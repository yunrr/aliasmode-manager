import { AppStateSchema, type AppState } from '../../shared/state.js'
import { RevisionSchema, safeError, type ApiResult, type SafeError } from '../../shared/contracts.js'
import { AtomicEncryptedStore, EncryptedStoreError } from './atomic-encrypted-store.js'

export const SUBSCRIPTIONS_STATE_FILENAME = 'subscriptions-v2.bin'

export class StateRepository {
  private queue: Promise<void> = Promise.resolve()
  private current: AppState | null = null
  private initialized = false

  constructor(private readonly store: AtomicEncryptedStore<AppState>) {}

  async initialize(createInitial: () => AppState): Promise<AppState> {
    return this.withLock(async () => {
      if (this.initialized && this.current) return structuredClone(this.current)
      const stored = await this.store.load()
      // Leave a missing file untouched until a mutation commits.
      const state = stored ?? AppStateSchema.parse(createInitial())
      this.current = state
      this.initialized = true
      return structuredClone(state)
    })
  }

  async read(): Promise<AppState> {
    return this.withLock(async () => structuredClone(await this.requireCurrent()))
  }

  async mutate(
    expectedRevision: number,
    change: (current: AppState) => AppState,
    // Retained for existing callers; v2 has a single revision, including binding edits.
    _options: { draftChanged?: boolean } = {},
  ): Promise<ApiResult<AppState>> {
    return this.withLock(async () => {
      const current = await this.requireCurrent()
      if (current.revision !== expectedRevision) {
        return failure('REVISION_CONFLICT', 'validation', true)
      }

      let candidate: AppState
      try {
        candidate = AppStateSchema.parse(change(structuredClone(current)))
        candidate.revision = RevisionSchema.parse(current.revision + 1)
      } catch {
        return failure('VALIDATION_FAILED', 'validation')
      }

      try {
        await this.store.save(candidate)
      } catch (error) {
        return failure(mapStorageError(error), 'storage', true)
      }
      this.current = candidate
      return { ok: true, value: structuredClone(candidate) }
    })
  }

  private async requireCurrent(): Promise<AppState> {
    if (this.current) return this.current
    if (this.initialized) throw new Error('Repository state unavailable')
    const loaded = await this.store.load()
    if (!loaded) throw new Error('Repository has not been initialized')
    this.current = loaded
    this.initialized = true
    return loaded
  }

  private async withLock<T>(work: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(work, work)
    this.queue = pending.then(() => undefined, () => undefined)
    return pending
  }
}

function mapStorageError(error: unknown): SafeError['code'] {
  if (!(error instanceof EncryptedStoreError)) return 'STORAGE_WRITE_FAILED'
  return error.code
}

function failure(code: SafeError['code'], stage: SafeError['stage'], retryable = false): ApiResult<never> {
  return { ok: false, error: safeError(code, stage, '', retryable) }
}
