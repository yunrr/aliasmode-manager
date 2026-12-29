import type { NodePingBatchDto, NodePingResultDto } from '../../shared/contracts.js'
import { DEFAULT_PING_URL } from '../../shared/ping-target.js'
import type { AppState } from '../../shared/state.js'
import { createNodeSupport } from './compiler.js'
import { createCoreBudget, type IsolatedCore } from './isolated-core.js'
import { probeProxyDelay, type ProbeReply } from './ping-probe.js'
import { resolvePingTarget, type ResolvedPingTarget } from './ping-target.js'
import type { TrustedCore } from './windows.js'

const CHUNK_SIZE = 64
const MAX_PROBES = 8
const TOTAL_MS = 90_000

type Target = { nodeId: string; index: number }
type PingOptions = {
  core: TrustedCore
  nodeIds: string[]
  activePorts: readonly number[]
  signal: AbortSignal
  read: (signal: AbortSignal) => Promise<AppState>
  onResult?: (result: NodePingResultDto) => void
}

export class PingFailure extends Error {
  constructor(readonly fault: 'stale') { super(fault) }
}

type BatchBudget = ReturnType<typeof createCoreBudget>

async function readCurrent(options: PingOptions, targets: Target[], budget: BatchBudget, signal = budget.signal) {
  budget.check()
  const current = await options.read(signal)
  budget.check()
  const remaining = new Set(targets.map(({ nodeId }) => nodeId))
  for (const node of current.nodes) {
    if (node.sourceStatus === 'present') remaining.delete(node.id)
    if (!remaining.size) return current
  }
  throw new PingFailure('stale')
}

async function probePorts(
  ports: number[], signal: AbortSignal, destination: ResolvedPingTarget, checkBudget: () => void,
  onReply?: (index: number, reply: ProbeReply) => void,
): Promise<ProbeReply[]> {
  let cursor = 0
  const replies: ProbeReply[] = []
  const worker = async () => {
    while (!signal.aborted && cursor < ports.length) {
      checkBudget()
      const index = cursor++
      const reply = await probeProxyDelay(ports[index], signal, destination)
        .catch((): ProbeReply => ({ status: 'failed', delayMs: null }))
      if (signal.aborted) return
      replies[index] = reply
      if (onReply) {
        checkBudget()
        onReply(index, reply)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(ports.length, MAX_PROBES) }, worker))
  signal.throwIfAborted()
  return replies
}

/** Called under the controller's exclusive operation, with its shared quit barrier. */
export function createStandalonePing(isolated: IsolatedCore) {
  async function measure(
    chunk: Target[], options: PingOptions, budget: BatchBudget, destination: ResolvedPingTarget,
    publish?: PingOptions['onResult'],
  ): Promise<ProbeReply[]> {
    const result = await isolated.run({
      core: options.core, nodeIds: chunk.map(({ nodeId }) => nodeId), activePorts: options.activePorts,
      checkConfig: true, readCurrent: signal => readCurrent(options, chunk, budget, signal),
    }, budget, (ports, signal) => probePorts(ports, signal, destination, budget.check, publish && ((index, reply) => {
      publish({ nodeId: chunk[index].nodeId, ...reply })
    })))
    if (result.started) return result.value
    budget.check()
    if (chunk.length === 1) {
      const reply = { status: 'failed', delayMs: null } as const
      publish?.({ nodeId: chunk[0].nodeId, ...reply })
      return [reply]
    }
    // Each child is strictly smaller (initially at most CHUNK_SIZE). Finish
    // the left child and its cleanup before checking or running the right.
    const middle = Math.floor(chunk.length / 2)
    const left = await measure(chunk.slice(0, middle), options, budget, destination, publish)
    const right = await measure(chunk.slice(middle), options, budget, destination, publish)
    return [...left, ...right]
  }

  return async function run(options: PingOptions): Promise<NodePingBatchDto> {
    const { nodeIds, signal, read, onResult } = options
    // Progress is provisional; only the final result proves cleanup and revision.
    const publish = typeof onResult === 'function' ? (result: NodePingResultDto) => {
      if (signal.aborted) return
      try { void Promise.resolve(onResult({ ...result })).catch(() => { /* Observer only. */ }) }
      catch { /* Observer failure cannot change measurements or cleanup. */ }
    } : undefined
    const initial = await read(signal)
    signal.throwIfAborted()
    const nodes = new Map(initial.nodes.map(node => [node.id, node]))
    const supported = createNodeSupport(initial)
    const targets: Target[] = []
    const results = nodeIds.map((nodeId, index): NodePingResultDto => {
      const node = nodes.get(nodeId)
      if (!node || node.sourceStatus === 'missing') {
        const result = { nodeId, status: 'unavailable', delayMs: null } as const
        publish?.(result)
        return result
      }
      if (node.sourceStatus !== 'present' || !supported(nodeId)) {
        const result = { nodeId, status: 'unverified', delayMs: null } as const
        publish?.(result)
        return result
      }
      targets.push({ nodeId, index })
      return { nodeId, status: 'unavailable', delayMs: null }
    })
    if (!targets.length) return { results }

    // One budget for all config checks and subchunks.
    // Expiry still cannot grant permission to forget a temporary owner.
    const budget = createCoreBudget(signal, TOTAL_MS)
    try {
      // Resolve and pin once for the entire batch, including configuration splits.
      const destination = await resolvePingTarget(initial.pingUrl ?? DEFAULT_PING_URL, budget.signal)
      budget.check()
      for (let offset = 0; offset < targets.length; offset += CHUNK_SIZE) {
        const chunk = targets.slice(offset, offset + CHUNK_SIZE)
        const replies = await measure(chunk, options, budget, destination, publish)
        budget.check()
        for (const [i, { index, nodeId }] of chunk.entries()) results[index] = { nodeId, ...replies[i] }
      }
      await readCurrent(options, targets, budget)
      budget.check()
      return { results }
    } finally { budget.clear() }
  }
}
