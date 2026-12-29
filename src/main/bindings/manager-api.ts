import { randomUUID } from 'node:crypto'
import type { z } from 'zod'
import { BindingApplyDtoSchema, ManagerApiSchemas, safeError, type ApiResult, type BindingApplyDto, type BindingMutationDto, type ManagerApi, type SafeError, type SubscriptionUpdateDto } from '../../shared/contracts.js'
import { DEFAULT_PING_URL, PING_PRESETS } from '../../shared/ping-target.js'
import type { AppState, SourceRecord } from '../../shared/state.js'
import { CatalogService } from '../catalog/catalog-service.js'
import type { ApplyBindingChanges, WithSubscriptionNode } from '../standalone/controller.js'
import { validatePingTarget } from '../standalone/ping-target.js'
import type { StateRepository } from '../storage/state-repository.js'
import type { SubscriptionLoader, SubscriptionPayload } from '../subscriptions/import.js'
import { BindingService } from './binding-service.js'
import { toManagerStateDto } from './state-dto.js'
import { createSubscriptionScheduler } from './subscription-scheduler.js'

type Repository = Pick<StateRepository, 'read' | 'mutate'>
type Lifecycle = { boot(): Promise<void>; shutdown(): Promise<void> }
type FinalBindingApply = Exclude<BindingApplyDto, { outcome: 'pending' }>
type BindingApplyJob = { revision: number; settled: Promise<FinalBindingApply>; pending: boolean }
type Standalone = Pick<ManagerApi, 'getStandalone' | 'manageStandalone' | 'pingNodes'> & Lifecycle & {
  withSubscriptionNode?: WithSubscriptionNode
  applyBindingChanges?: ApplyBindingChanges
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
const revisionConflict = () => failure('REVISION_CONFLICT', 'validation', true)

async function applySavedBinding(apply: ApplyBindingChanges, revision: number, signal: AbortSignal): Promise<FinalBindingApply> {
  if (!signal.aborted) {
    try {
      const receipt = BindingApplyDtoSchema.safeParse(await apply(revision, signal))
      if (receipt.success && receipt.data.outcome !== 'pending') return receipt.data
    } catch { /* Report apply failures without leaking native diagnostics or misreporting the committed write. */ }
  }
  return { outcome: 'failed', issue: signal.aborted ? 'cancelled' : 'launchFailed' }
}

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

// A binding edit cannot change the catalog. Compare only the inputs the
// compiler consumes for bound listeners; row order and display metadata do
// not count, even while a catalog refresh has made the plan invalid or stale.
function listenerBindingsChanged(before: AppState, after: AppState): boolean {
  const previous = before.portBindings.filter(binding => binding.nodeId !== null)
  const current = after.portBindings.filter(binding => binding.nodeId !== null)
  if (previous.length !== current.length) return true
  const byId = new Map(previous.map(binding => [binding.id, binding]))
  return current.some(({ id, port, nodeId }) => {
    const prior = byId.get(id)
    return !prior || prior.port !== port || prior.nodeId !== nodeId
  })
}

function validated<I, O, Args extends unknown[]>(
  contract: { request: z.ZodType<I>; response: z.ZodType<ApiResult<O>> },
  work: (request: I, ...args: Args) => Promise<ApiResult<O>>,
) {
  return async (input: unknown, ...args: Args): Promise<ApiResult<O>> => {
    let request
    try { request = contract.request.safeParse(input) }
    catch { return failure('INVALID_REQUEST', 'validation') }
    if (!request.success) return failure('INVALID_REQUEST', 'validation')
    try {
      const result = contract.response.safeParse(await work(request.data, ...args))
      return result.success ? result.data : internal()
    } catch { return internal() }
  }
}

export function createManagerApi({ repository, loadSubscription, standalone, getWindowSignal }: ManagerApiOptions): {
  api: ManagerApi
} & Lifecycle {
  const bindings = new BindingService(repository)
  const applyBindingChanges = standalone.applyBindingChanges?.bind(standalone)
  const catalog = new CatalogService(repository, cancellableLoader(loadSubscription), standalone.withSubscriptionNode?.bind(standalone))
  const scheduler = createSubscriptionScheduler()
  const lifetime = new AbortController()
  let phase: 'booting' | 'open' | 'stopping' = 'booting'
  let bootWork: Promise<void> | undefined
  let active: Promise<unknown> | undefined
  let bindingApply: BindingApplyJob | undefined

  function exclusive<I, O>(
    work: (request: I, signal: AbortSignal) => Promise<ApiResult<O>>, origin: 'window' | 'lifetime' = 'window',
  ) {
    return async (request: I): Promise<ApiResult<O>> => {
      if (phase !== 'open') return notReady()
      // Native authorization rechecks the exact saved revision through launch.
      if (active || bindingApply?.pending) return failure('BUSY', 'standalone', true)
      const window = origin === 'window' ? getWindowSignal?.() : undefined
      const signal = window ? AbortSignal.any([window, lifetime.signal]) : lifetime.signal
      // Publish the slot before entering any consumer. A deferred apply takes
      // over the gate before the save releases this slot.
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

  function mutateBinding<I extends { deferApply?: true }>(mutate: (request: I) => Promise<ApiResult<AppState>>) {
    return exclusive(async (request: I, signal): Promise<ApiResult<BindingMutationDto>> => {
      const before = applyBindingChanges ? await repository.read() : undefined
      if (signal.aborted) return failure('CANCELLED', 'ipc')
      const saved = await mutate(request)
      if (!saved.ok) return saved
      const state = toManagerStateDto(saved.value)
      if (!applyBindingChanges || !before || saved.value.revision === before.revision || !listenerBindingsChanged(before, saved.value)) {
        return { ok: true, value: state }
      }
      // The write has committed. The app lifetime owns native work from here.
      const settled = applySavedBinding(applyBindingChanges, saved.value.revision, lifetime.signal)
      if (!request.deferApply) return { ok: true, value: { ...state, bindingApply: await settled } }

      const job: BindingApplyJob = {
        revision: saved.value.revision,
        pending: true,
        settled: settled.finally(() => { job.pending = false }),
      }
      bindingApply = job
      return { ok: true, value: { ...state, bindingApply: { outcome: 'pending', issue: null } } }
    })
  }

  const waitBindingApply = validated(ManagerApiSchemas.waitBindingApply, async ({ expectedRevision }): Promise<ApiResult<FinalBindingApply>> => {
    if (phase !== 'open') return notReady()
    if ((await repository.read()).revision !== expectedRevision) return revisionConflict()
    const job = bindingApply
    if (job?.revision !== expectedRevision) return failure('NOT_FOUND', 'standalone')
    const receipt = await job.settled
    if ((await repository.read()).revision !== expectedRevision) return revisionConflict()
    return { ok: true, value: receipt }
  })

  const setPingUrl = validated(ManagerApiSchemas.setPingUrl, exclusive(async ({ expectedRevision, url }, signal) => {
    const current = await repository.read()
    if (signal.aborted) return failure('CANCELLED', 'ipc')
    if (current.revision !== expectedRevision) return revisionConflict()
    if (!PING_PRESETS.some(preset => preset.url === url)) {
      try { await validatePingTarget(url, signal) }
      catch {
        return signal.aborted ? failure('CANCELLED', 'ipc') : failure('VALIDATION_FAILED', 'validation')
      }
    }
    if (signal.aborted) return failure('CANCELLED', 'ipc')
    if ((current.pingUrl ?? DEFAULT_PING_URL) === url) return { ok: true, value: toManagerStateDto(current) }
    const saved = await repository.mutate(expectedRevision, state => ({ ...state, pingUrl: url, pingTargetId: randomUUID() }))
    return saved.ok ? { ok: true, value: toManagerStateDto(saved.value) } : saved
  }))

  const runPing = exclusive(async ([request, onResult]: Parameters<ManagerApi['pingNodes']>) => {
    const result = onResult === undefined ? await standalone.pingNodes(request) : await standalone.pingNodes(request, onResult)
    if (result.ok && (result.value.results.length !== request.nodeIds.length ||
      result.value.results.some(({ nodeId }, index) => nodeId !== request.nodeIds[index]))) return internal()
    return result
  })

  const getState = validated(ManagerApiSchemas.getState, async () => ({ ok: true, value: toManagerStateDto(await repository.read()) }))
  const getStandalone = validated(ManagerApiSchemas.getStandalone, () => phase === 'open' ? standalone.getStandalone() : Promise.resolve(notReady()))
  const api: ManagerApi = {
    getState: (input: unknown = {}) => getState(input),
    getStandalone: (input: unknown = {}) => getStandalone(input),
    manageStandalone: validated(ManagerApiSchemas.manageStandalone, exclusive(request => standalone.manageStandalone(request))),
    saveBinding: validated(ManagerApiSchemas.saveBinding, mutateBinding(bindings.saveBinding.bind(bindings))),
    selectNode: validated(ManagerApiSchemas.selectNode, mutateBinding(bindings.selectNode.bind(bindings))),
    deleteBinding: validated(ManagerApiSchemas.deleteBinding, mutateBinding(bindings.deleteBinding.bind(bindings))),
    waitBindingApply,
    renameBindingGroup: validated(ManagerApiSchemas.renameBindingGroup, exclusive(async request => {
      const result = await bindings.renameBindingGroup(request)
      return result.ok ? { ok: true, value: toManagerStateDto(result.value) } : result
    })),
    setPingUrl,
    moveBinding: validated(ManagerApiSchemas.moveBinding, exclusive(async request => {
      const result = await bindings.moveBinding(request)
      return result.ok ? { ok: true, value: toManagerStateDto(result.value) } : result
    })),
    saveSubscription: validated(ManagerApiSchemas.saveSubscription, exclusive((request, signal) => catalog.saveSubscription(request, signal))),
    deleteSubscription: validated(ManagerApiSchemas.deleteSubscription, exclusive((request, signal) => catalog.deleteSubscription(request, signal))),
    updateSubscriptions: validated(ManagerApiSchemas.updateSubscriptions, exclusive((request, signal) => catalog.updateSubscriptions(request, signal))),
    setSubscriptionRoute: validated(ManagerApiSchemas.setSubscriptionRoute, exclusive((request, signal) => catalog.setSubscriptionRoute(request, signal))),
    pingNodes: validated(ManagerApiSchemas.pingNodes, (...args: Parameters<ManagerApi['pingNodes']>) => runPing(args)),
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
      // Signal the core immediately so shutdown can verify ownership release.
      // A save already admitted to the gate may still publish its apply receipt.
      const settled = active?.then(() => undefined, () => undefined)
      try { await standalone.shutdown() }
      finally {
        await settled
        await bindingApply?.settled
      }
    },
  }
}
