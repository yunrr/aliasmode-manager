import type { NodePingBatchDto, NodePingResultDto } from '../../shared/contracts.js'
import type { AppState } from '../../shared/state.js'
import { createNodeSupport } from './compiler.js'
import { createCoreBudget, type IsolatedCore } from './isolated-core.js'
import { probeProxyDelay, type ProbeReply } from './ping-probe.js'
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
  confirm: (count: number, signal: AbortSignal) => Promise<boolean>
}

export class PingFailure extends Error {
  constructor(readonly fault: 'cancelled' | 'stale') { super(fault) }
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

async function probePorts(ports: number[], signal: AbortSignal, checkBudget: () => void): Promise<ProbeReply[]> {
  let cursor = 0
  const replies: ProbeReply[] = []
  const worker = async () => {
    while (!signal.aborted && cursor < ports.length) {
      checkBudget()
      const index = cursor++
      const reply = await probeProxyDelay(ports[index], signal)
        .catch((): ProbeReply => ({ status: 'failed', delayMs: null }))
      if (!signal.aborted) replies[index] = reply
    }
  }
  await Promise.all(Array.from({ length: Math.min(ports.length, MAX_PROBES) }, worker))
  signal.throwIfAborted()
  return replies
}

/** Called under the controller's exclusive operation, with its shared quit barrier. */
export function createStandalonePing(isolated: IsolatedCore) {
  async function measure(chunk: Target[], options: PingOptions, budget: BatchBudget): Promise<ProbeReply[]> {
    const result = await isolated.run({
      core: options.core, nodeIds: chunk.map(({ nodeId }) => nodeId), activePorts: options.activePorts,
      checkConfig: true, readCurrent: signal => readCurrent(options, chunk, budget, signal),
    }, budget, (ports, signal) => probePorts(ports, signal, budget.check))
    if (result.started) return result.value
    budget.check()
    if (chunk.length === 1) return [{ status: 'failed', delayMs: null }]
    // Each child is strictly smaller (initially at most CHUNK_SIZE). Finish
    // the left child and its cleanup before checking or running the right.
    const middle = Math.floor(chunk.length / 2)
    const left = await measure(chunk.slice(0, middle), options, budget)
    const right = await measure(chunk.slice(middle), options, budget)
    return [...left, ...right]
  }

  return async function run(options: PingOptions): Promise<NodePingBatchDto> {
    const { nodeIds, signal, read, confirm } = options
    const initial = await read(signal)
    signal.throwIfAborted()
    const nodes = new Map(initial.nodes.map(node => [node.id, node]))
    const supported = createNodeSupport(initial)
    const targets: Target[] = []
    const results = nodeIds.map((nodeId, index): NodePingResultDto => {
      const node = nodes.get(nodeId)
      if (!node || node.sourceStatus === 'missing') return { nodeId, status: 'unavailable', delayMs: null }
      if (node.sourceStatus !== 'present' || !supported(nodeId)) return { nodeId, status: 'unverified', delayMs: null }
      targets.push({ nodeId, index })
      return { nodeId, status: 'unavailable', delayMs: null }
    })
    if (!targets.length) return { results }
    if (await confirm(targets.length, signal) !== true) throw new PingFailure('cancelled')
    signal.throwIfAborted()

    // One budget after consent, including all config checks and subchunks.
    // Expiry still cannot grant permission to forget a temporary owner.
    const budget = createCoreBudget(signal, TOTAL_MS)
    try {
      for (let offset = 0; offset < targets.length; offset += CHUNK_SIZE) {
        const chunk = targets.slice(offset, offset + CHUNK_SIZE)
        const replies = await measure(chunk, options, budget)
        budget.check()
        for (const [i, { index, nodeId }] of chunk.entries()) results[index] = { nodeId, ...replies[i] }
      }
      await readCurrent(options, targets, budget)
      budget.check()
      return { results }
    } finally { budget.clear() }
  }
}
