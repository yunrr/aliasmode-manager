import { randomUUID } from 'node:crypto'
import {
  ManagerApiSchemas, MAX_NODES, MAX_SOURCES, PortSchema, safeError, SubscriptionRouteSchema,
  type ApiResult, type ManagerApi, type ManagerStateDto, type SafeError, type SubscriptionUpdateDto,
} from '../../shared/contracts.js'
import type { AppState, NodeRecord, SourceRecord } from '../../shared/state.js'
import { toManagerStateDto } from '../bindings/state-dto.js'
import { createNodeSupport } from '../standalone/compiler.js'
import type { WithSubscriptionNode } from '../standalone/controller.js'
import type { StateRepository } from '../storage/state-repository.js'
import { SubscriptionFailure } from '../subscriptions/failure.js'
import type { SubscriptionLoader, SubscriptionPayload, SubscriptionProxy } from '../subscriptions/import.js'
import { parsePublicTarget } from '../subscriptions/public-target.js'
import { preservesBoundChains, reconcileSubscription, type SubscriptionSnapshot } from './reconcile.js'

type CatalogApi = Pick<ManagerApi, 'saveSubscription' | 'deleteSubscription' | 'updateSubscriptions' | 'setSubscriptionRoute'>
type Request<M extends keyof CatalogApi> = Parameters<CatalogApi[M]>[0]
type Repository = Pick<StateRepository, 'read' | 'mutate'>
type SourceDetails = Pick<SourceRecord, 'id' | 'subscriptionName' | 'url' | 'autoUpdateMinutes'>
type Download = ApiResult<{ payload: SubscriptionPayload; lastReadAt: string }>
const MAX_IN_FLIGHT = 4

function failure(code: SafeError['code'], stage: SafeError['stage'] = 'subscription', retryable = false): ApiResult<never> {
  return { ok: false, error: safeError(code, stage, '', retryable) }
}
function stateResult(saved: ApiResult<AppState>): ApiResult<ManagerStateDto> {
  return saved.ok ? { ok: true, value: toManagerStateDto(saved.value) } : saved
}
function indexCatalog(state: AppState) {
  const nodesBySource = new Map<string, NodeRecord[]>()
  for (const node of state.nodes) {
    const nodes = nodesBySource.get(node.sourceId)
    if (nodes) nodes.push(node)
    else nodesBySource.set(node.sourceId, [node])
  }
  const boundNodes = new Set(state.portBindings.flatMap(({ nodeId }) => nodeId === null ? [] : [nodeId]))
  return { nodesBySource, boundNodes }
}
function withSnapshots(
  state: AppState,
  previousNodes: ReadonlyMap<string, NodeRecord[]>,
  snapshots: ReadonlyMap<string, SubscriptionSnapshot>,
): AppState {
  const byId = new Map(state.sources.map((source) => [source.id, source]))
  for (const [id, snapshot] of snapshots) byId.set(id, snapshot.source)
  const sources = [...byId.values()]
  return { ...state, sources, nodes: sources.flatMap(({ id }) => snapshots.get(id)?.nodes ?? previousNodes.get(id) ?? []) }
}

function nextSubscriptionName(taken: ReadonlySet<string>): string {
  let number = 1
  while (taken.has(`订阅 ${number}`)) number++
  return `订阅 ${number}`
}

function snapshot(
  source: SourceDetails, downloaded: Download, previous: SubscriptionSnapshot | undefined, boundNodes: ReadonlySet<string>,
): ApiResult<SubscriptionSnapshot> {
  if (!downloaded.ok) return downloaded
  const { id, subscriptionName, url, autoUpdateMinutes } = source
  const { payload: { proxies, groups, skippedCount, usage }, lastReadAt } = downloaded.value
  // Only the preference survives a read; old usage and skipped counts are not copied.
  const result = reconcileSubscription({
    id, subscriptionName, url, groups, lastReadAt,
    ...(autoUpdateMinutes === undefined ? {} : { autoUpdateMinutes }),
    ...(skippedCount === undefined || skippedCount === 0 ? {} : { skippedCount }),
    ...(usage === undefined ? {} : { usage }),
  }, proxies, previous?.nodes ?? [], boundNodes)
  if (typeof result === 'string') return failure(result)
  if (previous && (result.source.skippedCount ?? 0) > 0 && !preservesBoundChains(previous, result, boundNodes)) {
    return failure('SUBSCRIPTION_PARTIAL')
  }
  return { ok: true, value: result }
}

export class CatalogService implements CatalogApi {
  constructor(
    private readonly repository: Repository,
    private readonly loader: SubscriptionLoader,
    private readonly withSubscriptionNode?: WithSubscriptionNode,
  ) {}

  async setSubscriptionRoute(input: Request<'setSubscriptionRoute'>, signal = new AbortController().signal): Promise<ApiResult<ManagerStateDto>> {
    const parsed = ManagerApiSchemas.setSubscriptionRoute.request.safeParse(input)
    if (!parsed.success) return failure('INVALID_REQUEST', 'validation')
    const { expectedRevision, route } = parsed.data
    const current = await this.read(expectedRevision, signal)
    if (!current.ok) return current
    if (route.mode === 'node' && !createNodeSupport(current.value)(route.nodeId)) return failure('SUBSCRIPTION_NODE')
    return stateResult(await this.commit(expectedRevision, signal, state => ({ ...state, subscriptionRoute: route })))
  }

  async saveSubscription(input: Request<'saveSubscription'>, signal = new AbortController().signal): Promise<ApiResult<ManagerStateDto>> {
    const parsed = ManagerApiSchemas.saveSubscription.request.safeParse(input)
    if (!parsed.success) return failure('INVALID_REQUEST', 'validation')
    const { id, url, expectedRevision, subscriptionName: requestedName, autoUpdateMinutes: requestedInterval } = parsed.data
    const current = await this.read(expectedRevision, signal)
    if (!current.ok) return current
    const initial = current.value
    const existing = initial.sources.find((source) => source.id === id)
    if (id !== undefined && !existing) return failure('NOT_FOUND', 'validation')
    const taken = new Set(initial.sources.filter((source) => source.id !== id).map((source) => source.subscriptionName.trim()))
    const subscriptionName = requestedName?.trim() ?? existing?.subscriptionName ?? nextSubscriptionName(taken)
    if (requestedName !== undefined && taken.has(subscriptionName)) return failure('VALIDATION_FAILED', 'validation')
    const autoUpdateMinutes = requestedInterval ?? existing?.autoUpdateMinutes
    const preferences = { subscriptionName, ...(autoUpdateMinutes === undefined ? {} : { autoUpdateMinutes }) }
    if (existing && (url === undefined || url === existing.url)) {
      if (existing.subscriptionName === subscriptionName && existing.autoUpdateMinutes === autoUpdateMinutes) return stateResult(current)
      return stateResult(await this.commit(expectedRevision, signal, (state) => ({
        ...state, sources: state.sources.map((source) => source.id === id ? { ...source, ...preferences } : source),
      })))
    }
    if (url === undefined) return failure('INVALID_REQUEST', 'validation')
    if (!existing && initial.sources.length >= MAX_SOURCES) return failure('SUBSCRIPTION_LIMIT')
    const source = { id: existing?.id ?? randomUUID(), url, ...preferences }
    const { nodesBySource, boundNodes } = indexCatalog(initial)
    const previous = existing && { source: existing, nodes: nodesBySource.get(existing.id) ?? [] }
    const downloaded = await this.downloadSources(initial, [source], signal)
    if (!downloaded.ok) return downloaded
    const loaded = snapshot(source, downloaded.value[0], previous, boundNodes)
    if (!loaded.ok) return loaded
    if (initial.nodes.length - (previous?.nodes.length ?? 0) + loaded.value.nodes.length > MAX_NODES) return failure('SUBSCRIPTION_LIMIT')
    const snapshots = new Map([[source.id, loaded.value]])
    return stateResult(await this.commit(expectedRevision, signal, (state) => withSnapshots(state, nodesBySource, snapshots)))
  }

  async deleteSubscription(input: Request<'deleteSubscription'>, signal = new AbortController().signal): Promise<ApiResult<ManagerStateDto>> {
    const parsed = ManagerApiSchemas.deleteSubscription.request.safeParse(input)
    if (!parsed.success) return failure('INVALID_REQUEST', 'validation')
    const { id, expectedRevision } = parsed.data
    const current = await this.read(expectedRevision, signal)
    if (!current.ok) return current
    const { sources, nodes, portBindings } = current.value
    if (!sources.some((source) => source.id === id)) return failure('NOT_FOUND', 'validation')
    const related = new Set(nodes.filter((node) => node.sourceId === id).map((node) => node.id))
    if (portBindings.some(({ nodeId }) => nodeId !== null && related.has(nodeId))) return failure('SOURCE_IN_USE')
    return stateResult(await this.commit(expectedRevision, signal, (state) => ({
      ...state, sources: state.sources.filter((source) => source.id !== id), nodes: state.nodes.filter((node) => node.sourceId !== id),
    })))
  }

  async updateSubscriptions(input: Request<'updateSubscriptions'>, signal = new AbortController().signal): Promise<ApiResult<SubscriptionUpdateDto>> {
    const parsed = ManagerApiSchemas.updateSubscriptions.request.safeParse(input)
    if (!parsed.success) return failure('INVALID_REQUEST', 'validation')
    const { id, expectedRevision } = parsed.data
    const current = await this.read(expectedRevision, signal)
    if (!current.ok) return current
    const initial = current.value
    const sources = id === undefined ? initial.sources : initial.sources.filter((source) => source.id === id)
    if (id !== undefined && sources.length === 0) return failure('NOT_FOUND', 'validation')
    const { nodesBySource, boundNodes } = indexCatalog(initial)
    const downloaded = await this.downloadSources(initial, sources, signal)
    if (!downloaded.ok) return downloaded
    const reads = sources.map((source, index) =>
      snapshot(source, downloaded.value[index], { source, nodes: nodesBySource.get(source.id) ?? [] }, boundNodes))

    const snapshots = new Map<string, SubscriptionSnapshot>()
    let catalogSize = initial.nodes.length
    // Accept shrinking snapshots first; remaining capacity goes to growing sources in stored order, independent of fetch timing.
    for (const growing of [false, true]) {
      for (const [index, result] of reads.entries()) {
        if (!result.ok) continue
        const sourceId = sources[index].id
        const delta = result.value.nodes.length - (nodesBySource.get(sourceId)?.length ?? 0)
        if ((delta > 0) !== growing) continue
        if (catalogSize + delta > MAX_NODES) reads[index] = failure('SUBSCRIPTION_LIMIT')
        else {
          catalogSize += delta
          snapshots.set(sourceId, result.value)
        }
      }
    }
    const saved = snapshots.size === 0
      ? await this.read(expectedRevision, signal)
      : await this.commit(expectedRevision, signal, (state) => withSnapshots(state, nodesBySource, snapshots))
    if (!saved.ok) return saved
    return { ok: true, value: {
      state: toManagerStateDto(saved.value),
      results: sources.map((source, index) => {
        const result = reads[index]
        return result.ok ? { id: source.id, ok: true, error: null } : { id: source.id, ok: false, error: result.error }
      }),
    } }
  }

  private async read(expectedRevision: number, signal: AbortSignal): Promise<ApiResult<AppState>> {
    if (signal.aborted) return failure('CANCELLED')
    const state = await this.repository.read()
    if (signal.aborted) return failure('CANCELLED')
    return state.revision === expectedRevision ? { ok: true, value: state } : failure('REVISION_CONFLICT', 'validation', true)
  }

  private async commit(expectedRevision: number, signal: AbortSignal, change: (state: AppState) => AppState): Promise<ApiResult<AppState>> {
    if (signal.aborted) return failure('CANCELLED')
    let cancelled = false
    const committed = await this.repository.mutate(expectedRevision, (current) => {
      if (signal.aborted) {
        cancelled = true
        // The serialized repository does not save when its mutation callback throws.
        throw new Error('Subscription write cancelled before commit')
      }
      return change(current)
    })
    return cancelled ? failure('CANCELLED') : committed
  }

  private async downloadSources(initial: AppState, sources: readonly SourceDetails[], signal: AbortSignal): Promise<ApiResult<Download[]>> {
    if (signal.aborted) return failure('CANCELLED')
    if (!sources.length) return { ok: true, value: [] }
    const configured = initial.subscriptionRoute
    const parsed = SubscriptionRouteSchema.safeParse(configured === undefined ? { mode: 'direct' } : configured)
    if (!parsed.success) return failure('SUBSCRIPTION_PROXY')
    const route = parsed.data
    const downloads: Download[] = []
    const pending: number[] = []
    for (const [index, { url }] of sources.entries()) {
      if (route.mode === 'node') {
        // Reject invalid targets before starting a core, without discarding valid peers.
        // DNS resolution and pinning still belong to the loader.
        try { parsePublicTarget(url) }
        catch (error) {
          if (!(error instanceof SubscriptionFailure) || error.code !== 'SUBSCRIPTION_URL') throw error
          downloads[index] = failure('SUBSCRIPTION_URL')
          continue
        }
      }
      pending.push(index)
    }

    const read = async (active: AbortSignal, proxy?: SubscriptionProxy): Promise<ApiResult<Download[]>> => {
      let next = 0
      const fetchNext = async () => {
        while (!active.aborted && next < pending.length) {
          const index = pending[next++]
          downloads[index] = await this.download(sources[index].url, active, proxy)
        }
      }
      await Promise.all(Array.from({ length: Math.min(MAX_IN_FLIGHT, pending.length) }, fetchNext))
      if (active.aborted || downloads.some(result => !result.ok && result.error.code === 'CANCELLED')) return failure('CANCELLED')
      return { ok: true, value: downloads }
    }

    if (route.mode === 'direct') return read(signal)
    if (route.mode === 'local') return read(signal, { protocol: route.protocol, port: route.port })
    if (!pending.length) return { ok: true, value: downloads }
    if (!this.withSubscriptionNode || !createNodeSupport(initial)(route.nodeId)) return failure('SUBSCRIPTION_NODE')

    // Do not race this operation against the window signal: its result also
    // proves cleanup. Reconciliation and persistence happen only afterward.
    const result = await this.withSubscriptionNode({ nodeId: route.nodeId, expectedRevision: initial.revision, signal }, async (port, active) => {
      if (!PortSchema.safeParse(port).success) return failure('SUBSCRIPTION_NODE')
      return read(active, { protocol: 'http', port })
    })
    if (!result.ok) return result
    if (!result.value.ok) return result.value
    return signal.aborted ? failure('CANCELLED') : result.value
  }

  private async download(url: string, signal: AbortSignal, proxy?: SubscriptionProxy): Promise<Download> {
    if (signal.aborted) return failure('CANCELLED')
    let loaded: Awaited<ReturnType<SubscriptionLoader>>
    try {
      loaded = await (proxy === undefined ? this.loader(url, signal) : this.loader(url, signal, proxy))
    } catch {
      return signal.aborted ? failure('CANCELLED') : failure('SUBSCRIPTION_FETCH', 'subscription', true)
    }
    if (signal.aborted) return failure('CANCELLED')
    if (!loaded.ok) {
      const { code, retryable } = loaded.error
      switch (code) {
        case 'CANCELLED': case 'SUBSCRIPTION_URL': case 'SUBSCRIPTION_FETCH': case 'SUBSCRIPTION_FORMAT': case 'SUBSCRIPTION_LIMIT':
        case 'SUBSCRIPTION_EMPTY': case 'SUBSCRIPTION_HTML': case 'SUBSCRIPTION_PROVIDER': case 'SUBSCRIPTION_AUTH':
        case 'SUBSCRIPTION_PROXY': case 'SUBSCRIPTION_NODE':
          return failure(code, 'subscription', retryable === true)
        default: return failure('SUBSCRIPTION_FETCH', 'subscription', true)
      }
    }
    return { ok: true, value: { payload: loaded.value, lastReadAt: new Date().toISOString() } }
  }
}
