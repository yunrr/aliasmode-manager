import { randomInt, randomUUID } from 'node:crypto'
import type { AppState } from '../../shared/state.js'
import { compileStandalone } from './compiler.js'
import type { OwnedCore, PingHost, TrustedCore } from './windows.js'

const FIRST_PORT = 49_152
const LAST_PORT = 65_535
const PORT_ATTEMPTS = 3

type Fault = 'core' | 'occupied' | 'startup' | 'supervision' | 'cleanup' | 'deadline'
export class IsolatedCoreFailure extends Error {
  constructor(readonly fault: Fault) { super(fault) }
}

export function createCoreBudget(lifetime: AbortSignal, ms: number) {
  const deadlineAt = performance.now() + ms
  const deadline = new AbortController()
  const signal = AbortSignal.any([lifetime, deadline.signal])
  const expire = () => deadline.abort(new IsolatedCoreFailure('deadline'))
  const timer = setTimeout(expire, ms)
  return {
    signal,
    check: () => {
      // An I/O continuation can run after the deadline but before the timer.
      if (performance.now() >= deadlineAt) expire()
      signal.throwIfAborted()
    },
    clear: () => clearTimeout(timer),
  }
}

type CoreBudget = ReturnType<typeof createCoreBudget>

type LaunchOptions = {
  core: TrustedCore
  nodeIds: readonly string[]
  activePorts: readonly number[]
  readCurrent: (signal: AbortSignal) => Promise<AppState>
  checkConfig?: boolean
}

// Fence reads, dialogs and use callbacks that hold no persistent authority.
// Config check, launch, save and stop must settle even after cancellation.
export function fenced<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    void Promise.resolve().then(() => {
      signal.throwIfAborted()
      return read()
    }).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

export function retainedHandle(error: unknown): OwnedCore | 'unknown' {
  if (error instanceof Error && 'owned' in error) {
    const owned = error.owned
    if (owned && typeof owned === 'object' && 'alive' in owned && typeof owned.alive === 'function'
      && 'stop' in owned && typeof owned.stop === 'function'
      && 'supervisionLost' in owned && owned.supervisionLost instanceof AbortSignal) return owned as OwnedCore
  }
  return 'unknown'
}

function exitProven(owned: OwnedCore): boolean {
  try { return !owned.alive() }
  catch { return false }
}

export async function releaseOwnedCore(owned: OwnedCore): Promise<boolean> {
  if (exitProven(owned)) return true
  try { await owned.stop() }
  catch { /* only independent exit evidence can clear ownership */ }
  return exitProven(owned)
}

function temporaryPorts(count: number, excluded: Set<number>): number[] {
  const ports: number[] = []
  for (let index = 0; index < count; index++) {
    const first = randomInt(FIRST_PORT, LAST_PORT + 1)
    let port = first
    while (excluded.has(port)) {
      port = port === LAST_PORT ? FIRST_PORT : port + 1
      if (port === first) throw new IsolatedCoreFailure('occupied')
    }
    excluded.add(port)
    ports.push(port)
  }
  return ports
}

/** Ping and subscription downloads share one temporary ownership slot under the controller's exclusive/quit barrier. */
export function createIsolatedCore(host: PingHost) {
  let retained: OwnedCore | 'unknown' | null = null

  function cleanupPending(): boolean {
    if (retained && retained !== 'unknown' && exitProven(retained)) retained = null
    return retained !== null
  }

  async function retryCleanup(): Promise<boolean> {
    if (!cleanupPending() || retained === null) return true
    if (retained === 'unknown' || !await releaseOwnedCore(retained)) return false
    retained = null
    return true
  }

  function startupFault(error: unknown, signal: AbortSignal, phase: 'check' | 'launch'): IsolatedCoreFailure {
    const issue = error instanceof Error ? error.message : null
    if (issue === 'stopFailed') {
      retained = retainedHandle(error)
      return new IsolatedCoreFailure('cleanup')
    }
    signal.throwIfAborted()
    if (issue === 'coreChanged' || issue === 'invalidCore') return new IsolatedCoreFailure('core')
    return new IsolatedCoreFailure(phase === 'launch' && issue === 'occupied' ? 'occupied' : 'startup')
  }

  async function start(options: LaunchOptions, budget: CoreBudget) {
    const { signal } = budget
    const excluded = new Set(options.activePorts)
    for (let attempt = 0; attempt < PORT_ATTEMPTS; attempt++) {
      budget.check()
      const current = await options.readCurrent(signal)
      budget.check()
      for (const { port } of current.portBindings) excluded.add(port)
      const ports = temporaryPorts(options.nodeIds.length, excluded)
      const portBindings = options.nodeIds.map((nodeId, index) => ({ id: randomUUID(), nodeId, port: ports[index], label: '' }))
      const compiled = compileStandalone({ ...current, portBindings })
      if (!compiled.ok) throw new IsolatedCoreFailure('startup')
      if (options.checkConfig && host.checkPingConfig) {
        budget.check()
        // Only a conclusive check has proven its temporary owner released.
        let verdict: unknown
        try { verdict = await host.checkPingConfig(options.core, compiled.plan, signal) }
        catch (error) { throw startupFault(error, signal, 'check') }
        budget.check()
        if (verdict === 'rejected') return 'rejected' as const
        if (verdict !== 'valid') throw new IsolatedCoreFailure('startup')
        await options.readCurrent(signal)
      }
      budget.check()
      try {
        // CoreHost pins/rechecks the trusted image and verifies listener ownership.
        const handle = await host.launch(options.core, compiled.plan, signal)
        return { handle, ports }
      } catch (error) {
        const fault = startupFault(error, signal, 'launch')
        if (fault.fault !== 'occupied') throw fault
      }
    }
    budget.check()
    throw new IsolatedCoreFailure('occupied')
  }

  async function run<T>(
    options: LaunchOptions, budget: CoreBudget, use: (ports: number[], signal: AbortSignal) => Promise<T>,
  ): Promise<{ started: true; value: T } | { started: false }> {
    if (cleanupPending()) throw new IsolatedCoreFailure('cleanup')
    // Do not race check or launch with cancellation: either may still own a core.
    const started = await start(options, budget)
    if (started === 'rejected') return { started: false }
    const { handle, ports } = started
    const lost = handle.supervisionLost
    const lease = new AbortController()
    const supervised = AbortSignal.any([budget.signal, lost, lease.signal])
    const requireSupervision = () => {
      budget.check()
      if (lost.aborted || !handle.alive()) throw new IsolatedCoreFailure('supervision')
    }
    const consume = async () => {
      requireSupervision()
      await options.readCurrent(supervised)
      const value = await fenced(supervised, () => {
        requireSupervision()
        return use(ports, supervised)
      })
      requireSupervision()
      return value
    }
    const outcome = await consume().then(
      value => ({ ok: true, value }) as const,
      (error: unknown) => ({ ok: false, error }) as const,
    )
    // The normal stop itself ends supervision. Prove the observations before
    // requesting it, and publish the result only once exit is proven.
    const lostDuringUse = lost.aborted || exitProven(handle)
    lease.abort()
    if (!await releaseOwnedCore(handle)) {
      retained = handle
      throw new IsolatedCoreFailure('cleanup')
    }
    budget.check()
    if (lostDuringUse) throw new IsolatedCoreFailure('supervision')
    if (!outcome.ok) throw outcome.error
    return { started: true, value: outcome.value }
  }

  return { run, cleanupPending, retryCleanup }
}

export type IsolatedCore = ReturnType<typeof createIsolatedCore>
