import { ManagerApiSchemas, RevisionSchema, safeError, StandaloneCommandSchema, UUIDSchema, type ApiResult, type BindingMutationDto, type ManagerApi, type NodePingBatchDto, type SafeError, type StandaloneStatus } from '../../shared/contracts.js'
import type { AppState } from '../../shared/state.js'
import type { AtomicEncryptedStore } from '../storage/atomic-encrypted-store.js'
import type { StateRepository } from '../storage/state-repository.js'
import { compileStandalone, createNodeSupport, type StandalonePlan } from './compiler.js'
import { createCoreBudget, createIsolatedCore, fenced, IsolatedCoreFailure, releaseOwnedCore, retainedHandle } from './isolated-core.js'
import { createStandalonePing, PingFailure } from './ping.js'
import { StandalonePreferencesSchema, type StandalonePreferences } from './preferences.js'
import type { CoreHost, OwnedCore, TrustedCore } from './windows.js'

type Issue = NonNullable<StandaloneStatus['issue']>
type StatusResult = ApiResult<StandaloneStatus>
type ApplyReceipt = NonNullable<BindingMutationDto['bindingApply']>
export type ApplyBindingChanges = (expectedRevision: number, lifetime: AbortSignal) => Promise<ApplyReceipt>
type PingResult = ApiResult<NodePingBatchDto>
type Owner = { handle: OwnedCore; ports: number[] }
type Ownership = Owner | 'unknown' | null

type SubscriptionNodeRequest = { nodeId: string; expectedRevision: number; signal: AbortSignal }
type SubscriptionNodeUse<T> = (port: number, signal: AbortSignal) => Promise<T>
export type WithSubscriptionNode = <T>(request: SubscriptionNodeRequest, use: SubscriptionNodeUse<T>) => Promise<ApiResult<T>>

// Allows a full 100-source batch (four 20-second downloads at a time) and startup/cleanup within one budget.
const SUBSCRIPTION_NODE_MS = 10 * 60_000

interface ControllerOptions {
  repository: Pick<StateRepository, 'read'>
  store: Pick<AtomicEncryptedStore<StandalonePreferences>, 'load' | 'save'>
  host: CoreHost
  pickCore: () => Promise<string | null>
  confirmTrust: (core: TrustedCore) => Promise<boolean>
  setTray: (enabled: boolean) => boolean
  onTrayRestoreSettled?: () => void
  confirmSubscriptionNode?: () => Promise<boolean>
  getWindowSignal?: () => AbortSignal | undefined
}

type Refusal = 'INVALID_REQUEST' | 'BUSY' | 'NOT_READY' | 'REVISION_CONFLICT' | 'APPROVAL_UNAVAILABLE' | 'INTERNAL_ERROR'
const denied = (code: Refusal): ApiResult<never> => ({
  ok: false, error: safeError(code, 'standalone', '', code !== 'INVALID_REQUEST'),
})
const deniedSubscriptionNode = (code: Refusal | 'SUBSCRIPTION_NODE' | 'CANCELLED'): ApiResult<never> => ({
  ok: false, error: safeError(code, 'subscription', '', code !== 'INVALID_REQUEST'),
})

const pingErrors = {
  invalid: 'INVALID_REQUEST',
  busy: 'BUSY',
  notReady: 'NOT_READY',
  storage: 'NOT_READY',
  cancelled: 'CANCELLED',
  stale: 'REVISION_CONFLICT',
  core: 'CORE_SEMANTICS_UNVERIFIED',
  occupied: 'PORT_CONFLICT',
  startup: 'PING_FAILED',
  supervision: 'PING_FAILED',
  cleanup: 'PING_FAILED',
  deadline: 'PING_FAILED',
} as const satisfies Record<string, SafeError['code']>

function deniedPing(reason: keyof typeof pingErrors): PingResult {
  return { ok: false, error: safeError(pingErrors[reason], 'ping', '', reason !== 'invalid') }
}

class Blocked extends Error {
  constructor(readonly code: Refusal) { super(code) }
}
class StorageUnavailable extends Error {}

function launchIssue(error: unknown): Issue {
  const code = error instanceof Error ? error.message : null
  switch (code) {
    case 'invalidCore': case 'coreChanged': case 'occupied': case 'verifyFailed': case 'stopFailed': return code
    default: return 'launchFailed'
  }
}

export function createStandaloneController(options: ControllerOptions): Pick<ManagerApi, 'getStandalone' | 'manageStandalone' | 'pingNodes'> & {
  boot(): Promise<void>; shutdown(): Promise<void>; withSubscriptionNode: WithSubscriptionNode
  applyBindingChanges: ApplyBindingChanges
} {
  const { repository, store, host, pickCore, confirmTrust, setTray, confirmSubscriptionNode, getWindowSignal } = options
  const isolated = createIsolatedCore(host)
  const ping = createStandalonePing(isolated)
  let preferences: StandalonePreferences | undefined
  let phase: StandaloneStatus['phase'] = 'unconfigured'
  let issue: Issue | null = null
  let trayEnabled = false
  let trayIssue: 'tray' | 'storage' | null = null
  let owner: Ownership = null
  const statusOwnerWatchers = new Set<(next: Ownership) => void>()
  let appliedFingerprint: string | null = null
  let manuallyStopped = false
  let operation: { cancel: AbortController; settled: Promise<void> } | undefined
  let bootWork: Promise<void> | undefined
  let quitWork: Promise<void> | undefined
  let exiting = false

  function update(next: StandaloneStatus['phase'], reason: Issue | null = null) {
    phase = next
    issue = reason
  }

  function reportIssue(reason: Issue) {
    // Do not hide an unresolved owner behind a later picker or verification error.
    if (owner && issue === 'stopFailed') return
    update(reason === 'empty' ? 'idle' : 'error', reason)
  }

  function setOwner(next: Ownership) {
    owner = next
    for (const watch of statusOwnerWatchers) watch(next)
  }

  function watchStatusOwner(initial: Owner | null) {
    const lifetime = new AbortController()
    let watched: Owner | null = null
    const follow = (next: Ownership) => {
      if (next === 'unknown' || (watched && watched !== next)) {
        lifetime.abort()
        return
      }
      // A read started in the ownership gap follows the next handle as soon as it is adopted.
      if (next && !watched) {
        watched = next
        const lost = next.handle.supervisionLost
        if (lost.aborted) lifetime.abort()
        else lost.addEventListener('abort', () => lifetime.abort(), { once: true, signal: lifetime.signal })
      }
    }
    follow(initial)
    statusOwnerWatchers.add(follow)
    return {
      signal: lifetime.signal,
      dispose() {
        statusOwnerWatchers.delete(follow)
        lifetime.abort()
      },
    }
  }

  function observeOwner(): Owner | null {
    if (!owner || owner === 'unknown') return null
    if (!owner.handle.alive()) {
      setOwner(null)
      update('error', 'exited')
      return null
    }
    if (owner.handle.supervisionLost.aborted) {
      // Do not publish unverified ports. Keep the handle and the existing stop action.
      update('error', 'stopFailed')
      return null
    }
    return owner
  }

  async function sampleStatus(signal?: AbortSignal, actionIssue?: Issue): Promise<StatusResult> {
    const supervised = observeOwner()
    if (!preferences && issue !== 'storage') return denied('NOT_READY')
    signal?.throwIfAborted()
    const baseline = appliedFingerprint
    if (!supervised && (issue === 'stopFailed' || issue === 'exited')) {
      // Withdraw ports even if the queued draft cannot be compared to the last applied one.
      return snapshot(baseline !== null, actionIssue)
    }
    let pendingChanges = false
    let readIssue: Issue | undefined
    if (baseline !== null) {
      const watch = watchStatusOwner(supervised)
      const readSignal = signal ? AbortSignal.any([signal, watch.signal]) : watch.signal
      try {
        const state = await fenced(readSignal, () => repository.read())
        const compiled = compileStandalone(state)
        pendingChanges = !compiled.ok || compiled.plan.fingerprint !== baseline
      } catch {
        signal?.throwIfAborted()
        // Losing the ownership observation invalidates the sample, not the repository.
        if (!watch.signal.aborted) readIssue = 'storage'
        pendingChanges = true
      } finally { watch.dispose() }
      // A newer command may have changed the baseline while this read was in flight.
      if (baseline !== appliedFingerprint) pendingChanges = appliedFingerprint !== null
    }
    signal?.throwIfAborted()
    return snapshot(pendingChanges, actionIssue ?? readIssue)
  }

  function snapshot(pendingChanges: boolean, actionIssue?: Issue): StatusResult {
    const supervised = observeOwner()
    const cleanupPending = isolated.cleanupPending()
    return { ok: true, value: {
      configured: !!preferences?.core,
      closeToTray: trayEnabled,
      phase: cleanupPending && !supervised?.ports.length ? 'error' : phase,
      ports: supervised ? [...supervised.ports] : [],
      pendingChanges,
      issue: cleanupPending || issue === 'stopFailed' ? 'stopFailed' : actionIssue ?? (issue === 'empty' ? trayIssue ?? issue : issue ?? trayIssue),
    } }
  }

  function exclusive<T>(effect: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const cancel = new AbortController()
    const result = Promise.resolve().then(() => effect(cancel.signal)).finally(() => { operation = undefined })
    operation = { cancel, settled: result.then(() => undefined, () => undefined) }
    return result
  }

  async function authorized(signal: AbortSignal, expectedRevision?: number): Promise<AppState> {
    let state: AppState
    try { state = await fenced(signal, () => repository.read()) }
    catch { signal.throwIfAborted(); throw new StorageUnavailable() }
    signal.throwIfAborted()
    if (expectedRevision !== undefined && state.revision !== expectedRevision) throw new Blocked('REVISION_CONFLICT')
    return state
  }

  async function inspect(path: string, signal: AbortSignal, previouslyTrusted?: TrustedCore): Promise<TrustedCore | null> {
    try {
      const verified = await fenced(signal, () => host.inspect(path))
      signal.throwIfAborted()
      if (previouslyTrusted && (verified.path !== previouslyTrusted.path || verified.sha256 !== previouslyTrusted.sha256)) {
        reportIssue('coreChanged')
        return null
      }
      return verified
    } catch (error) {
      signal.throwIfAborted()
      reportIssue(error instanceof Error && error.message === 'coreChanged' ? 'coreChanged' : 'invalidCore')
      return null
    }
  }

  async function stopOwner(): Promise<boolean> {
    const active = owner
    if (active === null) return true
    if (active !== 'unknown' && await releaseOwnedCore(active.handle)) {
      setOwner(null)
      update(preferences?.core ? 'stopped' : 'unconfigured')
      return true
    }
    update('error', 'stopFailed')
    return false
  }

  async function launch(core: TrustedCore, plan: StandalonePlan, revision: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    update('starting')
    const ports = [...plan.ports]
    let handle: OwnedCore
    try { handle = await host.launch(core, plan, signal) }
    catch (error) {
      const reason = launchIssue(error)
      if (reason === 'stopFailed') {
        const retained = retainedHandle(error)
        setOwner(retained === 'unknown' ? retained : { handle: retained, ports: [] })
        update('error', 'stopFailed')
      } else {
        signal.throwIfAborted()
        reportIssue(reason)
      }
      return
    }
    // Adopt the cleanup handle even when a late result is no longer publishable.
    const acquired: Owner = { handle, ports: [] }
    setOwner(acquired)
    signal.throwIfAborted()
    const supervision = handle.supervisionLost
    try { await authorized(AbortSignal.any([signal, supervision]), revision) }
    catch (error) {
      signal.throwIfAborted() // shut down through the shared owner, not two competing stops
      if (supervision.aborted && error === supervision.reason) { observeOwner(); return }
      if (!await stopOwner()) return
      throw error
    }
    signal.throwIfAborted()
    if (observeOwner() !== acquired) return
    acquired.ports = ports
    appliedFingerprint = plan.fingerprint
    update('running')
  }

  async function save(next: StandalonePreferences, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted()
    try { await store.save(next) }
    catch { return false }
    preferences = next
    return true
  }

  function changeTray(enabled: boolean): boolean {
    try {
      if (setTray(enabled) !== true) return false
      trayEnabled = enabled
      return true
    } catch { return false }
  }

  async function configureTray(enabled: boolean, current: StandalonePreferences, signal: AbortSignal): Promise<Issue | undefined> {
    signal.throwIfAborted()
    const prior = trayEnabled
    if (prior !== enabled && !changeTray(enabled)) return trayIssue = 'tray'
    if (current.closeToTray !== enabled) {
      let saved = false
      try { saved = await save({ ...current, closeToTray: enabled }, signal) }
      finally {
        if (!saved) trayIssue = prior !== trayEnabled && !changeTray(prior) ? 'tray' : 'storage'
      }
      if (!saved) return trayIssue ?? undefined
    }
    trayIssue = null
  }

  async function pick<T>(signal: AbortSignal, dialog: () => Promise<T>): Promise<T> {
    try { return await fenced(signal, dialog) }
    catch { signal.throwIfAborted(); throw new Blocked('APPROVAL_UNAVAILABLE') }
  }

  const boot = (): Promise<void> => {
    if (bootWork) return bootWork
    if (exiting) return Promise.resolve()
    return bootWork = exclusive(async (signal) => {
      try {
        signal.throwIfAborted()
        const stored = await store.load()
        signal.throwIfAborted()
        preferences = stored === null ? { core: null, closeToTray: false } : StandalonePreferencesSchema.parse(stored)
        if (preferences.closeToTray && !changeTray(true)) trayIssue = 'tray'
      } catch {
        if (!signal.aborted) update('error', 'storage')
        return
      } finally {
        // Ordinary close needs the tray outcome, not the result of launching the core.
        options.onTrayRestoreSettled?.()
      }
      if (signal.aborted || !preferences.core) return
      update('idle')
      try {
        const initial = await authorized(signal)
        const compiled = compileStandalone(initial)
        if (!compiled.ok) { reportIssue(compiled.issue); return }
        const core = await inspect(preferences.core.path, signal, preferences.core)
        if (!core) return
        await authorized(signal, initial.revision)
        await launch(core, compiled.plan, initial.revision, signal)
      } catch (error) {
        if (!signal.aborted) reportIssue(error instanceof Blocked ? 'busy' : error instanceof StorageUnavailable ? 'storage' : 'launchFailed')
      }
    })
  }

  async function chooseCore(current: StandalonePreferences, revision: number, signal: AbortSignal): Promise<Issue | undefined> {
    await authorized(signal, revision)
    const path = await pick(signal, pickCore)
    if (path === null) return 'cancelled'
    await authorized(signal, revision)
    const selected = await inspect(path, signal)
    if (!selected) return
    if (await pick(signal, () => confirmTrust({ ...selected })) !== true) return 'cancelled'
    await authorized(signal, revision)
    const confirmed = await inspect(selected.path, signal, selected)
    if (!confirmed) return
    await authorized(signal, revision)
    if (!await stopOwner()) return
    await authorized(signal, revision)
    if (!await save({ ...current, core: confirmed }, signal)) { reportIssue('storage'); return }
    manuallyStopped = false
    update('idle')
    const state = await authorized(signal, revision)
    const compiled = compileStandalone(state)
    if (compiled.ok) await launch(confirmed, compiled.plan, revision, signal)
    else {
      if (compiled.issue === 'empty') appliedFingerprint = null
      reportIssue(compiled.issue)
    }
  }

  async function restartCore(core: TrustedCore | null, revision: number, signal: AbortSignal, onlyIfChanged = false): Promise<boolean> {
    if (!core) throw new Blocked('NOT_READY')
    const initial = await authorized(signal, revision)
    const compiled = compileStandalone(initial)
    if (!compiled.ok) {
      if (compiled.issue !== 'empty') { reportIssue(compiled.issue); return false }
      if (!await stopOwner()) return false
      await authorized(signal, revision)
      appliedFingerprint = null
      reportIssue('empty')
      return true
    }
    const checked = await inspect(core.path, signal, core)
    if (!checked) return false
    await authorized(signal, revision)
    if (onlyIfChanged && appliedFingerprint === compiled.plan.fingerprint && observeOwner()?.ports.length && issue !== 'stopFailed') {
      update('running')
      return true
    }
    if (!await stopOwner()) return false
    await authorized(signal, revision)
    await launch(checked, compiled.plan, revision, signal)
    return phase === 'running' && appliedFingerprint === compiled.plan.fingerprint && !!observeOwner()
  }

  const applyBindingChanges: ApplyBindingChanges = async (revision, lifetime) => {
    const failed = (reason: Issue): ApplyReceipt => ({ outcome: 'failed', issue: reason })
    if (!RevisionSchema.safeParse(revision).success) return failed('invalid')
    if (exiting || lifetime.aborted) return failed('cancelled')
    if (operation) return failed('busy')
    if (!preferences) return failed(issue === 'storage' ? 'storage' : 'busy')
    const core = preferences.core
    if (!core) return { outcome: 'unconfigured', issue: null }
    return exclusive(async ownSignal => {
      const signal = AbortSignal.any([lifetime, ownSignal])
      try {
        signal.throwIfAborted()
        observeOwner()
        if (isolated.cleanupPending()) return failed('stopFailed')
        if (manuallyStopped) return owner ? failed('stopFailed') : { outcome: 'stopped', issue: null }
        const applied = await restartCore(core, revision, signal, true)
        signal.throwIfAborted()
        return applied ? { outcome: 'applied', issue: null } : failed(issue ?? 'launchFailed')
      } catch (error) {
        if (signal.aborted) return failed('cancelled')
        if (error instanceof Blocked) return failed('busy')
        if (error instanceof StorageUnavailable) { reportIssue('storage'); return failed(issue ?? 'storage') }
        return failed('launchFailed')
      }
    })
  }

  const manageStandalone: ManagerApi['manageStandalone'] = async (input) => {
    let parsed
    try { parsed = StandaloneCommandSchema.safeParse(input) }
    catch { return denied('INVALID_REQUEST') }
    if (!parsed.success) return denied('INVALID_REQUEST')
    if (exiting) return denied('NOT_READY')
    if (operation) return denied('BUSY')
    if (!preferences) return sampleStatus()
    const current = preferences
    const command = parsed.data
    return exclusive(async (signal) => {
      let actionIssue: Issue | undefined
      try {
        signal.throwIfAborted()
        observeOwner()
        if (isolated.cleanupPending() && command.action !== 'stop' && command.action !== 'setTray') {
          return await sampleStatus(signal)
        }
        switch (command.action) {
          case 'stop': {
            // A failed stop must not let later edits relaunch the core either.
            manuallyStopped = true
            const [, normalStopped] = await Promise.all([isolated.retryCleanup(), stopOwner()])
            if (normalStopped) update(current.core ? 'stopped' : 'unconfigured')
            break
          }
          case 'forgetCore':
            if (await stopOwner()) {
              signal.throwIfAborted()
              if (current.core && !await save({ ...current, core: null }, signal)) reportIssue('storage')
              else { appliedFingerprint = null; update('unconfigured') }
            }
            break
          case 'setTray': {
            const refusal = await configureTray(command.enabled, current, signal)
            const status = await sampleStatus(signal)
            // Explain this refusal without replacing the core issue in later status reads.
            return refusal && status.ok ? { ...status, value: { ...status.value, issue: refusal } } : status
          }
          case 'chooseCore': actionIssue = await chooseCore(current, command.expectedRevision, signal); break
          case 'restart':
            if (await restartCore(current.core, command.expectedRevision, signal)) manuallyStopped = false
            break
        }
        return await sampleStatus(signal, actionIssue)
      } catch (error) {
        if (signal.aborted) return denied('NOT_READY')
        if (error instanceof Blocked) return denied(error.code)
        if (error instanceof StorageUnavailable) { reportIssue('storage'); return snapshot(appliedFingerprint !== null) }
        return denied('INTERNAL_ERROR')
      }
    })
  }

  const pingNodes: ManagerApi['pingNodes'] = async (input, onResult) => {
    let parsed
    try { parsed = ManagerApiSchemas.pingNodes.request.safeParse(input) }
    catch { return deniedPing('invalid') }
    if (!parsed.success) return deniedPing('invalid')
    if (exiting) return deniedPing('notReady')
    if (operation) return deniedPing('busy')
    const core = preferences?.core
    if (!core) return deniedPing('notReady')
    const { expectedRevision, nodeIds } = parsed.data
    return exclusive<PingResult>(async signal => {
      let window: AbortSignal | undefined
      let normalSupervision: AbortSignal | undefined
      try {
        if (isolated.cleanupPending()) return deniedPing('cleanup')
        window = getWindowSignal?.()
        const supervised = observeOwner()
        if (owner && issue === 'stopFailed') return deniedPing('supervision')
        normalSupervision = supervised?.handle.supervisionLost
        const signals = [signal]
        if (window) signals.push(window)
        if (normalSupervision) signals.push(normalSupervision)
        const lifetime = AbortSignal.any(signals)
        lifetime.throwIfAborted()
        const value = await ping({
          core, nodeIds, activePorts: supervised?.ports ?? [], signal: lifetime, onResult,
          read: current => authorized(current, expectedRevision),
        })
        lifetime.throwIfAborted()
        return { ok: true, value }
      } catch (error) {
        if (isolated.cleanupPending()) return deniedPing('cleanup')
        if (signal.aborted || window?.aborted) return deniedPing('cancelled')
        if (normalSupervision?.aborted) return deniedPing('supervision')
        if (error instanceof PingFailure || error instanceof IsolatedCoreFailure) return deniedPing(error.fault)
        if (error instanceof Blocked && error.code === 'REVISION_CONFLICT') return deniedPing('stale')
        if (error instanceof StorageUnavailable) return deniedPing('storage')
        return deniedPing('startup')
      }
    })
  }

  const withSubscriptionNode: WithSubscriptionNode = async <T>(
    { nodeId, expectedRevision, signal: caller }: SubscriptionNodeRequest, use: SubscriptionNodeUse<T>,
  ) => {
    if (!UUIDSchema.safeParse(nodeId).success || !RevisionSchema.safeParse(expectedRevision).success || !(caller instanceof AbortSignal)) {
      return deniedSubscriptionNode('INVALID_REQUEST')
    }
    if (exiting) return deniedSubscriptionNode('NOT_READY')
    if (operation) return deniedSubscriptionNode('BUSY')
    if (caller.aborted) return deniedSubscriptionNode('CANCELLED')
    if (!preferences) return deniedSubscriptionNode('NOT_READY')
    const core = preferences.core
    if (!core) return deniedSubscriptionNode('SUBSCRIPTION_NODE')
    if (!confirmSubscriptionNode) return deniedSubscriptionNode('APPROVAL_UNAVAILABLE')

    return exclusive<ApiResult<T>>(async signal => {
      let window: AbortSignal | undefined
      try {
        if (isolated.cleanupPending()) return deniedSubscriptionNode('SUBSCRIPTION_NODE')
        window = getWindowSignal?.()
        const normal = observeOwner()
        if (owner && issue === 'stopFailed') return deniedSubscriptionNode('SUBSCRIPTION_NODE')
        const signals = [signal, caller]
        if (window) signals.push(window)
        if (normal) signals.push(normal.handle.supervisionLost)
        const lifetime = AbortSignal.any(signals)
        const initial = await authorized(lifetime, expectedRevision)
        if (!createNodeSupport(initial)(nodeId)) return deniedSubscriptionNode('SUBSCRIPTION_NODE')
        if (await pick(lifetime, confirmSubscriptionNode) !== true) return deniedSubscriptionNode('CANCELLED')
        lifetime.throwIfAborted()

        // The catalog callback has no commit authority. Its result can leave
        // this lease only after cleanup and reauthorization at the same revision.
        const readCurrent = async (current: AbortSignal) => {
          const state = await authorized(current, expectedRevision)
          if (!state.nodes.some(node => node.id === nodeId && node.sourceStatus === 'present')) throw new IsolatedCoreFailure('startup')
          return initial
        }
        const budget = createCoreBudget(lifetime, SUBSCRIPTION_NODE_MS)
        try {
          // Ping alone needs a separate config-check process to bisect batch rejection.
          const result = await isolated.run({ core, nodeIds: [nodeId], activePorts: normal?.ports ?? [], readCurrent }, budget,
            ([port], supervised) => use(port, supervised))
          if (!result.started) return deniedSubscriptionNode('SUBSCRIPTION_NODE')
          await readCurrent(budget.signal)
          budget.check()
          return { ok: true, value: result.value }
        } finally { budget.clear() }
      } catch (error) {
        if (isolated.cleanupPending()) return deniedSubscriptionNode('SUBSCRIPTION_NODE')
        if (signal.aborted || caller.aborted || window?.aborted) return deniedSubscriptionNode('CANCELLED')
        if (error instanceof Blocked) return deniedSubscriptionNode(error.code)
        if (error instanceof StorageUnavailable) return deniedSubscriptionNode('NOT_READY')
        return deniedSubscriptionNode('SUBSCRIPTION_NODE')
      }
    })
  }

  function shutdown(): Promise<void> {
    if (quitWork) return quitWork
    exiting = true
    const active = operation
    // Publish the shared flight before notifying abort handlers, which may reenter quit.
    quitWork = Promise.resolve().then(async () => {
      await active?.settled
      const [temporaryStopped, normalStopped] = await Promise.all([isolated.retryCleanup(), stopOwner()])
      if (!temporaryStopped || !normalStopped) throw new Error('stopFailed')
      if (preferences) update(preferences.core ? 'stopped' : 'unconfigured')
    }).catch((error: unknown) => { quitWork = undefined; throw error })
    active?.cancel.abort()
    return quitWork
  }

  return { boot, shutdown, getStandalone: () => sampleStatus(), manageStandalone, pingNodes, withSubscriptionNode, applyBindingChanges }
}
