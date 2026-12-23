import { isDeepStrictEqual } from 'node:util'
import { MAX_NODES_PER_SOURCE } from '../../shared/contracts.js'
import { AppStateSchema, createInitialAppState, type NodeRecord, type SourceRecord } from '../../shared/state.js'
import { createFixedChains } from '../standalone/fixed-chain.js'
import { nodeIdentity } from './identity.js'

export interface SubscriptionSnapshot { source: SourceRecord; nodes: NodeRecord[] }

export function preservesBoundChains(before: SubscriptionSnapshot, after: SubscriptionSnapshot, boundNodeIds: ReadonlySet<string>): boolean {
  const targets = before.nodes.filter(({ id }) => boundNodeIds.has(id))
  if (targets.length === 0) return true

  // A skipped candidate has no trustworthy identity. Only allow a partial snapshot
  // when both views prove the same usable outbound and exact same-source dialer chain.
  const resolve = ({ source, nodes }: SubscriptionSnapshot) => createFixedChains({ ...createInitialAppState(), sources: [source], nodes })
  const previous = resolve(before)
  const next = resolve(after)
  return targets.every(({ id }) => {
    const oldChain = previous(id)
    const newChain = next(id)
    return typeof oldChain !== 'string' && typeof newChain !== 'string' && isDeepStrictEqual(oldChain.proxy, newChain.proxy)
  })
}

type Reconciliation = SubscriptionSnapshot | 'SUBSCRIPTION_FORMAT' | 'SUBSCRIPTION_LIMIT'

/** Reconcile one successful import independently of the rest of the catalog. */
export function reconcileSubscription(
  source: SourceRecord,
  proxies: Record<string, unknown>[],
  previous: readonly NodeRecord[],
  boundNodeIds: ReadonlySet<string>,
): Reconciliation {
  if (!Array.isArray(proxies) || proxies.length === 0) return 'SUBSCRIPTION_FORMAT'
  if (proxies.length > MAX_NODES_PER_SOURCE) return 'SUBSCRIPTION_LIMIT'

  const oldByName = new Map(previous.map((node) => [node.name, node]))
  const incoming = new Map<string, Record<string, unknown> | null>()
  for (const raw of proxies) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'SUBSCRIPTION_FORMAT'
    const name: unknown = Object.getOwnPropertyDescriptor(raw, 'name')?.value
    const type: unknown = Object.getOwnPropertyDescriptor(raw, 'type')?.value
    if (typeof name !== 'string' || name.trim().length === 0 || name.length > 1024 ||
      typeof type !== 'string' || type.trim().length === 0 || type.length > 128) return 'SUBSCRIPTION_FORMAT'
    // Never choose a representative configuration when the exact name is ambiguous.
    incoming.set(name, incoming.has(name) ? null : raw)
  }
  const nodes: NodeRecord[] = []
  for (const [name, rawMapping] of incoming) {
    nodes.push({
      id: oldByName.get(name)?.id ?? nodeIdentity(source.id, name), sourceId: source.id, name,
      rawMapping: rawMapping ?? {}, sourceStatus: rawMapping === null ? 'ambiguous' : 'present',
    })
  }
  for (const node of previous) {
    if (!incoming.has(node.name) && boundNodeIds.has(node.id)) nodes.push({ ...node, sourceStatus: 'missing' })
  }
  // Retained missing rows count towards the repository's limits too; never drop a binding to fit.
  if (nodes.length > MAX_NODES_PER_SOURCE) return 'SUBSCRIPTION_LIMIT'
  const snapshot = AppStateSchema.safeParse({ ...createInitialAppState(), sources: [source], nodes })
  if (!snapshot.success) return 'SUBSCRIPTION_FORMAT'
  const validatedSource = snapshot.data.sources[0]
  if (proxies.length + (validatedSource.skippedCount ?? 0) > MAX_NODES_PER_SOURCE) return 'SUBSCRIPTION_LIMIT'
  return { source: validatedSource, nodes: snapshot.data.nodes }
}
