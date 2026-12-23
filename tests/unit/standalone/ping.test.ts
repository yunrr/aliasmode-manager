import { describe, expect, it, vi } from 'vitest'
import { createStandaloneController } from '../../../src/main/standalone/controller.js'
import type { PingProbe } from '../../../src/main/standalone/ping-probe.js'
import type { CoreHost, OwnedCore, PingHost } from '../../../src/main/standalone/windows.js'
import { ManagerApiSchemas, type PingNodesRequest } from '../../../src/shared/contracts.js'
import { createInitialAppState, type AppState } from '../../../src/shared/state.js'

const probe = vi.hoisted(() => vi.fn<PingProbe>())
vi.mock('../../../src/main/standalone/ping-probe.js', () => ({ probeProxyDelay: probe }))
vi.mock('node:crypto', async importOriginal => ({ ...await importOriginal<typeof import('node:crypto')>(), randomInt: () => 55_500 }))

const ACTIVE_PORT = 55_500
const core = { path: 'C:\\synthetic\\mihomo.exe', sha256: 'a'.repeat(64) }
const ok = { status: 'ok', delayMs: 12 } as const
const stop = { action: 'stop' } as const
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function untilNextTurn<T>(result: Promise<T>) {
  return Promise.race([result, new Promise<'still pending'>(done => { setImmediate(() => done('still pending')) })])
}

function owner() {
  let alive = true
  const life = new AbortController()
  const exit = () => { alive = false; life.abort() }
  const lose = () => life.abort()
  const handle = { alive: () => alive, supervisionLost: life.signal, stop: vi.fn(async () => exit()) } satisfies OwnedCore
  return { exit, lose, handle }
}

function fixture(count = 1, { running = false, configured = true, approval = true, configCheck = false } = {}) {
  probe.mockReset().mockResolvedValue(ok)
  const state = createInitialAppState()
  const sourceId = uuid(1)
  state.sources.push({ id: sourceId, subscriptionName: 'Synthetic', url: 'https://fixture.invalid/sub', lastReadAt: '2026-01-01T00:00:00.000Z', groups: [] })
  for (let i = 0; i < count; i++) {
    const name = `Node ${i}`
    state.nodes.push({ id: uuid(i + 10), name, sourceId, sourceStatus: 'present', rawMapping: {
      name, type: 'socks5', server: 'fixture.invalid', port: 1080 + i,
    } })
  }
  if (running) state.portBindings.push({ id: uuid(2), port: ACTIVE_PORT, label: 'synthetic', nodeId: state.nodes[0].id })
  const normal = owner()
  const temporaries: ReturnType<typeof owner>[] = []
  const checkPingConfig = vi.fn<NonNullable<PingHost['checkPingConfig']>>().mockResolvedValue('valid')
  const host = {
    ...(configCheck ? { checkPingConfig } : {}),
    inspect: vi.fn<CoreHost['inspect']>(async () => ({ ...core })),
    launch: vi.fn<CoreHost['launch']>(async (_trusted, plan) => {
      if (plan.ports.includes(ACTIVE_PORT) && running) return normal.handle
      const temporary = owner()
      temporaries.push(temporary)
      return temporary.handle
    }),
  }
  const store = { load: vi.fn(async () => ({ core: configured ? core : null, closeToTray: false })), save: vi.fn(async () => undefined) }
  const lifetime = new AbortController()
  const confirmPing = vi.fn<(count: number) => Promise<boolean>>(async () => true)
  const repository = { read: vi.fn(async () => structuredClone(state)) }
  const controller = createStandaloneController({
    repository, host, store, pickCore: async () => null, confirmTrust: async () => false, setTray: () => true,
    confirmPing: approval ? confirmPing : undefined, getWindowSignal: () => lifetime.signal,
  })
  const req = (...ids: string[]): PingNodesRequest => ({ expectedRevision: state.revision, nodeIds: ids.length ? ids : state.nodes.map(node => node.id) })
  return { state, controller, repository, host, normal, temporaries, store, confirmPing, checkPingConfig, lifetime, req }
}

describe('independent Ping through the controller and fixed-chain compiler (injected effects)', () => {
  it('measures unbound and bound nodes in the same batch without touching running or draft ports', async () => {
    const f = fixture(5, { running: true })
    await f.controller.boot()
    f.state.portBindings[0].port = ACTIVE_PORT + 1
    f.state.portBindings.push({ id: uuid(3), label: 'empty', nodeId: null, port: ACTIVE_PORT + 2 })
    f.state.revision++
    const [bound, unbound, unsupported, missing, ambiguous] = f.state.nodes
    unsupported.rawMapping.type = 'select'
    missing.sourceStatus = 'missing'
    ambiguous.sourceStatus = 'ambiguous'
    probe.mockResolvedValueOnce(ok).mockResolvedValueOnce({ status: 'timeout', delayMs: null })
    const unknown = uuid(99_999)
    const reply = await f.controller.pingNodes(f.req(unbound.id, unknown, missing.id, unsupported.id, ambiguous.id, bound.id))
    expect(reply).toEqual({ ok: true, value: { results: [
      { nodeId: unbound.id, ...ok },
      { nodeId: unknown, status: 'unavailable', delayMs: null },
      { nodeId: missing.id, status: 'unavailable', delayMs: null },
      { nodeId: unsupported.id, status: 'unverified', delayMs: null },
      { nodeId: ambiguous.id, status: 'unverified', delayMs: null },
      { nodeId: bound.id, status: 'timeout', delayMs: null },
    ] } })
    expect(ManagerApiSchemas.pingNodes.response.safeParse(reply).success).toBe(true)
    expect(f.confirmPing).toHaveBeenCalledExactlyOnceWith(2)
    expect(f.host.launch).toHaveBeenCalledTimes(2)
    const [usedCore, plan] = f.host.launch.mock.calls[1]
    expect(usedCore).toEqual(core)
    expect(new Set(plan.ports)).toEqual(new Set([ACTIVE_PORT + 3, ACTIVE_PORT + 4]))
    expect(JSON.parse(plan.config)).toMatchObject({ rules: ['MATCH,REJECT'], listeners: [
      { listen: '127.0.0.1', type: 'mixed', udp: false }, { listen: '127.0.0.1', type: 'mixed', udp: false },
    ] })
    expect(new Set(probe.mock.calls.map(([port]) => port))).toEqual(new Set(plan.ports))
    expect(f.temporaries[0].handle.stop).toHaveBeenCalledOnce()
    expect(f.normal.handle.stop).not.toHaveBeenCalled()
    expect(f.store.save).not.toHaveBeenCalled()
    expect(await f.controller.getStandalone()).toMatchObject({ ok: true, value: { phase: 'running', ports: [ACTIVE_PORT], pendingChanges: true } })
  })

  it('bisects only rejected plans, waits for sibling cleanup, and keeps request order after one consent', async () => {
    const f = fixture(4, { running: true, configCheck: true })
    await f.controller.boot()
    const [bound, rejected, firstGood, lastGood] = f.state.nodes
    f.state.portBindings[0].port = ACTIVE_PORT + 1
    f.state.revision++
    const first = owner(), stopping = deferred<void>(), finish = deferred<void>()
    first.handle.stop.mockImplementationOnce(async () => { stopping.resolve(); await finish.promise; first.exit() })
    f.host.launch.mockResolvedValueOnce(first.handle)
    f.checkPingConfig.mockImplementation(async (_trusted, plan) =>
      plan.config.includes(`am_node_${rejected.id}`) ? 'rejected' : 'valid')
    probe.mockResolvedValueOnce({ status: 'ok', delayMs: 8 }).mockResolvedValueOnce({ status: 'timeout', delayMs: null })

    const pending = f.controller.pingNodes(f.req(firstGood.id, rejected.id, bound.id, lastGood.id))
    try {
      expect(await untilNextTurn(stopping.promise)).toBeUndefined()
      expect(f.checkPingConfig.mock.calls.map(([, plan]) => plan.ports.length)).toEqual([4, 2, 1])
      expect(f.host.launch).toHaveBeenCalledTimes(2) // normal + first valid child
      expect(await untilNextTurn(pending)).toBe('still pending')
    } finally { finish.resolve() }
    expect(await pending).toEqual({ ok: true, value: { results: [
      { nodeId: firstGood.id, status: 'ok', delayMs: 8 },
      { nodeId: rejected.id, status: 'failed', delayMs: null },
      { nodeId: bound.id, status: 'timeout', delayMs: null },
      { nodeId: lastGood.id, ...ok },
    ] } })
    const checks = f.checkPingConfig.mock.calls
    expect(checks.map(([, plan]) => plan.ports.length)).toEqual([4, 2, 1, 1, 2])
    for (const [i, launch] of f.host.launch.mock.calls.slice(1).entries()) {
      const checked = checks[i === 0 ? 2 : 4]
      expect(launch[0]).toEqual(core)
      expect(launch[1]).toBe(checked[1])
      expect(launch[2]).toBe(checked[2])
      expect(launch[1].ports).not.toContain(ACTIVE_PORT)
      expect(launch[1].ports).not.toContain(ACTIVE_PORT + 1)
    }
    expect(f.host.launch).toHaveBeenCalledTimes(3)
    expect(probe).toHaveBeenCalledTimes(3)
    expect(f.confirmPing).toHaveBeenCalledExactlyOnceWith(4)
    expect(first.handle.alive()).toBe(false)
    expect(f.temporaries[0].handle.alive()).toBe(false)
    expect(f.normal.handle.stop).not.toHaveBeenCalled()
  })

  it('filters SS without cipher using shared support rather than submitting it for config rejection', async () => {
    const f = fixture(2, { configCheck: true })
    const [unsupported, good] = f.state.nodes
    unsupported.rawMapping = { ...unsupported.rawMapping, type: 'ss', password: 'synthetic-only' }
    await f.controller.boot()
    expect(await f.controller.pingNodes(f.req())).toEqual({ ok: true, value: { results: [
      { nodeId: unsupported.id, status: 'unverified', delayMs: null },
      { nodeId: good.id, ...ok },
    ] } })
    expect(f.confirmPing).toHaveBeenCalledExactlyOnceWith(1)
    expect(f.checkPingConfig).toHaveBeenCalledOnce()
    expect(f.checkPingConfig.mock.calls[0][1].config).not.toContain(unsupported.id)
    expect(f.checkPingConfig.mock.calls[0][1]).toBe(f.host.launch.mock.calls[0][1])
    expect(probe).toHaveBeenCalledOnce()
  })

  it.each(['unknown resolved value', 'configuration test failed', 'occupied', 'verifyFailed', 'coreChanged'] as const)(
    'does not launch or split after a check gives %s', async fault => {
      const f = fixture(2, { configCheck: true })
      await f.controller.boot()
      if (fault === 'unknown resolved value') f.checkPingConfig.mockResolvedValueOnce(undefined as unknown as 'valid')
      else f.checkPingConfig.mockRejectedValueOnce(new Error(fault))
      const reply = await f.controller.pingNodes(f.req())
      expect(reply).toMatchObject({ ok: false, error: { code: fault === 'coreChanged' ? 'CORE_SEMANTICS_UNVERIFIED' : 'PING_FAILED' } })
      expect(f.checkPingConfig).toHaveBeenCalledOnce()
      expect(f.confirmPing).toHaveBeenCalledOnce()
      expect(f.host.launch).not.toHaveBeenCalled()
      expect(probe).not.toHaveBeenCalled()
    },
  )

  it('never splits an ordinary launch failure even when its plan passed the config check', async () => {
    const f = fixture(2, { configCheck: true })
    await f.controller.boot()
    f.host.launch.mockRejectedValueOnce(new Error('configuration test failed'))
    expect(await f.controller.pingNodes(f.req())).toMatchObject({ ok: false, error: { code: 'PING_FAILED' } })
    expect(f.checkPingConfig).toHaveBeenCalledOnce()
    expect(f.host.launch).toHaveBeenCalledOnce()
    expect(probe).not.toHaveBeenCalled()
  })

  it.each([true, false])('retains unresolved config-check ownership (known handle: %s)', async known => {
    const f = fixture(2, { configCheck: true })
    await f.controller.boot()
    const temporary = owner()
    const failure = new Error('stopFailed')
    f.checkPingConfig.mockRejectedValueOnce(known ? Object.assign(failure, { owned: temporary.handle }) : failure)
    expect(await f.controller.pingNodes(f.req())).toMatchObject({ ok: false, error: { code: 'PING_FAILED' } })
    expect(await f.controller.getStandalone()).toMatchObject({ ok: true, value: { issue: 'stopFailed' } })
    expect(await f.controller.pingNodes(f.req())).toMatchObject({ ok: false, error: { code: 'PING_FAILED' } })
    expect(f.checkPingConfig).toHaveBeenCalledOnce()
    expect(f.host.launch).not.toHaveBeenCalled()
    expect(probe).not.toHaveBeenCalled()
    const stopped = await f.controller.manageStandalone(stop)
    if (known) {
      expect(stopped).toMatchObject({ ok: true, value: { issue: null } })
      expect(temporary.handle.alive()).toBe(false)
      expect(await f.controller.pingNodes(f.req())).toMatchObject({ ok: true })
    } else {
      expect(stopped).toMatchObject({ ok: true, value: { issue: 'stopFailed' } })
      expect(await f.controller.pingNodes(f.req())).toMatchObject({ ok: false, error: { code: 'PING_FAILED' } })
      expect(f.checkPingConfig).toHaveBeenCalledOnce()
    }
  })

  it.each(['catalog edit', 'closed window'] as const)('drains a config check without launching or splitting after a %s', async cause => {
    const f = fixture(2, { configCheck: true })
    await f.controller.boot()
    const entered = deferred<AbortSignal>(), check = deferred<'valid' | 'rejected'>()
    f.checkPingConfig.mockImplementationOnce((_trusted, _plan, signal) => { entered.resolve(signal); return check.promise })
    const pending = f.controller.pingNodes(f.req())
    try {
      const signal = await untilNextTurn(entered.promise)
      expect(signal).toBeInstanceOf(AbortSignal)
      if (cause === 'catalog edit') f.state.revision++
      else {
        f.lifetime.abort()
        expect(signal).toHaveProperty('aborted', true)
        expect(await untilNextTurn(pending)).toBe('still pending')
      }
    } finally { check.resolve(cause === 'catalog edit' ? 'valid' : 'rejected') }
    expect(await pending).toMatchObject({ ok: false, error: { code: cause === 'catalog edit' ? 'REVISION_CONFLICT' : 'CANCELLED' } })
    expect(f.checkPingConfig).toHaveBeenCalledOnce()
    expect(f.host.launch).not.toHaveBeenCalled()
    expect(probe).not.toHaveBeenCalled()
  })

  it('rejects arbitrary input and starts nothing with no trusted core or no confirmation callback', async () => {
    const fresh = fixture(1, { configured: false })
    await fresh.controller.boot()
    const input = fresh.req()
    expect(await fresh.controller.pingNodes({ ...input, port: ACTIVE_PORT } as PingNodesRequest)).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(await fresh.controller.pingNodes(fresh.req(input.nodeIds[0], input.nodeIds[0].toUpperCase()))).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(await fresh.controller.pingNodes(input)).toMatchObject({ ok: false, error: { code: 'NOT_READY' } })
    expect(fresh.confirmPing).not.toHaveBeenCalled()
    expect(fresh.host.launch).not.toHaveBeenCalled()
    const noApproval = fixture(1, { approval: false })
    await noApproval.controller.boot()
    expect(await noApproval.controller.pingNodes(input)).toMatchObject({ ok: false, error: { code: 'APPROVAL_UNAVAILABLE' } })
    expect(noApproval.host.launch).not.toHaveBeenCalled()
    expect(probe).not.toHaveBeenCalled()
  })

  it('returns an unsupported row without consent or a launcher when nothing can be measured', async () => {
    const f = fixture()
    f.state.nodes[0].rawMapping['dialer-proxy'] = 'DIRECT'
    await f.controller.boot()
    expect(await f.controller.pingNodes(f.req())).toEqual({ ok: true, value: { results: [
      { nodeId: f.state.nodes[0].id, delayMs: null, status: 'unverified' },
    ] } })
    expect(f.confirmPing).not.toHaveBeenCalled()
    expect(f.host.launch).not.toHaveBeenCalled()
  })

  it.each(['declined', 'failed'] as const)('fails safely when native confirmation is %s', async mode => {
    const f = fixture()
    await f.controller.boot()
    if (mode === 'declined') f.confirmPing.mockResolvedValueOnce(false)
    else f.confirmPing.mockRejectedValueOnce(new Error('synthetic hidden detail'))
    const result = await f.controller.pingNodes(f.req())
    expect(result).toMatchObject({ ok: false, error: { code: mode === 'declined' ? 'CANCELLED' : 'APPROVAL_UNAVAILABLE', stage: 'ping' } })
    expect(JSON.stringify(result)).not.toContain('hidden detail')
    expect(f.host.launch).not.toHaveBeenCalled()
  })

  it.each(['catalog edit', 'window closed'] as const)('does not launch with a late confirmation after %s', async cause => {
    const f = fixture()
    await f.controller.boot()
    const entered = deferred<void>(), dialog = deferred<boolean>()
    f.confirmPing.mockImplementationOnce(() => { entered.resolve(); return dialog.promise })
    const request = f.controller.pingNodes(f.req())
    try {
      expect(await untilNextTurn(entered.promise)).toBeUndefined()
      if (cause === 'catalog edit') { f.state.revision++; dialog.resolve(true) }
      else f.lifetime.abort()
      expect(await untilNextTurn(request)).toMatchObject({ ok: false, error: { code: cause === 'catalog edit' ? 'REVISION_CONFLICT' : 'CANCELLED' } })
    } finally { dialog.resolve(true) }
    expect(f.host.launch).not.toHaveBeenCalled()
    expect(probe).not.toHaveBeenCalled()
  })

  it('blocks overlapping commands, runs at most eight probes, and proves stop before starting the next block', async () => {
    const f = fixture(65)
    await f.controller.boot()
    const first = owner()
    const entered = deferred<void>(), releaseProbe = deferred<void>()
    const stopping = deferred<void>(), releaseStop = deferred<void>()
    let inFlight = 0, peak = 0
    probe.mockImplementation(async () => {
      peak = Math.max(peak, ++inFlight)
      if (inFlight === 8) entered.resolve()
      await releaseProbe.promise
      inFlight--
      return ok
    })
    first.handle.stop.mockImplementationOnce(async () => { stopping.resolve(); await releaseStop.promise; first.exit() })
    f.host.launch.mockResolvedValueOnce(first.handle)
    const measuring = f.controller.pingNodes(f.req())
    try {
      expect(await untilNextTurn(entered.promise)).toBeUndefined()
      expect(probe).toHaveBeenCalledTimes(8)
      expect(await f.controller.pingNodes(f.req())).toMatchObject({ ok: false, error: { code: 'BUSY' } })
      expect(await f.controller.manageStandalone(stop)).toMatchObject({ ok: false, error: { code: 'BUSY' } })
      expect(await untilNextTurn(f.controller.getStandalone())).toMatchObject({ ok: true, value: { ports: [], phase: 'idle' } })
      releaseProbe.resolve()
      expect(await untilNextTurn(stopping.promise)).toBeUndefined()
      expect(probe).toHaveBeenCalledTimes(64)
      expect(f.host.launch).toHaveBeenCalledOnce()
      expect(await untilNextTurn(measuring)).toBe('still pending')
    } finally { releaseProbe.resolve(); releaseStop.resolve() }
    expect(await measuring).toMatchObject({ ok: true, value: { results: f.req().nodeIds.map(nodeId => ({ nodeId, ...ok })) } })
    expect(f.host.launch.mock.calls.map(([, plan]) => plan.ports.length)).toEqual([64, 1])
    expect(peak).toBe(8)
    expect(f.confirmPing).toHaveBeenCalledExactlyOnceWith(65)
    expect(first.handle.alive()).toBe(false)
    expect(f.temporaries[0].handle.stop).toHaveBeenCalledOnce()
  })

  it.each([false, true])('only retries explicit occupancy with different ports (exhausted: %s)', async exhausted => {
    const f = fixture()
    await f.controller.boot()
    f.host.launch.mockRejectedValueOnce(new Error('occupied')).mockRejectedValueOnce(new Error('occupied'))
    if (exhausted) f.host.launch.mockRejectedValueOnce(new Error('occupied'))
    const result = await f.controller.pingNodes(f.req())
    if (exhausted) expect(result).toMatchObject({ ok: false, error: { code: 'PORT_CONFLICT' } })
    else expect(result).toMatchObject({ ok: true, value: { results: [{ ...ok }] } })
    expect(f.host.launch).toHaveBeenCalledTimes(3)
    expect(new Set(f.host.launch.mock.calls.map(([, plan]) => plan.ports[0])).size).toBe(3)
    expect(f.confirmPing).toHaveBeenCalledOnce()
    expect(probe).toHaveBeenCalledTimes(exhausted ? 0 : 1)
  })

  it('refuses a changed trusted image without a probe, restart, or new trust write', async () => {
    const f = fixture(2, { running: true })
    await f.controller.boot()
    f.host.launch.mockRejectedValueOnce(new Error('coreChanged'))
    expect(await f.controller.pingNodes(f.req(f.state.nodes[1].id))).toMatchObject({ ok: false, error: { code: 'CORE_SEMANTICS_UNVERIFIED' } })
    expect(probe).not.toHaveBeenCalled()
    expect(f.host.launch).toHaveBeenCalledTimes(2)
    expect(f.store.save).not.toHaveBeenCalled()
    expect(f.normal.handle.stop).not.toHaveBeenCalled()
    expect(await f.controller.getStandalone()).toMatchObject({ ok: true, value: { phase: 'running', ports: [ACTIVE_PORT] } })
  })

  it('rechecks revision after cleanup and refuses a probe that completed against an older catalog', async () => {
    const f = fixture()
    await f.controller.boot()
    const temporary = owner()
    temporary.handle.stop.mockImplementationOnce(async () => { f.state.revision++; temporary.exit() })
    f.host.launch.mockResolvedValueOnce(temporary.handle)
    expect(await f.controller.pingNodes(f.req())).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } })
    expect(probe).toHaveBeenCalledOnce()
    expect(temporary.handle.stop).toHaveBeenCalledOnce()
  })

  it('cleans a stale startup after a revision change before making any network request', async () => {
    const f = fixture()
    await f.controller.boot()
    const temporary = owner()
    f.host.launch.mockImplementationOnce(async () => { f.state.revision++; return temporary.handle })
    expect(await f.controller.pingNodes(f.req())).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } })
    expect(probe).not.toHaveBeenCalled()
    expect(temporary.handle.stop).toHaveBeenCalledOnce()
  })

  it('withdraws an in-flight probe immediately after loss and never publishes its late reply', async () => {
    const f = fixture(2, { running: true })
    await f.controller.boot()
    const temporary = owner()
    f.host.launch.mockResolvedValueOnce(temporary.handle)
    const entered = deferred<AbortSignal>(), late = deferred<Awaited<ReturnType<PingProbe>>>()
    probe.mockImplementationOnce((_port, signal) => { entered.resolve(signal); return late.promise })
    const measuring = f.controller.pingNodes(f.req(f.state.nodes[1].id))
    try {
      const signal = await untilNextTurn(entered.promise)
      expect(signal).toBeInstanceOf(AbortSignal)
      temporary.lose()
      expect(signal).toHaveProperty('aborted', true)
      expect(await untilNextTurn(measuring)).toMatchObject({ ok: false, error: { code: 'PING_FAILED' } })
    } finally { late.resolve({ status: 'ok', delayMs: 123 }) }
    expect(temporary.handle.stop).toHaveBeenCalledOnce()
    expect(f.normal.handle.stop).not.toHaveBeenCalled()
    expect(await f.controller.pingNodes(f.req(f.state.nodes[1].id))).toMatchObject({ ok: true, value: { results: [{ ...ok }] } })
  })

  it('does not wait for unreadable queued draft proof when temporary supervision is lost', async () => {
    const f = fixture()
    await f.controller.boot()
    const temporary = owner(), entered = deferred<void>(), read = deferred<AppState>()
    f.host.launch.mockImplementationOnce(async () => {
      f.repository.read.mockImplementationOnce(() => { entered.resolve(); return read.promise })
      return temporary.handle
    })
    const measuring = f.controller.pingNodes(f.req())
    try {
      expect(await untilNextTurn(entered.promise)).toBeUndefined()
      temporary.lose()
      expect(await untilNextTurn(measuring)).toMatchObject({ ok: false, error: { code: 'PING_FAILED' } })
    } finally { read.resolve(f.state) }
    expect(probe).not.toHaveBeenCalled()
    expect(temporary.handle.stop).toHaveBeenCalledOnce()
  })

  it('retains an unresolved stop even when the stop call resolved and allows explicit cleanup', async () => {
    const f = fixture(2, { running: true })
    await f.controller.boot()
    const temporary = owner()
    f.host.launch.mockResolvedValueOnce(temporary.handle)
    temporary.handle.stop.mockResolvedValueOnce(undefined)
    const request = f.req(f.state.nodes[1].id)
    expect(await f.controller.pingNodes(request)).toMatchObject({ ok: false, error: { code: 'PING_FAILED' } })
    expect(await f.controller.getStandalone()).toMatchObject({ ok: true, value: { phase: 'running', issue: 'stopFailed', ports: [ACTIVE_PORT] } })
    expect(await f.controller.pingNodes(request)).toMatchObject({ ok: false, error: { code: 'PING_FAILED' } })
    for (const command of [{ action: 'restart', expectedRevision: request.expectedRevision }, { action: 'forgetCore' }] as const) {
      expect(await f.controller.manageStandalone(command)).toMatchObject({ ok: true, value: { issue: 'stopFailed', ports: [ACTIVE_PORT] } })
    }
    expect(f.host.launch).toHaveBeenCalledTimes(2)
    expect(f.store.save).not.toHaveBeenCalled()
    expect(f.normal.handle.stop).not.toHaveBeenCalled()
    expect(await f.controller.manageStandalone(stop)).toMatchObject({ ok: true, value: { phase: 'stopped', issue: null, ports: [] } })
    expect(temporary.handle.stop).toHaveBeenCalledTimes(2)
    expect(f.normal.handle.stop).toHaveBeenCalledOnce()
    expect(await f.controller.pingNodes(request)).toMatchObject({ ok: true })
  })

  it('retains a partial launcher owner and checks both owners on quit even if the first quit fails', async () => {
    const f = fixture(2, { running: true })
    await f.controller.boot()
    const temporary = owner()
    f.host.launch.mockRejectedValueOnce(Object.assign(new Error('stopFailed'), { owned: temporary.handle }))
    const request = f.req(f.state.nodes[1].id)
    expect(await f.controller.pingNodes(request)).toMatchObject({ ok: false, error: { code: 'PING_FAILED' } })
    expect(probe).not.toHaveBeenCalled()
    expect(temporary.handle.stop).not.toHaveBeenCalled()
    temporary.handle.stop.mockRejectedValueOnce(new Error('synthetic hidden stop detail'))
    await expect(f.controller.shutdown()).rejects.toThrow(/^stopFailed$/)
    expect(f.normal.handle.alive()).toBe(false)
    expect(temporary.handle.alive()).toBe(true)
    await f.controller.shutdown()
    expect(temporary.handle.alive()).toBe(false)
    expect(temporary.handle.stop).toHaveBeenCalledTimes(2)
    expect(f.normal.handle.stop).toHaveBeenCalledOnce()
  })

  it('does not forget unknown ownership or grant another launch after a partial failure', async () => {
    const f = fixture()
    await f.controller.boot()
    f.host.launch.mockRejectedValueOnce(new Error('stopFailed'))
    expect(await f.controller.pingNodes(f.req())).toMatchObject({ ok: false, error: { code: 'PING_FAILED' } })
    expect(await f.controller.manageStandalone(stop)).toMatchObject({ ok: true, value: { issue: 'stopFailed', ports: [] } })
    expect(await f.controller.pingNodes(f.req())).toMatchObject({ ok: false, error: { code: 'PING_FAILED' } })
    expect(f.host.launch).toHaveBeenCalledOnce()
    await expect(f.controller.shutdown()).rejects.toThrow(/^stopFailed$/)
  })

  it('aborts and drains a late temporary launch before allowing quit', async () => {
    const f = fixture(2, { running: true })
    await f.controller.boot()
    const temporary = owner()
    const entered = deferred<AbortSignal>(), launch = deferred<OwnedCore>()
    f.host.launch.mockImplementationOnce((_core, _plan, signal) => { entered.resolve(signal); return launch.promise })
    const request = f.controller.pingNodes(f.req(f.state.nodes[1].id))
    const signal = await entered.promise
    const quit = f.controller.shutdown()
    try {
      expect(signal.aborted).toBe(true)
      expect(f.controller.shutdown()).toBe(quit)
      expect(await untilNextTurn(quit)).toBe('still pending')
    } finally { launch.resolve(temporary.handle) }
    expect(await request).toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
    await quit
    expect(probe).not.toHaveBeenCalled()
    expect(temporary.handle.stop).toHaveBeenCalledOnce()
    expect(f.normal.handle.stop).toHaveBeenCalledOnce()
  })

  it.each(['launch', 'cleanup', 'final draft read'] as const)('expires a late %s even before the batch timer runs', async phase => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const entered = deferred<void>(), finish = deferred<void>()
    const f = fixture(phase === 'cleanup' ? 65 : 1)
    const temporary = owner()
    try {
      await f.controller.boot()
      f.host.launch.mockImplementationOnce(async () => {
        if (phase === 'launch') { entered.resolve(); await finish.promise }
        return temporary.handle
      })
      temporary.handle.stop.mockImplementationOnce(async () => {
        if (phase === 'cleanup') { entered.resolve(); await finish.promise }
        temporary.exit()
        if (phase === 'final draft read') {
          f.repository.read.mockImplementationOnce(async () => {
            entered.resolve()
            await finish.promise
            return structuredClone(f.state)
          })
        }
      })
      const pending = f.controller.pingNodes(f.req())
      expect(await untilNextTurn(entered.promise)).toBeUndefined()
      expect(vi.getTimerCount()).toBe(1)
      clock.mockReturnValue(90_000) // only the monotonic clock advances
      expect(await untilNextTurn(pending)).toBe('still pending')
      finish.resolve()
      expect(await untilNextTurn(pending)).toMatchObject({ ok: false, error: { code: 'PING_FAILED' } })
      expect(f.host.launch).toHaveBeenCalledOnce()
      expect(probe).toHaveBeenCalledTimes(phase === 'cleanup' ? 64 : phase === 'launch' ? 0 : 1)
      expect(temporary.handle.stop).toHaveBeenCalledOnce()
      expect(temporary.handle.alive()).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
    } finally { finish.resolve(); clock.mockRestore(); vi.useRealTimers() }
  })

  it('shares the original budget across chunks and does not split a late conclusive rejection', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const entered = deferred<AbortSignal>(), check = deferred<'rejected'>()
    const f = fixture(66, { configCheck: true })
    try {
      await f.controller.boot()
      f.checkPingConfig.mockImplementationOnce(async () => { clock.mockReturnValue(80_000); return 'valid' })
      f.checkPingConfig.mockImplementationOnce((_trusted, _plan, signal) => { entered.resolve(signal); return check.promise })
      const pending = f.controller.pingNodes(f.req())
      const signal = await untilNextTurn(entered.promise)
      expect(signal).toBe(f.checkPingConfig.mock.calls[0]?.[2])
      expect(vi.getTimerCount()).toBe(1)
      expect(f.temporaries[0].handle.alive()).toBe(false)
      expect(probe).toHaveBeenCalledTimes(64)
      clock.mockReturnValue(90_001)
      check.resolve('rejected')
      expect(await untilNextTurn(pending)).toMatchObject({ ok: false, error: { code: 'PING_FAILED' } })
      expect(signal).toHaveProperty('aborted', true)
      expect(f.checkPingConfig.mock.calls.map(([, plan]) => plan.ports.length)).toEqual([64, 2])
      expect(f.host.launch).toHaveBeenCalledOnce()
      expect(f.confirmPing).toHaveBeenCalledExactlyOnceWith(66)
      expect(vi.getTimerCount()).toBe(0)
    } finally { check.resolve('rejected'); clock.mockRestore(); vi.useRealTimers() }
  })

  it('bounds the entire approved batch and releases the core even if a probe never cooperates', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const f = fixture()
    const entered = deferred<void>(), late = deferred<Awaited<ReturnType<PingProbe>>>()
    try {
      await f.controller.boot()
      probe.mockImplementationOnce(() => { entered.resolve(); return late.promise })
      const request = f.controller.pingNodes(f.req())
      expect(await untilNextTurn(entered.promise)).toBeUndefined()
      await vi.advanceTimersByTimeAsync(89_999)
      expect(await untilNextTurn(request)).toBe('still pending')
      expect(f.temporaries[0].handle.alive()).toBe(true)
      await vi.advanceTimersByTimeAsync(1)
      const result = await untilNextTurn(request)
      // The frozen IPC contract provides one canonical batch-failure message;
      // the exact timing and cleanup above/below distinguish deadline expiry.
      expect(result).toEqual({ ok: false, error: {
        code: 'PING_FAILED', stage: 'ping', retryable: true, safeMessage: '未能安全完成节点测速，请检查独立内核并重试。',
      } })
      expect(ManagerApiSchemas.pingNodes.response.safeParse(result).success).toBe(true)
      expect(f.temporaries[0].handle.stop).toHaveBeenCalledOnce()
      expect(f.temporaries[0].handle.alive()).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
    } finally { late.resolve(ok); vi.useRealTimers() }
  })
})
