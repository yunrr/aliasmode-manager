import { describe, expect, it, vi } from 'vitest'
import { createStandaloneController } from '../../../src/main/standalone/controller.js'
import type { CoreHost, OwnedCore, PingHost } from '../../../src/main/standalone/windows.js'
import { SafeErrorSchema } from '../../../src/shared/contracts.js'
import { createInitialAppState, type AppState } from '../../../src/shared/state.js'

const probe = vi.hoisted(() => vi.fn())
vi.mock('../../../src/main/standalone/ping-probe.js', () => ({ probeProxyDelay: probe }))
vi.mock('node:crypto', async importOriginal => ({ ...await importOriginal<typeof import('node:crypto')>(), randomInt: () => 55_500 }))

const uuid = (last: number) => `00000000-0000-4000-8000-${last.toString().padStart(12, '0')}`
const core = { path: 'C:\\synthetic\\mihomo.exe', sha256: 'a'.repeat(64) }
const runningPort = 55_500
const normalId = uuid(2)
const selectedId = uuid(3)
const stop = { action: 'stop' } as const

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function nextTurn<T>(result: Promise<T>) {
  return Promise.race([result, new Promise<'still pending'>(done => { setImmediate(() => done('still pending')) })])
}

function owned() {
  let alive = true
  const supervision = new AbortController()
  const lose = () => supervision.abort()
  const exit = () => { alive = false; lose() }
  const handle = { alive: () => alive, supervisionLost: supervision.signal, stop: vi.fn(async () => exit()) } satisfies OwnedCore
  return { handle, lose, exit }
}

function fixture({ running = false, trusted = true, approval = true } = {}) {
  probe.mockReset().mockResolvedValue({ status: 'ok', delayMs: 12 })
  const state = createInitialAppState()
  const sourceId = uuid(1)
  state.sources.push({ id: sourceId, subscriptionName: 'Synthetic', url: 'https://fixture.invalid/sub', lastReadAt: '2026-01-01T00:00:00.000Z', groups: [] })
  for (const [id, name] of [[normalId, 'Ordinary'], [selectedId, 'Download']]) {
    state.nodes.push({ id, name, sourceId, sourceStatus: 'present', rawMapping: { name, type: 'socks5', server: 'fixture.invalid', port: 1080 } })
  }
  if (running) state.portBindings.push({ id: uuid(4), port: runningPort, label: '', nodeId: normalId })
  const normal = owned()
  const temporary = owned()
  const temporaries: OwnedCore[] = []
  const host = {
    inspect: vi.fn<CoreHost['inspect']>(async () => ({ ...core })),
    launch: vi.fn<CoreHost['launch']>(async (_trusted, plan) => {
      if (running && plan.ports.includes(runningPort)) return normal.handle
      const handle = (temporaries.length ? owned() : temporary).handle
      temporaries.push(handle)
      return handle
    }),
    checkPingConfig: vi.fn<NonNullable<PingHost['checkPingConfig']>>().mockResolvedValue('valid'),
  }
  const store = { load: vi.fn(async () => ({ core: trusted ? core : null, closeToTray: false })), save: vi.fn(async () => undefined) }
  const repository = { read: vi.fn<() => Promise<AppState>>(async () => structuredClone(state)) }
  const confirmSubscriptionNode = vi.fn<() => Promise<boolean>>().mockResolvedValue(true)
  const confirmPing = vi.fn(async () => true)
  const window = new AbortController()
  const caller = new AbortController()
  const controller = createStandaloneController({
    host, store, repository, pickCore: async () => null, confirmTrust: async () => false, setTray: () => true,
    confirmSubscriptionNode: approval ? confirmSubscriptionNode : undefined, confirmPing, getWindowSignal: () => window.signal,
  })
  const request = () => ({ nodeId: selectedId, expectedRevision: state.revision, signal: caller.signal })
  const ping = () => controller.pingNodes({ nodeIds: [selectedId], expectedRevision: state.revision })
  return { controller, state, host, store, repository, confirmSubscriptionNode, normal, temporary, window, caller, request, ping }
}

describe('subscription download through an isolated trusted node (fake host only)', () => {
  it('uses one temporary mixed port for multiple downloads through an unbound node and waits for proven exit', async () => {
    const f = fixture({ running: true })
    await f.controller.boot()
    f.state.portBindings[0].port = runningPort + 1
    f.state.portBindings.push({ id: uuid(5), port: runningPort + 2, label: '', nodeId: null })
    f.state.revision++
    const draft = structuredClone(f.state.portBindings)
    const use = vi.fn(async (port: number, signal: AbortSignal) => {
      signal.throwIfAborted()
      return Promise.all(['one', 'two', 'three'].map(async name => ({ name, port })))
    })
    const stopping = deferred<void>(), finish = deferred<void>()
    f.temporary.handle.stop.mockImplementationOnce(async () => { stopping.resolve(); await finish.promise; f.temporary.exit() })

    const pending = f.controller.withSubscriptionNode(f.request(), use)
    try {
      expect(await nextTurn(stopping.promise)).toBeUndefined()
      expect(await nextTurn(pending)).toBe('still pending')
      expect(await f.controller.withSubscriptionNode(f.request(), use)).toMatchObject({ ok: false, error: { code: 'BUSY' } })
      expect(await f.ping()).toMatchObject({ ok: false, error: { code: 'BUSY' } })
      expect(await f.controller.manageStandalone(stop)).toMatchObject({ ok: false, error: { code: 'BUSY' } })
      expect(await f.controller.getStandalone()).toMatchObject({ ok: true, value: { phase: 'running', ports: [runningPort] } })
    } finally { finish.resolve() }
    const port = runningPort + 3
    expect(await pending).toEqual({ ok: true, value: ['one', 'two', 'three'].map(name => ({ name, port })) })
    expect(f.confirmSubscriptionNode).toHaveBeenCalledExactlyOnceWith()
    expect(use).toHaveBeenCalledExactlyOnceWith(port, expect.any(AbortSignal))
    expect(f.host.launch).toHaveBeenCalledTimes(2) // startup of ordinary ports, then one temporary core
    const [trusted, plan] = f.host.launch.mock.calls[1]
    expect(trusted).toEqual(core)
    expect(plan.ports).toEqual([port])
    expect(JSON.parse(plan.config)).toMatchObject({
      proxies: [{ name: `am_node_${selectedId}` }], rules: ['MATCH,REJECT'],
      listeners: [{ listen: '127.0.0.1', port, proxy: `am_node_${selectedId}`, type: 'mixed', udp: false }],
    })
    expect(f.host.checkPingConfig).not.toHaveBeenCalled()
    expect(probe).not.toHaveBeenCalled()
    expect(f.temporary.handle.alive()).toBe(false)
    expect(f.temporary.handle.stop).toHaveBeenCalledOnce()
    expect(f.normal.handle.stop).not.toHaveBeenCalled()
    expect(f.store.save).not.toHaveBeenCalled()
    expect(f.state.portBindings).toEqual(draft)
  })

  it.each([
    ['unknown', 'SUBSCRIPTION_NODE'], ['missing', 'SUBSCRIPTION_NODE'], ['ambiguous', 'SUBSCRIPTION_NODE'],
    ['unsupported', 'SUBSCRIPTION_NODE'], ['stale revision', 'REVISION_CONFLICT'], ['invalid revision', 'INVALID_REQUEST'],
    ['untrusted', 'SUBSCRIPTION_NODE'], ['no approval', 'APPROVAL_UNAVAILABLE'], ['already cancelled', 'CANCELLED'],
  ] as const)(
    'starts neither consent nor a core for %s', async (cause, code) => {
      const f = fixture({ trusted: cause !== 'untrusted', approval: cause !== 'no approval' })
      await f.controller.boot()
      const use = vi.fn(async () => 'synthetic')
      const request = f.request()
      if (cause === 'unknown') request.nodeId = uuid(99)
      if (cause === 'missing' || cause === 'ambiguous') f.state.nodes[1].sourceStatus = cause
      if (cause === 'unsupported') f.state.nodes[1].rawMapping.type = 'select'
      if (cause === 'stale revision') f.state.revision++
      if (cause === 'invalid revision') request.expectedRevision = -1
      if (cause === 'already cancelled') f.caller.abort()
      expect(await f.controller.withSubscriptionNode(request, use)).toMatchObject({ ok: false, error: { code } })
      expect(f.confirmSubscriptionNode).not.toHaveBeenCalled()
      expect(f.host.launch).not.toHaveBeenCalled()
      expect(use).not.toHaveBeenCalled()
    },
  )

  it.each(['veto', 'dialog error', 'changed trusted core', 'callback error'] as const)('fails closed without leaking detail on %s', async cause => {
    const f = fixture()
    await f.controller.boot()
    const use = vi.fn(async () => { throw new Error('synthetic hidden error detail') })
    if (cause === 'veto') f.confirmSubscriptionNode.mockResolvedValueOnce(false)
    if (cause === 'dialog error') f.confirmSubscriptionNode.mockRejectedValueOnce(new Error('synthetic hidden error detail'))
    if (cause === 'changed trusted core') f.host.launch.mockRejectedValueOnce(new Error('coreChanged'))
    const result = await f.controller.withSubscriptionNode(f.request(), use)
    const code = cause === 'veto' ? 'CANCELLED' : cause === 'dialog error' ? 'APPROVAL_UNAVAILABLE' : 'SUBSCRIPTION_NODE'
    expect(result).toMatchObject({ ok: false, error: { code, stage: 'subscription' } })
    expect(!result.ok && SafeErrorSchema.safeParse(result.error).success).toBe(true)
    expect(JSON.stringify(result)).not.toContain('synthetic hidden error detail')
    expect(f.confirmSubscriptionNode).toHaveBeenCalledOnce()
    expect(f.host.launch).toHaveBeenCalledTimes(cause === 'veto' || cause === 'dialog error' ? 0 : 1)
    expect(use).toHaveBeenCalledTimes(cause === 'callback error' ? 1 : 0)
    expect(f.temporary.handle.stop).toHaveBeenCalledTimes(cause === 'callback error' ? 1 : 0)
    expect(f.store.save).not.toHaveBeenCalled()
    expect(probe).not.toHaveBeenCalled()
  })

  it.each(['changed revision', 'window closed', 'caller aborted', 'quit'] as const)('does not act on a late native approval after %s', async cause => {
    const f = fixture()
    await f.controller.boot()
    const entered = deferred<void>(), dialog = deferred<boolean>()
    f.confirmSubscriptionNode.mockImplementationOnce(() => { entered.resolve(); return dialog.promise })
    const use = vi.fn(async () => 'synthetic')
    const pending = f.controller.withSubscriptionNode(f.request(), use)
    let quit: Promise<void> | undefined
    try {
      expect(await nextTurn(entered.promise)).toBeUndefined()
      if (cause === 'changed revision') { f.state.revision++; dialog.resolve(true) }
      if (cause === 'window closed') f.window.abort()
      if (cause === 'caller aborted') f.caller.abort()
      if (cause === 'quit') quit = f.controller.shutdown()
      expect(await nextTurn(pending)).toMatchObject({ ok: false, error: { code: cause === 'changed revision' ? 'REVISION_CONFLICT' : 'CANCELLED' } })
    } finally { dialog.resolve(true); await quit }
    expect(f.host.launch).not.toHaveBeenCalled()
    expect(use).not.toHaveBeenCalled()
  })

  it.each(['launch', 'download', 'cleanup'] as const)('rejects a revision change during %s and releases the core', async phase => {
    const f = fixture()
    await f.controller.boot()
    if (phase === 'launch') f.host.launch.mockImplementationOnce(async () => { f.state.revision++; return f.temporary.handle })
    if (phase === 'cleanup') f.temporary.handle.stop.mockImplementationOnce(async () => { f.state.revision++; f.temporary.exit() })
    const use = vi.fn(async () => {
      if (phase === 'download') f.state.revision++
      return 'synthetic'
    })
    expect(await f.controller.withSubscriptionNode(f.request(), use)).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } })
    expect(use).toHaveBeenCalledTimes(phase === 'launch' ? 0 : 1)
    expect(f.temporary.handle.stop).toHaveBeenCalledOnce()
    expect(f.temporary.handle.alive()).toBe(false)
  })

  it.each(['temporary lost', 'normal lost', 'window closed', 'caller aborted'] as const)('cancels the active download signal on %s', async cause => {
    const f = fixture({ running: true })
    await f.controller.boot()
    const entered = deferred<AbortSignal>(), late = deferred<string>()
    const pending = f.controller.withSubscriptionNode(f.request(), (_port, signal) => { entered.resolve(signal); return late.promise })
    try {
      const signal = await nextTurn(entered.promise)
      expect(signal).toBeInstanceOf(AbortSignal)
      if (cause === 'temporary lost') f.temporary.lose()
      if (cause === 'normal lost') f.normal.lose()
      if (cause === 'window closed') f.window.abort()
      if (cause === 'caller aborted') f.caller.abort()
      expect(signal).toHaveProperty('aborted', true)
      expect(await nextTurn(pending)).toMatchObject({ ok: false, error: { code: cause.endsWith('lost') ? 'SUBSCRIPTION_NODE' : 'CANCELLED' } })
    } finally { late.resolve('late synthetic result') }
    expect(f.temporary.handle.stop).toHaveBeenCalledOnce()
    expect(f.temporary.handle.alive()).toBe(false)
    expect(f.normal.handle.stop).not.toHaveBeenCalled()
  })

  it('retains unresolved subscription cleanup across Ping and other starts until explicit Stop proves exit', async () => {
    const f = fixture({ running: true })
    await f.controller.boot()
    f.temporary.handle.stop.mockResolvedValueOnce(undefined)
    const use = vi.fn(async () => 'synthetic')
    expect(await f.controller.withSubscriptionNode(f.request(), use)).toMatchObject({ ok: false, error: { code: 'SUBSCRIPTION_NODE' } })
    expect(f.temporary.handle.alive()).toBe(true)
    expect(use.mock.calls).toHaveLength(1)
    expect(await f.controller.withSubscriptionNode(f.request(), use)).toMatchObject({ ok: false, error: { code: 'SUBSCRIPTION_NODE' } })
    expect(await f.ping()).toMatchObject({ ok: false, error: { code: 'PING_FAILED' } })
    expect(await f.controller.manageStandalone({ action: 'restart', expectedRevision: f.state.revision })).toMatchObject({
      ok: true, value: { phase: 'running', ports: [runningPort], issue: 'stopFailed' },
    })
    expect(f.confirmSubscriptionNode).toHaveBeenCalledOnce()
    expect(f.normal.handle.stop).not.toHaveBeenCalled()
    expect(f.host.launch).toHaveBeenCalledTimes(2)
    expect(probe).not.toHaveBeenCalled()

    expect(await f.controller.manageStandalone(stop)).toMatchObject({ ok: true, value: { phase: 'stopped', ports: [], issue: null } })
    expect(f.temporary.handle.stop).toHaveBeenCalledTimes(2)
    expect(f.temporary.handle.alive()).toBe(false)
    expect(await f.controller.withSubscriptionNode(f.request(), use)).toEqual({ ok: true, value: 'synthetic' })
  })

  it('also prevents subscriptions from starting over ownership left by a Ping config check', async () => {
    const f = fixture()
    await f.controller.boot()
    const pingOwner = owned()
    f.host.checkPingConfig.mockRejectedValueOnce(Object.assign(new Error('stopFailed'), { owned: pingOwner.handle }))
    expect(await f.ping()).toMatchObject({ ok: false, error: { code: 'PING_FAILED' } })
    const use = vi.fn(async () => 'synthetic')
    expect(await f.controller.withSubscriptionNode(f.request(), use)).toMatchObject({ ok: false, error: { code: 'SUBSCRIPTION_NODE' } })
    expect(f.confirmSubscriptionNode).not.toHaveBeenCalled()
    expect(f.host.launch).not.toHaveBeenCalled()
    expect(use).not.toHaveBeenCalled()
    expect(await f.controller.manageStandalone(stop)).toMatchObject({ ok: true, value: { issue: null } })
    expect(pingOwner.handle.stop).toHaveBeenCalledOnce()
    expect(await f.controller.withSubscriptionNode(f.request(), use)).toEqual({ ok: true, value: 'synthetic' })
  })

  it('does not clear unknown launch ownership when Stop cannot prove exit', async () => {
    const f = fixture()
    await f.controller.boot()
    f.host.launch.mockRejectedValueOnce(new Error('stopFailed'))
    const use = vi.fn(async () => 'synthetic')
    expect(await f.controller.withSubscriptionNode(f.request(), use)).toMatchObject({ ok: false, error: { code: 'SUBSCRIPTION_NODE' } })
    expect(await f.controller.manageStandalone(stop)).toMatchObject({ ok: true, value: { issue: 'stopFailed', ports: [] } })
    expect(await f.controller.withSubscriptionNode(f.request(), use)).toMatchObject({ ok: false, error: { code: 'SUBSCRIPTION_NODE' } })
    expect(f.confirmSubscriptionNode).toHaveBeenCalledOnce()
    expect(f.host.launch).toHaveBeenCalledOnce()
    expect(use).not.toHaveBeenCalled()
    await expect(f.controller.shutdown()).rejects.toThrow(/^stopFailed$/)
  })

  it('drains a late launcher handle and retries failed release on quit without publishing the download', async () => {
    const f = fixture({ running: true })
    await f.controller.boot()
    const entered = deferred<AbortSignal>(), launch = deferred<OwnedCore>()
    f.host.launch.mockImplementationOnce((_trusted, _plan, signal) => { entered.resolve(signal); return launch.promise })
    f.temporary.handle.stop.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('synthetic hidden stop detail'))
    const use = vi.fn(async () => 'synthetic')
    const pending = f.controller.withSubscriptionNode(f.request(), use)
    const signal = await nextTurn(entered.promise)
    const quit = f.controller.shutdown()
    try {
      expect(signal).toHaveProperty('aborted', true)
      expect(f.controller.shutdown()).toBe(quit)
      expect(await nextTurn(quit)).toBe('still pending')
      expect(f.normal.handle.stop).not.toHaveBeenCalled()
    } finally { launch.resolve(f.temporary.handle) }
    expect(await pending).toMatchObject({ ok: false, error: { code: 'SUBSCRIPTION_NODE' } })
    await expect(quit).rejects.toThrow(/^stopFailed$/)
    expect(use).not.toHaveBeenCalled()
    expect(f.normal.handle.stop).toHaveBeenCalledOnce()
    expect(f.temporary.handle.alive()).toBe(true)
    await f.controller.shutdown()
    expect(f.temporary.handle.stop).toHaveBeenCalledTimes(3)
    expect(f.temporary.handle.alive()).toBe(false)
  })

  it('bounds a non-cooperating download and releases the core when the batch deadline fires', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const late = deferred<string>(), entered = deferred<AbortSignal>()
    try {
      const f = fixture()
      await f.controller.boot()
      const pending = f.controller.withSubscriptionNode(f.request(), (_port, signal) => { entered.resolve(signal); return late.promise })
      const signal = await nextTurn(entered.promise)
      expect(signal).toHaveProperty('aborted', false)
      expect(vi.getTimerCount()).toBe(1)
      await vi.advanceTimersToNextTimerAsync()
      expect(signal).toHaveProperty('aborted', true)
      expect(await nextTurn(pending)).toMatchObject({ ok: false, error: { code: 'SUBSCRIPTION_NODE' } })
      expect(f.temporary.handle.stop).toHaveBeenCalledOnce()
      expect(f.temporary.handle.alive()).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
    } finally { late.resolve('late synthetic result'); vi.useRealTimers() }
  })

  it('rejects a result if awaiting cleanup crosses the monotonic deadline before timer dispatch', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const stopping = deferred<void>(), finish = deferred<void>()
    try {
      const f = fixture()
      await f.controller.boot()
      f.temporary.handle.stop.mockImplementationOnce(async () => { stopping.resolve(); await finish.promise; f.temporary.exit() })
      const pending = f.controller.withSubscriptionNode(f.request(), async () => 'synthetic')
      expect(await nextTurn(stopping.promise)).toBeUndefined()
      clock.mockReturnValue(10 * 60_000)
      expect(await nextTurn(pending)).toBe('still pending')
      finish.resolve()
      expect(await nextTurn(pending)).toMatchObject({ ok: false, error: { code: 'SUBSCRIPTION_NODE' } })
      expect(f.temporary.handle.alive()).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
    } finally { finish.resolve(); clock.mockRestore(); vi.useRealTimers() }
  })
})
