import { MAX_BINDINGS, MAX_NODES, MAX_NODES_PER_SOURCE, MAX_SOURCES } from '../../../src/shared/contracts.js'
import { createInitialAppState, type AppState, type NodeRecord, type PortBinding, type SourceRecord } from '../../../src/shared/state.js'

const readAt = '2026-12-21T00:00:00.000Z'
const firstPort = 20_000
const password = 'synthetic-performance-only'

function id(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
}

function source(index: number): SourceRecord {
  return {
    id: id(index), subscriptionName: `Synthetic source ${index}`,
    url: `https://source-${index}.example.invalid/synthetic-subscription`, lastReadAt: readAt, groups: [],
  }
}

function node(owner: SourceRecord, index: number, name: string, options: Record<string, unknown> = {}): NodeRecord {
  return {
    id: id(10_000 + index), sourceId: owner.id, name, sourceStatus: 'present',
    rawMapping: { name, type: 'socks5', server: `node-${index}.example.invalid`, port: 1080, ...options },
  }
}

function binding(index: number, target: NodeRecord | null): PortBinding {
  return { id: id(100_000 + index), port: firstPort + index, label: `Synthetic port ${index}`, nodeId: target?.id ?? null }
}

export function createSmallState(): AppState {
  const owner = source(1)
  const exit = node(owner, 1, 'Exit', { password })
  return {
    ...createInitialAppState(), revision: 7, sources: [owner], nodes: [exit],
    // A saved download route can outlive its node. A binding cannot.
    subscriptionRoute: { mode: 'node', nodeId: id(999_999) },
    portBindings: [binding(3, exit), binding(2, null), binding(1, exit)],
  }
}

export function createMixedState(): AppState {
  const primary = source(1)
  const secondary = source(2)
  primary.groups.push({ name: 'Gateway', type: 'select', proxies: ['Relay'] })
  const entry = node(primary, 1, 'Entry', { type: 'trojan', port: 443, password, 'dialer-proxy': 'Gateway' })
  const relay = node(primary, 2, 'Relay', { type: 'http', port: 443, tls: true })
  const sameName = node(secondary, 3, 'Relay', { type: 'ss', cipher: 'aes-128-gcm', password })
  const remote = node(secondary, 4, 'Remote', {
    type: 'vless', port: 443, uuid: id(200_001), tls: true, network: 'ws', 'ws-opts': { path: '/synthetic' },
  })
  const missing = { ...node(secondary, 5, 'Missing'), sourceStatus: 'missing' } as const
  return {
    ...createInitialAppState(), revision: 19, sources: [primary, secondary], nodes: [entry, relay, sameName, remote, missing],
    portBindings: [{ ...binding(3, sameName), group: 'Synthetic group', description: 'Synthetic description' }, binding(1, entry), binding(2, remote)],
  }
}

export function createNearLimitState(): AppState {
  const state = createInitialAppState()
  state.revision = 31
  const sourceCount = MAX_SOURCES - 1
  let nodeCount = MAX_NODES - 1
  for (let index = 1; index <= sourceCount; index++) {
    const owner = source(index)
    state.sources.push(owner)
    // Reserve a node for each remaining source while approaching both limits.
    const count = Math.min(MAX_NODES_PER_SOURCE, nodeCount - (sourceCount - index))
    for (let position = 1; position <= count; position++) {
      state.nodes.push(node(owner, state.nodes.length + 1, `Node ${position}`))
    }
    nodeCount -= count
  }
  for (let index = MAX_BINDINGS - 1; index > 0; index--) {
    state.portBindings.push(binding(index, state.nodes[index - 1]))
  }
  return state
}

export type Damage = 'missing-source' | 'missing-binding-target' | 'duplicate-port' | 'cross-source-dependency'

export function createDamagedState(damage: Damage): AppState {
  const state = createMixedState()
  switch (damage) {
    case 'missing-source':
      state.nodes[0].sourceId = id(999_999)
      break
    case 'missing-binding-target':
      state.portBindings[0].nodeId = id(999_999)
      break
    case 'duplicate-port':
      state.portBindings[0].port = state.portBindings[1].port
      break
    case 'cross-source-dependency':
      // Remote exists in the catalog, but only in the other source.
      state.sources[0].groups[0].proxies = ['Remote']
      break
  }
  return state
}
