import type { z } from 'zod'
import { ManagerApiSchemas, safeError, type ApiResult, type ManagerApi, type SafeError, type SubscriptionUpdateDto } from '../../shared/contracts.js'
import type { AppState, SourceRecord } from '../../shared/state.js'
import { CatalogService } from '../catalog/catalog-service.js'
import type { WithSubscriptionNode } from '../standalone/controller.js'
import type { StateRepository } from '../storage/state-repository.js'
import type { SubscriptionLoader, SubscriptionPayload } from '../subscriptions/import.js'
import { BindingService } from './binding-service.js'
import { toManagerStateDto } from './state-dto.js'
import { createSubscriptionScheduler } from './subscription-scheduler.js'

type Repository = Pick<StateRepository, 'read' | 'mutate'>
type Lifecycle = { boot(): Promise<void>; shutdown(): Promise<void> }
type Standalone = Pick<ManagerApi, 'getStandalone' | 'manageStandalone' | 'pingNodes'> & Lifecycle & {
  withSubscriptionNode?: WithSubscriptionNode
}
interface ManagerApiOptions {
  repository: Repository
  loadSubscription: SubscriptionLoader
  standalone: Standalone
  getWindowSignal?: () => AbortSignal | undefined
}

const failure = (code: SafeError['code'], stage: SafeError['stage'], retryable = false): ApiResult<never> => ({
  ok: false, error: safeError(code, stage, '', retryable),
})
const notReady = () => failure('NOT_READY', 'standalone', true)
const cancelled = () => failure('CANCELLED', 'subscription')
const internal = () => failure('INTERNAL_ERROR', 'ipc')

// The assembly is the only writer. Keep reads (including live core status) on the
// last committed snapshot while the underlying repository serializes durable writes.
export function createCommittedRepository(repository: Repository, initial: AppState): Repository {
  let committed = initial
  return {
    read: async () => structuredClone(committed),
    async mutate(...args) {
      const result = await repository.mutate(...args)
      if (result.ok) committed = structuredClone(result.value)
      return result
    },
  }
}

// Only the download can be abandoned. Racing the entire catalog action could
// report cancellation after an atomic save has already started or even committed.
function cancellableLoader(load: SubscriptionLoader): SubscriptionLoader {
  return async (url, signal, proxy) => {
    if (signal.aborted) return cancelled()
    let stop!: () => void
    const closed = new Promise<ApiResult<SubscriptionPayload>>((resolve) => {
      stop = () => resolve(cancelled())
      signal.addEventListener('abort', stop, { once: true })
    })
    try {
      const download = proxy === undefined ? load(url, signal) : load(url, signal, proxy)
      const loaded = await Promise.race([closed, download])
      return signal.aborted ? cancelled() : loaded
    } finally { signal.removeEventListener('abort', stop) }
  }
}

function validated<I, O>(
  contract: { request: z.ZodType<I>; response: z.ZodType<ApiResult<O>> },
  work: (request: I) => Promise<ApiResult<O>>,
) {
  return async (input: unknown): Promise<ApiResult<O>> => {
    let request
    try { request = contract.request.safeParse(input) }
    catch { return failure('INVALID_REQUEST', 'validation') }
    if (!request.success) return failure('INVALID_REQUEST', 'validation')
    try {
      const result = contract.response.safeParse(await work(request.data))
      return result.success ? result.data : internal()
    } catch { return internal() }
  }
}

export function createManagerApi({ repository, loadSubscription, standalone, getWindowSignal }: ManagerApiOptions): {
  api: ManagerApi
} & Lifecycle {
  const bindings = new BindingService(repository)
  const catalog = new CatalogService(repository, cancellableLoader(loadSubscription), standalone.withSubscriptionNode?.bind(standalone))
  const scheduler = createSubscriptionScheduler()
  const lifetime = new AbortController()
  let phase: 'booting' | 'open' | 'stopping' = 'booting'
  let bootWork: Promise<void> | undefined
  let active: Promise<unknown> | undefined

  function exclusive<I, O>(
    work: (request: I, signal: AbortSignal) => Promise<ApiResult<O>>, origin: 'window' | 'lifetime' = 'window',
  ) {
    return async (request: I): Promise<ApiResult<O>> => {
      if (phase !== 'open') return notReady()
      if (active) return failure('BUSY', 'standalone', true)
      const window = origin === 'window' ? getWindowSignal?.() : undefined
      const signal = window ? AbortSignal.any([window, lifetime.signal]) : lifetime.signal
      // Publish the slot before entering any consumer. All changes and native
      // commands hold it through the real completion, not just the caller reply.
      const pending = Promise.resolve().then(() => {
        if (phase !== 'open') return notReady()
        if (signal.aborted) return failure('CANCELLED', 'ipc')
        return work(request, signal)
      })
      active = pending
      try { return await pending }
      finally { active = undefined }
    }
  }

  const refreshDue = exclusive(async (_: undefined, signal): Promise<ApiResult<SubscriptionUpdateDto | undefined>> => {
    let source: SourceRecord | undefined
    try {
      // One source per idle tick. Read inside the shared gate so preferences,
      // routing and expectedRevision all come from the latest committed state.
      const current = await repository.read()
      if (signal.aborted) return cancelled()
      // Node downloads require native confirmation; paused ticks must not create retry debt.
      if (current.subscriptionRoute?.mode === 'node') return { ok: true, value: undefined }
      source = scheduler.nextDue(current.sources)
      if (!source) return { ok: true, value: undefined }
      const { id } = source
      const result = await catalog.updateSubscriptions({ id, expectedRevision: current.revision }, signal)
      const updated = result.ok && result.value.results.some(item => item.id === id && item.ok)
      if (!updated && !signal.aborted) scheduler.defer(source)
      return result
    } catch {
      if (source && !signal.aborted) scheduler.defer(source)
      return signal.aborted ? cancelled() : internal()
    }
  }, 'lifetime')

  const getState = validated(ManagerApiSchemas.getState, async () => ({ ok: true, value: toManagerStateDto(await repository.read()) }))
  const getStandalone = validated(ManagerApiSchemas.getStandalone, () => phase === 'open' ? standalone.getStandalone() : Promise.resolve(notReady()))
  const api: ManagerApi = {
    getState: (input: unknown = {}) => getState(input),
    getStandalone: (input: unknown = {}) => getStandalone(input),
    manageStandalone: validated(ManagerApiSchemas.manageStandalone, exclusive(request => standalone.manageStandalone(request))),
    saveBinding: validated(ManagerApiSchemas.saveBinding, exclusive(async request => {
      const result = await bindings.saveBinding(request)
      return result.ok ? { ok: true, value: toManagerStateDto(result.value) } : result
    })),
    selectNode: validated(ManagerApiSchemas.selectNode, exclusive(async request => {
      const result = await bindings.selectNode(request)
      return result.ok ? { ok: true, value: toManagerStateDto(result.value) } : result
    })),
    deleteBinding: validated(ManagerApiSchemas.deleteBinding, exclusive(async request => {
      const result = await bindings.deleteBinding(request)
      return result.ok ? { ok: true, value: toManagerStateDto(result.value) } : result
    })),
    saveSubscription: validated(ManagerApiSchemas.saveSubscription, exclusive((request, signal) => catalog.saveSubscription(request, signal))),
    deleteSubscription: validated(ManagerApiSchemas.deleteSubscription, exclusive((request, signal) => catalog.deleteSubscription(request, signal))),
    updateSubscriptions: validated(ManagerApiSchemas.updateSubscriptions, exclusive((request, signal) => catalog.updateSubscriptions(request, signal))),
    setSubscriptionRoute: validated(ManagerApiSchemas.setSubscriptionRoute, exclusive((request, signal) => catalog.setSubscriptionRoute(request, signal))),
    pingNodes: validated(ManagerApiSchemas.pingNodes, exclusive(async request => {
      const result = await standalone.pingNodes(request)
      if (result.ok && (result.value.results.length !== request.nodeIds.length ||
        result.value.results.some(({ nodeId }, index) => nodeId !== request.nodeIds[index]))) return internal()
      return result
    })),
  }

  return {
    api,
    boot() {
      if (phase === 'stopping') return Promise.resolve()
      return bootWork ??= standalone.boot().then(() => {
        if (phase !== 'booting') return
        phase = 'open'
        scheduler.start(() => { void refreshDue(undefined) })
      })
    },
    async shutdown() {
      phase = 'stopping'
      scheduler.stop()
      lifetime.abort()
      // Signal the core immediately: its shutdown cancels in-flight native work
      // and verifies ownership release. Also drain any admitted persistence.
      const settled = active?.then(() => undefined, () => undefined)
      try { await standalone.shutdown() }
      finally { await settled }
    },
  }
}
