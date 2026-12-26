import { getEventListeners } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { createStandaloneController } from '../../../src/main/standalone/controller.js'
import { StandalonePreferencesSchema, type StandalonePreferences } from '../../../src/main/standalone/preferences.js'
import type { CoreHost, OwnedCore, TrustedCore } from '../../../src/main/standalone/windows.js'
import { createInitialAppState, type AppState } from '../../../src/shared/state.js'
import { StandaloneStatusSchema, type ApiResult } from '../../../src/shared/contracts.js'

const trusted = { path: 'C:\\synthetic\\mihomo.exe', sha256: 'a'.repeat(64) }
const replacement = { path: 'C:\\synthetic\\next\\mihomo.exe', sha256: 'b'.repeat(64) }

function fixedBindings(): AppState {
  const state = createInitialAppState()
  const sourceId = '20000000-0000-4000-8000-000000000001'
  const nodeId = '30000000-0000-4000-8000-000000000001'
  state.sources.push({ id: sourceId, subscriptionName: 'Synthetic', url: 'https://fixture.invalid/subscription', lastReadAt: '2026-01-01T00:00:00.000Z', groups: [] })
  state.nodes.push({ id: nodeId, sourceId, name: 'Fixed', rawMapping: { name: 'Fixed', type: 'socks5', server: 'fixture.invalid', port: 1080 }, sourceStatus: 'present' })
  state.portBindings.push({ id: '40000000-0000-4000-8000-000000000001', nodeId, port: 21234, label: 'Fixture' })
  return state
}

function owner() {
  let alive = true
  const supervision = new AbortController()
  const loseSupervision = () => supervision.abort()
  const exit = () => { alive = false; loseSupervision() }
  const handle = { alive: () => alive, stop: vi.fn(async () => exit()), supervisionLost: supervision.signal }
  return { handle, loseSupervision, exit }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function beforeNextTurn<T>(result: Promise<T>): Promise<T | 'still pending'> {
  return Promise.race([result, new Promise<'still pending'>((done) => { setImmediate(() => done('still pending')) })])
}

function fixture(initial: StandalonePreferences | null = null) {
  let persisted = structuredClone(initial)
  const state = fixedBindings()
  const original = owner()
  const repository = { read: vi.fn(async () => structuredClone(state)) }
  const store = {
    load: vi.fn(async () => structuredClone(persisted)),
    save: vi.fn(async (value: StandalonePreferences) => { persisted = structuredClone(value) }),
  }
  const host = {
    inspect: vi.fn<CoreHost['inspect']>(async () => ({ ...trusted })),
    launch: vi.fn<CoreHost['launch']>(async () => original.handle),
  }
  const pickCore = vi.fn<() => Promise<string | null>>(async () => trusted.path)
  const confirmTrust = vi.fn<(core: TrustedCore) => Promise<boolean>>(async () => true)
  const setTray = vi.fn<(enabled: boolean) => boolean>(() => true)
  const options = { repository, store, host, pickCore, confirmTrust, setTray }
  return { controller: createStandaloneController(options), options, state, original, persisted: () => persisted, ...options }
}

function value<T>(result: ApiResult<T>): T {
  if (!result.ok) throw new Error(result.error.code)
  return result.value
}

const choose = { action: 'chooseCore', expectedRevision: 0 } as const
const stop = { action: 'stop' } as const
const forget = { action: 'forgetCore' } as const

const restore = { core: trusted, closeToTray: true }

describe('standalone controller (injected effects only)', () => {
  it('restores persisted trust and tray exactly once, then stops the verified owner at quit', async () => {
    const { controller, store, host, confirmTrust, setTray, original } = fixture(restore)
    expect(await controller.getStandalone()).toMatchObject({ ok: false })
    await Promise.all([controller.boot(), controller.boot()])
    expect(store.load).toHaveBeenCalledTimes(1)
    expect(setTray).toHaveBeenCalledExactlyOnceWith(true)
    expect(confirmTrust).not.toHaveBeenCalled()
    expect(host.launch).toHaveBeenCalledTimes(1)
    const status = value(await controller.getStandalone())
    expect(StandaloneStatusSchema.safeParse(status).success).toBe(true)
    expect(status).toEqual({ configured: true, closeToTray: true, phase: 'running', ports: [21234], pendingChanges: false, issue: null })
    await Promise.all([controller.shutdown(), controller.shutdown()])
    expect(original.handle.stop).toHaveBeenCalledTimes(1)
    expect(original.handle.alive()).toBe(false)
    expect(store.save).not.toHaveBeenCalled()
  })

  it('keeps explicit Stop through saves and rejected restart, then re-enables auto-apply after a verified restart', async () => {
    const { controller, state, original, host } = fixture(restore)
    const lifetime = new AbortController().signal
    await controller.boot()
    expect(value(await controller.manageStandalone(stop)).phase).toBe('stopped')
    expect(original.handle.alive()).toBe(false)
    state.portBindings[0].port = 21235
    state.revision++
    expect(await controller.applyBindingChanges(1, lifetime)).toEqual({ outcome: 'stopped', issue: null })
    expect(host.launch).toHaveBeenCalledOnce()
    expect(host.inspect).toHaveBeenCalledOnce()
    expect(await controller.manageStandalone({ action: 'restart', expectedRevision: 0 }))
      .toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } })
    expect(await controller.applyBindingChanges(1, lifetime)).toEqual({ outcome: 'stopped', issue: null })
    const restarted = owner()
    host.launch.mockResolvedValueOnce(restarted.handle)
    expect(value(await controller.manageStandalone({ action: 'restart', expectedRevision: 1 })).ports).toEqual([21235])
    state.portBindings[0].port = 21236
    state.revision++
    host.launch.mockResolvedValueOnce(owner().handle)
    expect(await controller.applyBindingChanges(2, lifetime)).toEqual({ outcome: 'applied', issue: null })
    expect(value(await controller.getStandalone()).ports).toEqual([21236])
    expect(restarted.handle.alive()).toBe(false)
    await controller.shutdown()
  })

  it('revalidates persisted trust and revision before changing ownership, without requesting trust', async () => {
    const { controller, state, original, host, confirmTrust } = fixture(restore)
    const lifetime = new AbortController().signal
    await controller.boot()
    state.portBindings[0].port = 21235
    state.revision++
    expect(await controller.applyBindingChanges(-1, lifetime)).toEqual({ outcome: 'failed', issue: 'invalid' })
    expect(await controller.applyBindingChanges(0, lifetime)).toEqual({ outcome: 'failed', issue: 'busy' })
    expect(host.inspect).toHaveBeenCalledOnce()
    host.inspect.mockResolvedValueOnce({ ...trusted, sha256: replacement.sha256 })
    expect(await controller.applyBindingChanges(1, lifetime)).toEqual({ outcome: 'failed', issue: 'coreChanged' })
    expect(host.launch).toHaveBeenCalledOnce()
    expect(confirmTrust).not.toHaveBeenCalled()
    expect(original.handle.stop).not.toHaveBeenCalled()
    expect(value(await controller.getStandalone())).toMatchObject({ ports: [21234], pendingChanges: true, issue: 'coreChanged' })
    await controller.shutdown()
  })

  it.each([true, false])('requires proven release when the last listener is unassigned (stop succeeds: %s)', async released => {
    const { controller, state, original, host } = fixture(restore)
    await controller.boot()
    state.portBindings[0].nodeId = null
    state.revision++
    if (!released) original.handle.stop.mockResolvedValueOnce(undefined) // No exit evidence.
    expect(await controller.applyBindingChanges(1, new AbortController().signal)).toEqual(
      released ? { outcome: 'applied', issue: null } : { outcome: 'failed', issue: 'stopFailed' },
    )
    expect(original.handle.alive()).toBe(!released)
    if (!released) {
      expect(value(await controller.getStandalone())).toMatchObject({ ports: [21234], pendingChanges: true, issue: 'stopFailed' })
      value(await controller.manageStandalone({ action: 'restart', expectedRevision: 1 }))
    }
    expect(value(await controller.getStandalone())).toMatchObject({ phase: 'idle', ports: [], pendingChanges: false })
    expect(original.handle.alive()).toBe(false)
    expect(host.launch).toHaveBeenCalledOnce()
    await controller.shutdown()
  })

  it('keeps a live owner if its verified fingerprint already matches the saved plan', async () => {
    const { controller, state, original, host } = fixture(restore)
    await controller.boot()
    state.revision++
    expect(await controller.applyBindingChanges(1, new AbortController().signal)).toEqual({ outcome: 'applied', issue: null })
    expect(original.handle.stop).not.toHaveBeenCalled()
    expect(host.launch).toHaveBeenCalledOnce()
    await controller.shutdown()
  })

  it('only persists explicit trust, without executing when there are no bound ports', async () => {
    const { controller, state, host, confirmTrust, persisted } = fixture()
    state.portBindings[0].nodeId = null
    await controller.boot()
    expect(value(await controller.getStandalone())).toMatchObject({ configured: false, phase: 'unconfigured', closeToTray: false })
    expect(value(await controller.manageStandalone(choose))).toMatchObject({ configured: true, phase: 'idle', issue: 'empty', ports: [] })
    expect(confirmTrust).toHaveBeenCalledExactlyOnceWith(trusted)
    expect(host.inspect).toHaveBeenCalledTimes(2)
    expect(host.launch).not.toHaveBeenCalled()
    expect(persisted()).toEqual({ core: trusted, closeToTray: false })
  })

  it('rejects request paths and respects native picker and trust cancellation', async () => {
    const { controller, host, store, pickCore, confirmTrust } = fixture()
    await controller.boot()
    expect(await controller.manageStandalone({ ...choose, path: trusted.path } as typeof choose)).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(pickCore).not.toHaveBeenCalled()
    pickCore.mockResolvedValueOnce(null)
    expect(value(await controller.manageStandalone(choose))).toMatchObject({ configured: false, issue: 'cancelled' })
    expect(host.inspect).not.toHaveBeenCalled()
    confirmTrust.mockResolvedValueOnce(false)
    expect(value(await controller.manageStandalone(choose))).toMatchObject({ configured: false, issue: 'cancelled' })
    expect(host.launch).not.toHaveBeenCalled()
    expect(store.save).not.toHaveBeenCalled()
  })

  it('rechecks revision after a subscription change during consent and refuses concurrent effects', async () => {
    const { controller, state, confirmTrust, store, host } = fixture()
    const entered = deferred<void>()
    const dialog = deferred<boolean>()
    confirmTrust.mockImplementationOnce(() => { entered.resolve(); return dialog.promise })
    await controller.boot()
    const request = controller.manageStandalone(choose)
    await entered.promise
    expect(await controller.manageStandalone(choose)).toMatchObject({ ok: false, error: { code: 'BUSY' } })
    state.sources[0].subscriptionName = 'Renamed Fixture'
    state.revision++
    dialog.resolve(true)
    expect(await request).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } })
    expect(store.save).not.toHaveBeenCalled()
    expect(host.launch).not.toHaveBeenCalled()
  })

  it('boots with trusted preferences and a fresh empty subscription library without starting a listener', async () => {
    const { controller, state, host, pickCore } = fixture(restore)
    Object.assign(state, createInitialAppState())
    await controller.boot()
    expect(value(await controller.getStandalone())).toMatchObject({ configured: true, phase: 'idle', issue: 'empty', ports: [] })
    expect(host.launch).not.toHaveBeenCalled()
    expect(host.inspect).not.toHaveBeenCalled()
    Object.assign(state, fixedBindings(), { revision: 1 })
    expect(await controller.manageStandalone({ action: 'restart', expectedRevision: 0 })).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } })
    expect(host.launch).not.toHaveBeenCalled()
    expect(value(await controller.manageStandalone({ action: 'restart', expectedRevision: 1 }))).toMatchObject({ phase: 'running', ports: [21234] })
    expect(host.launch).toHaveBeenCalledOnce()
    expect(pickCore).not.toHaveBeenCalled()
    expect(value(await controller.manageStandalone(forget))).toMatchObject({ configured: false })
  })

  it('does not silently trust a file changed on disk at boot or between inspect and consent', async () => {
    const configured = fixture(restore)
    configured.host.inspect.mockResolvedValueOnce({ ...trusted, sha256: replacement.sha256 })
    await configured.controller.boot()
    expect(value(await configured.controller.getStandalone())).toMatchObject({ configured: true, issue: 'coreChanged', ports: [] })
    expect(configured.host.launch).not.toHaveBeenCalled()
    const first = fixture()
    first.host.inspect.mockResolvedValueOnce(trusted).mockResolvedValueOnce({ ...trusted, sha256: replacement.sha256 })
    await first.controller.boot()
    expect(value(await first.controller.manageStandalone(choose))).toMatchObject({ configured: false, issue: 'coreChanged' })
    expect(first.store.save).not.toHaveBeenCalled()
    expect(first.host.launch).not.toHaveBeenCalled()
  })

  it('keeps the previous verified ports on failed stop and never starts a replacement until the owner stops', async () => {
    const { controller, host, state, original, pickCore, persisted } = fixture(restore)
    await controller.boot()
    state.portBindings[0].port = 21235
    state.revision++
    pickCore.mockResolvedValueOnce(replacement.path)
    host.inspect.mockResolvedValueOnce(replacement).mockResolvedValueOnce(replacement)
    original.handle.stop.mockRejectedValueOnce(new Error('sensitive stop detail'))
    expect(value(await controller.manageStandalone({ ...choose, expectedRevision: 1 }))).toMatchObject({ phase: 'error', issue: 'stopFailed', ports: [21234], pendingChanges: true })
    expect(persisted()?.core).toEqual(trusted)
    expect(host.launch).toHaveBeenCalledTimes(1)
    expect(value(await controller.manageStandalone(stop))).toMatchObject({ configured: true, phase: 'stopped', ports: [], pendingChanges: true })
    expect(original.handle.stop).toHaveBeenCalledTimes(2)
  })

  it('keeps drafts pending until a successful restart and sanitizes inventory/launch outcomes', async () => {
    const { controller, state, host } = fixture(restore)
    await controller.boot()
    state.portBindings[0].label = 'Visibility only'
    state.revision++
    expect(value(await controller.getStandalone()).pendingChanges).toBe(false)
    state.portBindings[0].port = 21236
    state.revision++
    expect(value(await controller.getStandalone())).toMatchObject({ pendingChanges: true, ports: [21234] })
    host.launch.mockRejectedValueOnce(new Error('verifyFailed')).mockRejectedValueOnce(new Error('PRIVATE path or config'))
    const restart = { action: 'restart', expectedRevision: state.revision } as const
    expect(value(await controller.manageStandalone(restart))).toMatchObject({ pendingChanges: true, ports: [], issue: 'verifyFailed' })
    expect(value(await controller.manageStandalone(restart))).toMatchObject({ pendingChanges: true, ports: [], issue: 'launchFailed' })
    const next = owner()
    host.launch.mockResolvedValueOnce(next.handle)
    expect(value(await controller.manageStandalone(restart))).toMatchObject({ pendingChanges: false, ports: [21236], phase: 'running', issue: null })
    await controller.shutdown()
    expect(next.handle.stop).toHaveBeenCalledTimes(1)
  })

  it('cleans up a newly started handle rather than publishing an obsolete startup result', async () => {
    const { controller, host, state, original } = fixture(restore)
    const starting = deferred<void>()
    const launch = deferred<OwnedCore>()
    host.launch.mockImplementationOnce(() => { starting.resolve(); return launch.promise })
    const boot = controller.boot()
    await starting.promise
    expect(value(await controller.getStandalone())).toMatchObject({ phase: 'starting', ports: [] })
    state.portBindings[0].port = 21235
    state.revision++
    launch.resolve(original.handle)
    await boot
    expect(original.handle.stop).toHaveBeenCalledTimes(1)
    expect(value(await controller.getStandalone())).toMatchObject({ issue: 'busy', ports: [] })
  })

  it('does not publish a start if supervision is lost while the revision recheck is pending', async () => {
    const { controller, repository, state, host, original } = fixture()
    await controller.boot()
    const entered = deferred<void>()
    const recheck = deferred<AppState>()
    host.launch.mockImplementationOnce(async () => {
      repository.read.mockImplementationOnce(() => { entered.resolve(); return recheck.promise })
      return original.handle
    })
    const starting = controller.manageStandalone(choose)
    await entered.promise
    expect(value(await controller.getStandalone())).toMatchObject({ phase: 'starting', ports: [] })
    original.loseSupervision()
    recheck.resolve(structuredClone(state))
    expect(value(await starting)).toMatchObject({ phase: 'error', issue: 'stopFailed', ports: [] })
    expect(original.handle.alive()).toBe(true)
    expect(original.handle.stop).not.toHaveBeenCalled()
    expect(value(await controller.manageStandalone(stop))).toMatchObject({ phase: 'stopped', ports: [] })
    expect(original.handle.stop).toHaveBeenCalledOnce()
  })

  it.each(['resolve', 'reject'] as const)('withdraws handoff and command statuses on loss before a late draft %s', async (late) => {
    const { controller, repository, state, host, original } = fixture(restore)
    await controller.boot()
    expect(value(await controller.getStandalone())).toMatchObject({ phase: 'running', ports: [21234] })
    state.portBindings[0].port = 21235
    state.revision++
    const next = owner()
    const launching = deferred<void>()
    const launch = deferred<OwnedCore>()
    host.launch.mockImplementationOnce(() => { launching.resolve(); return launch.promise })
    const restart = controller.manageStandalone({ action: 'restart', expectedRevision: state.revision })
    const draft = deferred<AppState>()
    const recheck = deferred<AppState>()
    try {
      expect(await beforeNextTurn(launching.promise)).toBeUndefined()
      expect(original.handle.alive()).toBe(false)
      repository.read.mockReturnValueOnce(draft.promise)
      const duringGap = controller.getStandalone()
      expect(await beforeNextTurn(duringGap)).toBe('still pending')

      const checking = deferred<void>()
      repository.read.mockImplementationOnce(() => { checking.resolve(); return recheck.promise })
      launch.resolve(next.handle)
      expect(await beforeNextTurn(checking.promise)).toBeUndefined()
      expect(await beforeNextTurn(restart)).toBe('still pending')
      repository.read.mockReturnValueOnce(draft.promise)
      const duringRecheck = controller.getStandalone()
      expect(await beforeNextTurn(duringRecheck)).toBe('still pending')

      next.loseSupervision()
      const lost = { ok: true, value: { phase: 'error', issue: 'stopFailed', ports: [] } }
      try {
        expect(await beforeNextTurn(restart)).toMatchObject(lost)
        expect(await beforeNextTurn(duringRecheck)).toMatchObject(lost)
        expect(await beforeNextTurn(duringGap)).toMatchObject(lost)
        expect(await beforeNextTurn(controller.getStandalone())).toMatchObject(lost)
      } finally {
        if (late === 'reject') draft.reject(new Error('synthetic late handoff draft failure'))
        else draft.resolve(structuredClone(state))
      }
    } finally {
      launch.resolve(next.handle)
      recheck.resolve(structuredClone(state))
      draft.resolve(structuredClone(state))
    }
    await new Promise<void>((done) => { setImmediate(done) })
    expect(getEventListeners(next.handle.supervisionLost, 'abort')).toHaveLength(0)
    expect(value(await controller.getStandalone())).toMatchObject({ phase: 'error', issue: 'stopFailed', ports: [] })
    expect(original.handle.stop).toHaveBeenCalledOnce()
    expect(next.handle.alive()).toBe(true)
    expect(next.handle.stop).not.toHaveBeenCalled()
    expect(host.launch).toHaveBeenCalledTimes(2)
    expect(value(await controller.manageStandalone(stop))).toMatchObject({ phase: 'stopped', ports: [], pendingChanges: true })
    expect(next.handle.stop).toHaveBeenCalledOnce()
  })

  it.each([
    { fails: false, phase: 'stopped', issue: null },
    { fails: true, phase: 'error', issue: 'verifyFailed' },
  ])('compares an unchanged draft without an owner after $phase', async ({ fails, phase, issue }) => {
    const { controller, repository, state, host } = fixture(restore)
    await controller.boot()
    const draft = deferred<AppState>()
    if (fails) {
      host.launch.mockImplementationOnce(async () => {
        repository.read.mockReturnValueOnce(draft.promise)
        throw new Error('verifyFailed')
      })
    } else repository.read.mockReturnValueOnce(draft.promise)
    const command = controller.manageStandalone(fails ? { action: 'restart', expectedRevision: state.revision } : stop)
    try {
      expect(await beforeNextTurn(command)).toBe('still pending')
    } finally { draft.resolve(structuredClone(state)) }
    expect(await beforeNextTurn(command)).toMatchObject({ ok: true, value: { phase, issue, ports: [], pendingChanges: false } })
    state.portBindings[0].port = 21235
    expect(value(await controller.getStandalone())).toMatchObject({ phase, issue, ports: [], pendingChanges: true })
  })

  it.each([
    { transition: 'loseSupervision', issue: 'stopFailed' },
    { transition: 'exit', issue: 'exited' },
  ] as const)('does not start a draft read when $issue is already observable', async ({ transition, issue }) => {
    const { controller, repository, state, original } = fixture(restore)
    await controller.boot()
    expect(value(await controller.getStandalone())).toMatchObject({ phase: 'running', ports: [21234] })
    const readsBeforeLoss = repository.read.mock.calls.length
    const read = deferred<AppState>()
    repository.read.mockReturnValue(read.promise)
    original[transition]()
    try {
      expect(await beforeNextTurn(controller.getStandalone())).toMatchObject({ ok: true, value: { phase: 'error', issue, ports: [] } })
      expect(repository.read).toHaveBeenCalledTimes(readsBeforeLoss)
    } finally { read.resolve(structuredClone(state)) }
  })

  it('withdraws verified ports from an in-flight status before the draft read and retains the owner until a late exit', async () => {
    const { controller, repository, state, host, original } = fixture(restore)
    await controller.boot()
    expect(value(await controller.getStandalone())).toMatchObject({ phase: 'running', ports: [21234] })
    const entered = deferred<void>()
    const read = deferred<AppState>()
    repository.read.mockImplementationOnce(() => { entered.resolve(); return read.promise })
    const status = controller.getStandalone()
    expect(await beforeNextTurn(entered.promise)).toBeUndefined()
    original.loseSupervision()
    const lost = { phase: 'error', issue: 'stopFailed', ports: [] }
    try {
      expect(await beforeNextTurn(status)).toMatchObject({ ok: true, value: lost })
      expect(getEventListeners(original.handle.supervisionLost, 'abort')).toHaveLength(0)
    } finally { read.resolve(structuredClone(state)) }
    await repository.read.withImplementation(async () => { throw new Error('synthetic read failure') }, async () => {
      expect(value(await controller.getStandalone())).toMatchObject(lost)
    })

    original.handle.stop.mockRejectedValue(new Error('stopFailed'))
    expect(value(await controller.manageStandalone(stop))).toMatchObject(lost)
    expect(value(await controller.manageStandalone({ action: 'restart', expectedRevision: state.revision }))).toMatchObject(lost)
    expect(host.launch).toHaveBeenCalledTimes(1)
    await expect(controller.shutdown()).rejects.toThrow(/^stopFailed$/)
    expect(original.handle.stop).toHaveBeenCalledTimes(3)
    expect(original.handle.alive()).toBe(true)

    original.exit()
    expect(value(await controller.getStandalone())).toMatchObject({ phase: 'error', issue: 'exited', ports: [] })
    await controller.shutdown()
    expect(original.handle.stop).toHaveBeenCalledTimes(3)
    expect(value(await controller.getStandalone())).toMatchObject({ phase: 'stopped', ports: [] })
  })

  it('returns proven exit both in flight and after the exited owner was observed, despite the same blocked draft read', async () => {
    const { controller, repository, state, original } = fixture(restore)
    await controller.boot()
    const entered = deferred<void>()
    const read = deferred<AppState>()
    repository.read.mockImplementation(() => { entered.resolve(); return read.promise })
    const status = controller.getStandalone()
    expect(await beforeNextTurn(entered.promise)).toBeUndefined()
    original.exit()
    const exited = { ok: true, value: { phase: 'error', issue: 'exited', ports: [] } }
    try {
      expect(await beforeNextTurn(status)).toMatchObject(exited)
      expect(await beforeNextTurn(controller.getStandalone())).toMatchObject(exited)
      expect(await beforeNextTurn(controller.manageStandalone({ action: 'setTray', enabled: true }))).toMatchObject(exited)
    } finally { read.resolve(structuredClone(state)) }
  })

  it('returns a command status on loss and safely ignores a late draft rejection', async () => {
    const { controller, repository, original } = fixture(restore)
    await controller.boot()
    const entered = deferred<void>()
    const read = deferred<AppState>()
    repository.read.mockImplementationOnce(() => { entered.resolve(); return read.promise })
    const command = controller.manageStandalone({ action: 'setTray', enabled: true })
    expect(await beforeNextTurn(entered.promise)).toBeUndefined()
    original.loseSupervision()
    const lost = { phase: 'error', issue: 'stopFailed', ports: [] }
    try {
      expect(await beforeNextTurn(command)).toMatchObject({ ok: true, value: lost })
    } finally { read.reject(new Error('synthetic late read failure')) }
    // Leave a turn for the runner to detect any unhandled rejection on the discarded read.
    await new Promise<void>((done) => { setImmediate(done) })
    expect(value(await controller.getStandalone())).toMatchObject(lost)
  })

  it.each([
    { failedStop: false, phase: 'running', issue: null },
    { failedStop: true, phase: 'error', issue: 'stopFailed' },
  ])('waits for a healthy owner’s slow draft read (failed stop: $failedStop)', async ({ failedStop, phase, issue }) => {
    const { controller, repository, state, original } = fixture(restore)
    await controller.boot()
    state.portBindings[0].port = 21235
    const read = deferred<AppState>()
    repository.read.mockReturnValueOnce(read.promise)
    if (failedStop) original.handle.stop.mockRejectedValueOnce(new Error('synthetic stop failure'))
    const status = failedStop ? controller.manageStandalone(stop) : controller.getStandalone()
    try {
      expect(await beforeNextTurn(status)).toBe('still pending')
    } finally { read.resolve(structuredClone(state)) }
    expect(await beforeNextTurn(status)).toMatchObject({ ok: true, value: { phase, issue, ports: [21234], pendingChanges: true } })
    expect(getEventListeners(original.handle.supervisionLost, 'abort')).toHaveLength(0)
    if (!failedStop) {
      repository.read.mockRejectedValueOnce(new Error('synthetic read failure'))
      expect(value(await controller.getStandalone())).toMatchObject({ phase: 'running', issue: 'storage', ports: [21234], pendingChanges: true })
    }
  })

  it('prioritizes command cancellation at quit even if the status sample loses supervision', async () => {
    const { controller, repository, state, original } = fixture(restore)
    await controller.boot()
    const entered = deferred<void>()
    const read = deferred<AppState>()
    repository.read.mockImplementationOnce(() => { entered.resolve(); return read.promise })
    const command = controller.manageStandalone({ action: 'setTray', enabled: true })
    expect(await beforeNextTurn(entered.promise)).toBeUndefined()
    original.loseSupervision()
    const quit = controller.shutdown()
    try {
      expect(await beforeNextTurn(command)).toMatchObject({ ok: false, error: { code: 'NOT_READY' } })
      expect(await beforeNextTurn(quit)).toBeUndefined()
      expect(original.handle.stop).toHaveBeenCalledOnce()
    } finally { read.resolve(structuredClone(state)) }
  })

  it('aborts startup on quit and stops even a late successful handle without publishing it', async () => {
    const { controller, host, original } = fixture(restore)
    const entered = deferred<AbortSignal>()
    const launch = deferred<OwnedCore>()
    host.launch.mockImplementationOnce((_core, _plan, signal) => { entered.resolve(signal); return launch.promise })
    const boot = controller.boot()
    const signal = await entered.promise
    const quit = controller.shutdown()
    expect(signal.aborted).toBe(true)
    expect(controller.shutdown()).toBe(quit)
    launch.resolve(original.handle)
    await Promise.all([boot, quit])
    expect(original.handle.stop).toHaveBeenCalledTimes(1)
    expect(value(await controller.getStandalone())).toMatchObject({ ports: [], phase: 'stopped' })
  })

  it('clears starting on quit when the aborted launcher returned no owner', async () => {
    const { controller, host } = fixture(restore)
    const entered = deferred<void>()
    host.launch.mockImplementationOnce(async (_core, _plan, signal) => {
      entered.resolve()
      return new Promise<OwnedCore>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('launchFailed')), { once: true }))
    })
    const boot = controller.boot()
    await entered.promise
    await controller.shutdown()
    await boot
    expect(value(await controller.getStandalone())).toMatchObject({ ports: [], phase: 'stopped' })
  })

  it('does not wait for a native confirmation to finish and fences a late approval', async () => {
    const { controller, confirmTrust, host, store } = fixture()
    const entered = deferred<void>()
    const dialog = deferred<boolean>()
    confirmTrust.mockImplementationOnce(() => { entered.resolve(); return dialog.promise })
    await controller.boot()
    const request = controller.manageStandalone(choose)
    await entered.promise
    await controller.shutdown()
    expect(await request).toMatchObject({ ok: false })
    dialog.resolve(true)
    await dialog.promise
    expect(host.launch).not.toHaveBeenCalled()
    expect(store.save).not.toHaveBeenCalled()
  })

  it('drains an already submitted trust save on quit without launching afterward', async () => {
    const { controller, host, store } = fixture()
    const entered = deferred<void>()
    const write = deferred<void>()
    store.save.mockImplementationOnce(() => { entered.resolve(); return write.promise })
    await controller.boot()
    const request = controller.manageStandalone(choose)
    await entered.promise
    const quitCompleted = vi.fn()
    const quit = controller.shutdown().then(quitCompleted)
    await Promise.resolve()
    expect(quitCompleted).not.toHaveBeenCalled()
    write.resolve()
    await Promise.all([request, quit])
    expect(host.launch).not.toHaveBeenCalled()
    expect(quitCompleted).toHaveBeenCalledTimes(1)
  })

  it('retains a partial unverified owner and lets shutdown retry a failed stop', async () => {
    const { controller, host, original } = fixture(restore)
    host.launch.mockRejectedValueOnce(Object.assign(new Error('stopFailed'), { owned: original.handle }))
    await controller.boot()
    expect(value(await controller.getStandalone())).toMatchObject({ phase: 'error', issue: 'stopFailed', ports: [] })
    original.handle.stop.mockRejectedValueOnce(new Error('PRIVATE'))
    const quit = controller.shutdown()
    expect(controller.shutdown()).toBe(quit)
    await expect(quit).rejects.toThrow(/^stopFailed$/)
    expect(original.handle.alive()).toBe(true)
    await controller.shutdown()
    expect(original.handle.stop).toHaveBeenCalledTimes(2)
    expect(original.handle.alive()).toBe(false)
  })

  it('detects runtime exit without restarting and makes Stop session-only but Forget durable', async () => {
    const { controller, state, original, host, options, persisted } = fixture(restore)
    await controller.boot()
    original.exit()
    expect(value(await controller.getStandalone())).toMatchObject({ phase: 'error', issue: 'exited', ports: [] })
    expect(host.launch).toHaveBeenCalledTimes(1)
    expect(value(await controller.manageStandalone(stop))).toMatchObject({ configured: true, phase: 'stopped' })
    const restarted = owner()
    host.launch.mockResolvedValueOnce(restarted.handle)
    const nextSession = createStandaloneController(options)
    await nextSession.boot()
    expect(value(await nextSession.getStandalone())).toMatchObject({ phase: 'running', ports: [state.portBindings[0].port] })
    expect(value(await nextSession.manageStandalone(forget))).toMatchObject({ configured: false, phase: 'unconfigured', ports: [] })
    expect(restarted.handle.stop).toHaveBeenCalledTimes(1)
    expect(persisted()).toEqual({ core: null, closeToTray: true })
  })

  it('leaves unreadable preferences untouched, and never starts before a successful trust save', async () => {
    const unreadable = fixture(restore)
    unreadable.store.load.mockRejectedValueOnce(new Error('PRIVATE'))
    await unreadable.controller.boot()
    for (const command of [choose, forget, { action: 'setTray', enabled: false } as const]) {
      expect(value(await unreadable.controller.manageStandalone(command))).toMatchObject({ issue: 'storage', ports: [] })
    }
    expect(unreadable.store.save).not.toHaveBeenCalled()
    expect(unreadable.host.launch).not.toHaveBeenCalled()
    const first = fixture()
    first.store.save.mockRejectedValueOnce(new Error('PRIVATE'))
    await first.controller.boot()
    expect(value(await first.controller.manageStandalone(choose))).toMatchObject({ configured: false, issue: 'storage' })
    expect(first.host.launch).not.toHaveBeenCalled()
    first.host.launch.mockImplementationOnce(async (core) => {
      expect(first.persisted()).toEqual({ core, closeToTray: false })
      return first.original.handle
    })
    expect(value(await first.controller.manageStandalone(choose))).toMatchObject({ configured: true, phase: 'running' })
  })

  it('does not save a tray it could not create, and rolls native tray state back on save failure', async () => {
    const { controller, setTray, store, persisted } = fixture()
    const enable = { action: 'setTray', enabled: true } as const
    await controller.boot()
    setTray.mockReturnValueOnce(false)
    expect(value(await controller.manageStandalone(enable))).toMatchObject({ closeToTray: false, issue: 'tray' })
    expect(store.save).not.toHaveBeenCalled()
    store.save.mockRejectedValueOnce(new Error('PRIVATE'))
    expect(value(await controller.manageStandalone(enable))).toMatchObject({ closeToTray: false, issue: 'storage' })
    expect(setTray.mock.calls).toEqual([[true], [true], [false]])
    expect(persisted()).toBeNull()
    expect(value(await controller.manageStandalone(enable))).toMatchObject({ closeToTray: true, issue: null })
    store.save.mockRejectedValueOnce(new Error('PRIVATE'))
    expect(value(await controller.manageStandalone({ action: 'setTray', enabled: false }))).toMatchObject({ closeToTray: true, issue: 'storage' })
    expect(setTray.mock.calls.slice(-2)).toEqual([[false], [true]])
    expect(persisted()).toEqual({ closeToTray: true, core: null })
  })

  it('rolls tray creation back if quit reenters before the preference save is submitted', async () => {
    const { controller, setTray, store } = fixture()
    await controller.boot()
    setTray.mockImplementationOnce(() => { void controller.shutdown(); return true })
    expect(await controller.manageStandalone({ action: 'setTray', enabled: true })).toMatchObject({ ok: false })
    await controller.shutdown()
    expect(setTray.mock.calls).toEqual([[true], [false]])
    expect(store.save).not.toHaveBeenCalled()
    expect(value(await controller.getStandalone()).closeToTray).toBe(false)
  })

  it('uses the actual tray state if a previously enabled tray cannot be restored', async () => {
    const { controller, persisted, setTray, store } = fixture({ core: null, closeToTray: true })
    setTray.mockReturnValueOnce(false)
    await controller.boot()
    expect(value(await controller.getStandalone())).toMatchObject({ closeToTray: false, issue: 'tray' })
    expect(store.save).not.toHaveBeenCalled()
    expect(persisted()?.closeToTray).toBe(true)
    expect(value(await controller.manageStandalone({ action: 'setTray', enabled: false }))).toMatchObject({ closeToTray: false, issue: null })
    expect(persisted()?.closeToTray).toBe(false)
  })
})

describe('standalone encrypted preferences schema', () => {
  it('has a strict trust and tray record and does not allow process or config data', () => {
    expect(StandalonePreferencesSchema.parse(restore)).toEqual(restore)
    expect(StandalonePreferencesSchema.safeParse({ core: null, closeToTray: false }).success).toBe(true)
    for (const input of [{ ...restore, pid: 123 }, { ...restore, core: { ...trusted, config: 'private' } }, { ...restore, core: { ...trusted, sha256: 'not-a-digest' } }]) {
      expect(StandalonePreferencesSchema.safeParse(input).success).toBe(false)
    }
  })
})
