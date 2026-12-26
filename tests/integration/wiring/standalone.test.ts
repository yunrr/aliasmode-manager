import { describe, expect, it, vi } from 'vitest'
import { createCommittedRepository, createManagerApi } from '../../../src/main/bindings/manager-api.js'
import { createStandaloneController } from '../../../src/main/standalone/controller.js'
import type { CoreHost, OwnedCore } from '../../../src/main/standalone/windows.js'
import type { SubscriptionLoader, SubscriptionPayload } from '../../../src/main/subscriptions/import.js'
import { safeError, type ApiResult, type NodePingBatchDto, type StandaloneStatus } from '../../../src/shared/contracts.js'
import { deferred, fakeStandalone, harness, id, payload, seed, url, value } from './fixture.js'

const denied = (code: string) => ({ ok: false, error: { code } })
const save = { expectedRevision: 0, subscriptionName: '另一个源', url: 'https://other.example.invalid/synthetic' }
const binding = { expectedRevision: 0, binding: { port: 21001, label: '', nodeId: null } }
const ping = { expectedRevision: 0, nodeIds: [id(3), id(2)] }
const stop = { action: 'stop' } as const
const setRoute = { expectedRevision: 0, route: { mode: 'local', protocol: 'http', port: 31001 } } as const
const loaded = { ok: true, value: payload } as const
const measured: ApiResult<NodePingBatchDto> = {
  ok: true, value: { results: [{ nodeId: id(3), status: 'ok', delayMs: 21 }, { nodeId: id(2), status: 'timeout', delayMs: null }] },
}

async function setup() {
  const h = await harness()
  const standalone = fakeStandalone()
  const loader = vi.fn<SubscriptionLoader>().mockResolvedValue(loaded)
  const repository = createCommittedRepository(h.backing, h.snapshot)
  let window = new AbortController()
  const app = createManagerApi({ repository, loadSubscription: loader, standalone, getWindowSignal: () => window.signal })
  return { ...h, ...app, standalone, loader, closeWindow: () => window.abort(), replaceWindow: () => { window = new AbortController() } }
}

function ownedCore() {
  let alive = true
  const supervision = new AbortController()
  return {
    alive: () => alive,
    supervisionLost: supervision.signal,
    stop: vi.fn(async () => { alive = false; supervision.abort() }),
  } satisfies OwnedCore
}

async function setupRuntime(configured = true) {
  const initial = seed()
  const bound = { id: id(8), port: 21000, nodeId: id(2), label: '原名称' }
  const unbound = { id: id(9), port: 21001, nodeId: null, label: '未绑定' }
  initial.portBindings.push(bound, unbound)
  const h = await harness(initial)
  const repository = createCommittedRepository(h.backing, h.snapshot)
  const core = { path: 'C:/synthetic/mihomo.exe', sha256: 'a'.repeat(64) }
  const host = {
    inspect: vi.fn<CoreHost['inspect']>().mockResolvedValue(core),
    launch: vi.fn<CoreHost['launch']>(),
  }
  const original = ownedCore()
  host.launch.mockResolvedValueOnce(original)
  const confirmTrust = vi.fn(async () => false)
  const standalone = createStandaloneController({
    repository, host, confirmTrust, setTray: () => true, pickCore: async () => null,
    store: { load: async () => ({ core: configured ? core : null, closeToTray: true }), save: vi.fn() },
  })
  const loader = vi.fn<SubscriptionLoader>().mockResolvedValue(loaded)
  let window = new AbortController()
  const app = createManagerApi({ repository, loadSubscription: loader, standalone, getWindowSignal: () => window.signal })
  await app.boot()
  return { ...h, ...app, host, original, confirmTrust, loader, bound, unbound, closeWindow: () => window.abort(), replaceWindow: () => { window = new AbortController() } }
}

describe('applying a saved listener plan', () => {
  it('ignores metadata, reorder, unbound edits, no-ops and catalog refresh, but applies a new target and releases the last listener', async () => {
    const h = await setupRuntime()
    const withMetadata = { ...h.bound, label: '新名称', group: '分组', description: '备注' }
    expect(value(await h.api.saveBinding({ expectedRevision: 0, binding: withMetadata })).bindingApply).toBeUndefined()
    expect(value(await h.api.saveBinding({ expectedRevision: 1, binding: { ...h.unbound, port: 21002 } })).bindingApply).toBeUndefined()
    expect(value(await h.api.moveBinding({ expectedRevision: 2, bindingId: h.bound.id, anchorId: h.unbound.id, position: 'after' })))
      .toMatchObject({ revision: 3, portBindings: [{ id: h.unbound.id }, { id: h.bound.id }] })
    const unchanged = value(await h.api.saveBinding({ expectedRevision: 3, binding: withMetadata }))
    expect(unchanged.revision).toBe(3)
    expect(unchanged).not.toHaveProperty('bindingApply')
    expect(h.files.writeAtomic).toHaveBeenCalledTimes(4)
    h.loader.mockResolvedValueOnce({ ok: true, value: { ...payload, proxies: payload.proxies.map(node => ({ ...node, port: 1081 })) } })
    const refreshed = value(await h.api.updateSubscriptions({ expectedRevision: 3, id: id(1) }))
    expect(refreshed.results).toEqual([{ id: id(1), ok: true, error: null }])
    expect(refreshed.state.revision).toBe(4)
    expect(value(await h.api.getStandalone()).pendingChanges).toBe(true)
    const metadataOnly = value(await h.api.saveBinding({ expectedRevision: 4, binding: { ...withMetadata, label: '再次更名' } }))
    expect(metadataOnly.revision).toBe(5)
    expect(metadataOnly).not.toHaveProperty('bindingApply')
    expect(h.host.launch).toHaveBeenCalledOnce()
    expect(h.host.inspect).toHaveBeenCalledOnce()
    expect(h.original.stop).not.toHaveBeenCalled()

    const next = ownedCore()
    h.host.launch.mockImplementationOnce(async (_core, plan) => {
      expect(h.original.alive()).toBe(false)
      expect((await h.open()).snapshot.revision).toBe(6)
      expect(plan.ports).toEqual([h.bound.port])
      return next
    })
    const target = refreshed.state.nodes.find(node => node.name === '乙')!
    const rebound = value(await h.api.selectNode({ expectedRevision: 5, bindingId: h.bound.id, nodeId: target.id }))
    expect(rebound.bindingApply).toEqual({ outcome: 'applied', issue: null })
    expect(rebound.portBindings[1].nodeId).toBe(target.id)
    expect(h.original.stop).toHaveBeenCalledOnce()
    expect(value(await h.api.getStandalone())).toMatchObject({ ports: [h.bound.port], pendingChanges: false })
    expect(value(await h.api.deleteBinding({ expectedRevision: 6, bindingId: h.bound.id }))).toMatchObject({
      revision: 7, portBindings: [{ id: h.unbound.id }], bindingApply: { outcome: 'applied', issue: null },
    })
    expect(next.stop).toHaveBeenCalledOnce()
    expect(next.alive()).toBe(false)
    expect(h.host.launch).toHaveBeenCalledTimes(2)
    expect(value(await h.api.getStandalone())).toMatchObject({ phase: 'idle', ports: [], pendingChanges: false })
    expect(value(await h.api.getState())).not.toHaveProperty('bindingApply')
    await h.shutdown()
  })

  it.each([true, false])('retains the gate across window closure while the binding write settles (durable: %s)', async durable => {
    const h = await setupRuntime()
    const write = deferred<void>()
    const writeAtomic = h.files.writeAtomic.getMockImplementation()!
    h.files.writeAtomic.mockImplementationOnce(async (path, bytes) => {
      await write.promise
      if (!durable) throw new Error('synthetic write failure')
      await writeAtomic(path, bytes)
    })
    const next = ownedCore()
    const entered = deferred<AbortSignal>()
    const launch = deferred<OwnedCore>()
    h.host.launch.mockImplementationOnce((_core, _plan, signal) => { entered.resolve(signal!); return launch.promise })
    const editing = h.api.saveBinding({ expectedRevision: 0, binding: { ...h.bound, port: 21100 } })
    await vi.waitFor(() => expect(h.files.writeAtomic).toHaveBeenCalledTimes(2))
    expect(value(await h.api.getState()).revision).toBe(0)
    expect(h.original.stop).not.toHaveBeenCalled()
    h.closeWindow()
    h.replaceWindow()
    expect(await h.api.manageStandalone(stop)).toMatchObject(denied('BUSY'))
    write.resolve()
    if (durable) {
      expect((await entered.promise).aborted).toBe(false)
      expect(await h.api.manageStandalone(stop)).toMatchObject(denied('BUSY'))
      expect(value(await h.api.getState()).revision).toBe(1)
      launch.resolve(next)
      expect(value(await editing).bindingApply).toEqual({ outcome: 'applied', issue: null })
      expect(value(await h.api.getStandalone()).ports).toEqual([21100])
    } else {
      expect(await editing).toMatchObject(denied('STORAGE_WRITE_FAILED'))
      expect(h.host.launch).toHaveBeenCalledOnce()
      expect(h.original.stop).not.toHaveBeenCalled()
    }
    expect((await h.open()).snapshot.revision).toBe(Number(durable))
    await h.shutdown()
  })

  it('cancels committed apply on app quit and releases the late child without publishing its ports', async () => {
    const h = await setupRuntime()
    const entered = deferred<AbortSignal>()
    const launch = deferred<OwnedCore>()
    const next = ownedCore()
    h.host.launch.mockImplementationOnce((_core, _plan, signal) => { entered.resolve(signal!); return launch.promise })
    const saving = h.api.saveBinding({ expectedRevision: 0, binding: { ...h.bound, port: 21100 } })
    const signal = await entered.promise
    const closed = vi.fn()
    const shutdown = h.shutdown().then(closed)
    expect(signal.aborted).toBe(true)
    expect(closed).not.toHaveBeenCalled()
    expect(await h.api.getStandalone()).toMatchObject(denied('NOT_READY'))
    launch.resolve(next)
    expect(value(await saving)).toMatchObject({ revision: 1, bindingApply: { outcome: 'failed', issue: 'cancelled' } })
    await shutdown
    expect(next.stop).toHaveBeenCalledOnce()
    expect(next.alive()).toBe(false)
    expect((await h.open()).snapshot.portBindings[0].port).toBe(21100)
  })

  it('reports unconfigured without inspecting or requesting core trust', async () => {
    const h = await setupRuntime(false)
    const saved = value(await h.api.saveBinding({ expectedRevision: 0, binding: { ...h.bound, port: 21100 } }))
    expect(saved).toMatchObject({ revision: 1, bindingApply: { outcome: 'unconfigured', issue: null } })
    expect(h.host.inspect).not.toHaveBeenCalled()
    expect(h.host.launch).not.toHaveBeenCalled()
    expect(h.confirmTrust).not.toHaveBeenCalled()
    await h.shutdown()
  })

  it('keeps committed state when startup fails, bounds the receipt and permits explicit recovery', async () => {
    const h = await setupRuntime()
    const detail = 'C:/synthetic/private-diagnostic.exe'
    h.host.launch.mockRejectedValueOnce(new Error(detail))
    const saved = value(await h.api.saveBinding({ expectedRevision: 0, binding: { ...h.bound, port: 21100 } }))
    expect(saved).toMatchObject({ revision: 1, bindingApply: { outcome: 'failed', issue: 'launchFailed' } })
    expect(JSON.stringify(saved)).not.toContain(detail)
    expect((await h.open()).snapshot.portBindings[0].port).toBe(21100)
    expect(h.original.alive()).toBe(false)
    expect(value(await h.api.getStandalone())).toMatchObject({ phase: 'error', ports: [], pendingChanges: true })
    h.host.launch.mockResolvedValueOnce(ownedCore())
    expect(value(await h.api.manageStandalone({ action: 'restart', expectedRevision: 1 }))).toMatchObject({ ports: [21100], pendingChanges: false })
    expect(h.confirmTrust).not.toHaveBeenCalled()
    await h.shutdown()
  })
})

describe('shared lifecycle/effect gate', () => {
  it('does not admit any effect until boot settles, keeps state readable and boots only once', async () => {
    const h = await setup()
    const boot = deferred<void>()
    h.standalone.boot.mockReturnValueOnce(boot.promise)
    const pending = h.boot()
    expect(h.boot()).toBe(pending)
    expect(value(await h.api.getState()).revision).toBe(0)
    expect(await Promise.all([
      h.api.getStandalone(), h.api.manageStandalone(stop), h.api.pingNodes(ping),
      h.api.saveSubscription(save), h.api.saveBinding(binding), h.api.setSubscriptionRoute(setRoute),
    ])).toMatchObject(Array.from({ length: 6 }, () => denied('NOT_READY')))
    expect(h.loader).not.toHaveBeenCalled()
    expect(h.standalone.manageStandalone).not.toHaveBeenCalled()
    expect(h.standalone.pingNodes).not.toHaveBeenCalled()
    expect(h.files.writeAtomic).toHaveBeenCalledTimes(1)
    boot.resolve()
    await pending
    expect(await h.api.manageStandalone(stop)).toMatchObject({ ok: true })
    expect(h.standalone.boot).toHaveBeenCalledTimes(1)
  })

  it('owns one slot through real ping, editing and restart work in both directions, without gating reads', async () => {
    const h = await setup()
    await h.boot()
    const work = deferred<ApiResult<NodePingBatchDto>>()
    h.standalone.pingNodes.mockReturnValueOnce(work.promise)
    expect(await h.api.pingNodes({ ...ping, nodeIds: [id(2), id(2)] })).toMatchObject(denied('INVALID_REQUEST'))
    const forbiddenOptions = { ...ping, port: 12345 }
    expect(await h.api.pingNodes(forbiddenOptions)).toMatchObject(denied('INVALID_REQUEST'))
    expect(h.standalone.pingNodes).not.toHaveBeenCalled()
    const measuring = h.api.pingNodes(ping)
    expect(await Promise.all([
      h.api.pingNodes(ping), h.api.manageStandalone({ action: 'restart', expectedRevision: 0 }),
      h.api.saveBinding(binding), h.api.updateSubscriptions({ expectedRevision: 0 }),
      h.api.deleteSubscription({ expectedRevision: 0, id: id(1) }), h.api.setSubscriptionRoute(setRoute),
    ])).toMatchObject(Array.from({ length: 6 }, () => denied('BUSY')))
    expect(value(await h.api.getState()).revision).toBe(0)
    expect(await h.api.getStandalone()).toMatchObject({ ok: true })
    expect(h.loader).not.toHaveBeenCalled()
    expect(h.standalone.manageStandalone).not.toHaveBeenCalled()
    work.resolve(measured)
    expect(await measuring).toEqual(measured)
    expect(h.standalone.pingNodes).toHaveBeenCalledExactlyOnceWith(ping)
    expect(h.files.writeAtomic).toHaveBeenCalledTimes(1)

    const command = deferred<ApiResult<StandaloneStatus>>()
    h.standalone.manageStandalone.mockReturnValueOnce(command.promise)
    const stopping = h.api.manageStandalone(stop)
    expect(await h.api.saveBinding(binding)).toMatchObject(denied('BUSY'))
    expect(await h.api.saveSubscription(save)).toMatchObject(denied('BUSY'))
    expect(await h.api.pingNodes(ping)).toMatchObject(denied('BUSY'))
    command.resolve(await h.api.getStandalone())
    expect(await stopping).toMatchObject({ ok: true })

    const downloading = deferred<ApiResult<SubscriptionPayload>>()
    h.loader.mockReturnValueOnce(downloading.promise)
    const importing = h.api.saveSubscription(save)
    await vi.waitFor(() => expect(h.loader).toHaveBeenCalledTimes(1))
    expect(await h.api.manageStandalone(stop)).toMatchObject(denied('BUSY'))
    expect(await h.api.pingNodes(ping)).toMatchObject(denied('BUSY'))
    expect(await h.api.saveBinding(binding)).toMatchObject(denied('BUSY'))
    downloading.resolve(loaded)
    expect(value(await importing).revision).toBe(1)
    expect(value(await h.api.saveBinding({ ...binding, expectedRevision: 1 })).revision).toBe(2)
  })

  it('rejects malformed, thrown and secret-bearing results without losing useful fixed errors', async () => {
    const h = await setup()
    await h.boot()
    const marker = 'C:/synthetic/secret.exe'
    const extraFields = { action: 'chooseCore', expectedRevision: 0, path: marker } as const
    expect(await h.api.manageStandalone(extraFields)).toMatchObject(denied('INVALID_REQUEST'))
    expect(h.standalone.manageStandalone).not.toHaveBeenCalled()
    const actual = value(await h.api.getStandalone())
    const extras = { ...actual, corePath: marker }
    h.standalone.getStandalone.mockResolvedValueOnce({ ok: true, value: extras }).mockRejectedValueOnce(new Error(marker))
    h.standalone.manageStandalone.mockResolvedValueOnce({ ok: false, error: safeError('REVISION_CONFLICT', 'validation', '') })
    expect(await h.api.getStandalone()).toMatchObject(denied('INTERNAL_ERROR'))
    expect(await h.api.getStandalone()).toMatchObject(denied('INTERNAL_ERROR'))
    expect(await h.api.manageStandalone(stop)).toMatchObject(denied('REVISION_CONFLICT'))

    const row = (nodeId: string) => ({ nodeId, status: 'ok' as const, delayMs: 13 })
    for (const results of [[row(id(3))], [row(id(3)), row(id(2)), row(id(4))], [row(id(3)), row(id(4))], [row(id(2)), row(id(3))]]) {
      h.standalone.pingNodes.mockResolvedValueOnce({ ok: true, value: { results } })
      expect(await h.api.pingNodes(ping)).toMatchObject(denied('INTERNAL_ERROR'))
    }
    h.standalone.pingNodes.mockResolvedValueOnce({ ok: false, error: { ...safeError('CANCELLED', 'ping', ''), safeMessage: marker } })
    h.standalone.pingNodes.mockRejectedValueOnce(new Error(marker))
    for (const result of [await h.api.pingNodes(ping), await h.api.pingNodes(ping)]) {
      expect(result).toMatchObject(denied('INTERNAL_ERROR'))
      expect(JSON.stringify(result)).not.toContain(marker)
    }
    h.standalone.pingNodes.mockResolvedValueOnce(measured)
    expect(await h.api.pingNodes(ping)).toEqual(measured)
  })

  it('retires a closed window download and ignores a late payload when the next window edits', async () => {
    const h = await setup()
    await h.boot()
    const late = deferred<ApiResult<SubscriptionPayload>>()
    h.loader.mockReturnValueOnce(late.promise)
    const imported = h.api.saveSubscription(save)
    await vi.waitFor(() => expect(h.loader).toHaveBeenCalledTimes(1))
    const signal = h.loader.mock.calls[0][1]
    h.closeWindow()
    expect(signal.aborted).toBe(true)
    expect(await imported).toMatchObject(denied('CANCELLED'))
    h.replaceWindow()
    expect(value(await h.api.saveBinding(binding)).revision).toBe(1)
    late.resolve(loaded)
    const snapshot = (await h.open()).snapshot
    expect(snapshot.revision).toBe(1)
    expect(snapshot.sources.map(source => source.url)).toEqual([url])
    expect(h.files.writeAtomic).toHaveBeenCalledTimes(2)
  })

  it('cancels a stuck download on quit while still awaiting native release', async () => {
    const h = await setup()
    await h.boot()
    const late = deferred<ApiResult<SubscriptionPayload>>()
    h.loader.mockReturnValueOnce(late.promise)
    const importWork = h.api.updateSubscriptions({ expectedRevision: 0 })
    await vi.waitFor(() => expect(h.loader).toHaveBeenCalledTimes(1))
    const cleanup = deferred<void>()
    h.standalone.shutdown.mockReturnValueOnce(cleanup.promise)
    const completed = vi.fn()
    const quit = h.shutdown().then(completed)
    expect(h.loader.mock.calls[0][1].aborted).toBe(true)
    expect(h.standalone.shutdown).toHaveBeenCalledTimes(1)
    expect(await importWork).toMatchObject(denied('CANCELLED'))
    expect(completed).not.toHaveBeenCalled()
    expect(await h.api.saveBinding(binding)).toMatchObject(denied('NOT_READY'))
    cleanup.resolve()
    await quit
    expect(completed).toHaveBeenCalledTimes(1)
    late.resolve(loaded)
    expect((await h.open()).snapshot.revision).toBe(0)
    expect(h.files.writeAtomic).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])('waits for the actual save outcome after cancellation (saved: %s)', async (saved) => {
    const h = await setup()
    await h.boot()
    const write = deferred<void>()
    const writeAtomic = h.files.writeAtomic.getMockImplementation()!
    h.files.writeAtomic.mockImplementationOnce(async (path, bytes) => {
      await write.promise
      if (!saved) throw new Error('synthetic write failure')
      await writeAtomic(path, bytes)
    })
    const importWork = h.api.saveSubscription(save)
    await vi.waitFor(() => expect(h.files.writeAtomic).toHaveBeenCalledTimes(2))
    expect(value(await h.api.getState()).revision).toBe(0)
    expect(await h.api.getStandalone()).toMatchObject({ ok: true })
    expect(await h.api.manageStandalone(stop)).toMatchObject(denied('BUSY'))
    h.closeWindow()
    const completed = vi.fn()
    const quit = h.shutdown().then(completed)
    expect(h.standalone.shutdown).toHaveBeenCalledTimes(1)
    expect(await h.api.saveBinding(binding)).toMatchObject(denied('NOT_READY'))
    expect(completed).not.toHaveBeenCalled()
    write.resolve()
    expect(await importWork).toMatchObject(saved ? { ok: true, value: { revision: 1 } } : denied('STORAGE_WRITE_FAILED'))
    await quit
    expect(completed).toHaveBeenCalledTimes(1)
    expect(value(await h.api.getState()).revision).toBe(Number(saved))
    expect((await h.open()).snapshot.revision).toBe(Number(saved))
  })
})
