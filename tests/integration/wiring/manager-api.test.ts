import type { IpcMainInvokeEvent } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { createCommittedRepository, createManagerApi } from '../../../src/main/bindings/manager-api.js'
import { dispatchManagerIpc } from '../../../src/main/ipc.js'
import type { ApplyBindingChanges } from '../../../src/main/standalone/controller.js'
import { validatePingTarget } from '../../../src/main/standalone/ping-target.js'
import type { SubscriptionLoader } from '../../../src/main/subscriptions/import.js'
import { safeError } from '../../../src/shared/contracts.js'
import { IPC_CHANNELS, type ManagerMethod } from '../../../src/shared/ipc-channels.js'
import { DEFAULT_PING_URL, PING_PRESETS } from '../../../src/shared/ping-target.js'
import { createInitialAppState } from '../../../src/shared/state.js'
import { credentials, fakeStandalone, harness, id, payload, seed, server, url, value } from './fixture.js'

vi.mock('../../../src/main/standalone/ping-target.js', () => ({ validatePingTarget: vi.fn() }))

const denied = (code: string) => ({ ok: false, error: { code } })
const documentUrl = 'file:///synthetic/out/renderer/index.html'
function event(top = true, frameUrl = documentUrl) {
  const mainFrame = { url: frameUrl }
  return { sender: { mainFrame }, senderFrame: top ? mainFrame : { url: frameUrl } } as unknown as IpcMainInvokeEvent
}

async function setup(initial = seed(), applyBindingChanges?: ApplyBindingChanges) {
  const h = await harness(initial)
  const loader = vi.fn<SubscriptionLoader>().mockResolvedValue({ ok: true, value: payload })
  const standalone = { ...fakeStandalone(), applyBindingChanges }
  const repository = createCommittedRepository(h.backing, h.snapshot)
  const app = createManagerApi({ repository, loadSubscription: loader, standalone })
  await app.boot()
  const invoke = (method: ManagerMethod, input: unknown, from = event()) => dispatchManagerIpc(method, from, input, app.api, documentUrl)
  return { ...h, ...app, invoke, loader, standalone }
}

describe('independent Manager API seam', () => {
  it('exposes exactly the contract, projects only safe DTO fields and can reopen without startup effects', async () => {
    const initial = seed()
    initial.sources[0].subscriptionName = url
    initial.nodes[0].rawMapping.password = credentials
    initial.nodes[2].name = 'C:/synthetic/secret.exe'
    initial.nodes[2].rawMapping.name = initial.nodes[2].name
    initial.portBindings.push({ id: id(9), port: 21001, label: `secret=${credentials}`, nodeId: id(2) })
    const h = await setup(initial)
    const response = value(await h.api.getState())
    expect(Object.keys(h.api).sort()).toEqual(Object.keys(IPC_CHANNELS).sort())
    expect(response.sources[0]).toMatchObject({ subscriptionName: '订阅名称已隐藏', nodeCount: 3 })
    expect(response.nodes.find(node => node.id === id(2))).toMatchObject({ sourceId: id(1), protocol: 'socks5', boundPortCount: 1 })
    expect(response.nodes.find(node => node.id === id(4))?.name).toBe('节点名称已隐藏')
    expect(response.portBindings[0]).toMatchObject({ label: '标签内容已隐藏', draftTarget: { nodeId: id(2), sourceName: '订阅名称已隐藏' } })
    for (const hidden of [url, server, credentials, 'secret.exe', 'rawMapping', 'password']) expect(JSON.stringify(response)).not.toContain(hidden)
    expect(Buffer.from(h.persistedBytes()!).toString()).not.toContain(credentials)
    expect(await h.invoke('getState', {})).toEqual({ ok: true, value: response })
    const reopened = await h.open()
    const restored = createManagerApi({ repository: createCommittedRepository(reopened.backing, reopened.snapshot), loadSubscription: h.loader, standalone: h.standalone })
    expect(value(await restored.api.getState())).toEqual(response)
    expect(h.loader).not.toHaveBeenCalled()
    expect(h.standalone.manageStandalone).not.toHaveBeenCalled()
    expect(h.standalone.pingNodes).not.toHaveBeenCalled()
    expect(h.files.writeAtomic).toHaveBeenCalledTimes(1)
  })

  it('rejects unknown methods, non-primary frames, nonmatching URLs and unexpected request fields before effects', async () => {
    const h = await setup(createInitialAppState())
    const request = { expectedRevision: 0, subscriptionName: '合成源', url }
    expect(await h.invoke('saveSubscription', request, event(false))).toMatchObject(denied('INVALID_REQUEST'))
    expect(await h.invoke('saveSubscription', request, event(true, `${documentUrl}#other`))).toMatchObject(denied('INVALID_REQUEST'))
    expect(await h.invoke('constructor' as ManagerMethod, {})).toMatchObject(denied('INVALID_REQUEST'))
    expect(await h.invoke('saveSubscription', { ...request, extra: true })).toMatchObject(denied('INVALID_REQUEST'))
    expect(await h.invoke('saveSubscription', { expectedRevision: 0, subscriptionName: '未给链接' })).toMatchObject(denied('INVALID_REQUEST'))
    expect(await h.api.saveSubscription({ ...request, extra: true } as typeof request)).toMatchObject(denied('INVALID_REQUEST'))
    expect(await h.invoke('getState', { extra: true })).toMatchObject(denied('INVALID_REQUEST'))
    expect(h.loader).not.toHaveBeenCalled()
    expect(h.files.writeAtomic).toHaveBeenCalledTimes(1)
  })

  it('imports only from the injected loader, renames without I/O, and keeps a working snapshot after a failed replacement', async () => {
    const h = await setup(createInitialAppState())
    expect(value(await h.api.getState())).toEqual({ revision: 0, sources: [], nodes: [], portBindings: [] })
    expect(h.loader).not.toHaveBeenCalled()
    const created = value(await h.api.saveSubscription({ expectedRevision: 0, subscriptionName: ' 新订阅 ', url }))
    const sourceId = created.sources[0].id
    expect(created).toMatchObject({ revision: 1, sources: [{ id: sourceId, subscriptionName: '新订阅', nodeCount: 3 }], nodes: expect.any(Array) })
    expect(h.loader).toHaveBeenCalledExactlyOnceWith(url, expect.any(AbortSignal))
    const renamed = value(await h.api.saveSubscription({ expectedRevision: 1, id: sourceId, subscriptionName: '已更名' }))
    expect(renamed.sources[0]).toMatchObject({ id: sourceId, subscriptionName: '已更名', lastReadAt: created.sources[0].lastReadAt })
    expect(h.loader).toHaveBeenCalledTimes(1)
    const failingUrl = 'https://other.example.invalid/synthetic-fail'
    h.loader.mockResolvedValueOnce({ ok: false, error: safeError('SUBSCRIPTION_FETCH', 'subscription', failingUrl) })
    const failed = await h.api.saveSubscription({ expectedRevision: 2, id: sourceId, subscriptionName: '替换失败', url: failingUrl })
    expect(failed).toMatchObject(denied('SUBSCRIPTION_FETCH'))
    expect(JSON.stringify(failed)).not.toContain(failingUrl)
    expect(value(await h.api.getState())).toEqual(renamed)
    expect((await h.open()).snapshot.sources[0].url).toBe(url)
    expect(await h.api.updateSubscriptions({ expectedRevision: 1, id: sourceId })).toMatchObject(denied('REVISION_CONFLICT'))
    expect(h.loader).toHaveBeenCalledTimes(2)
    const updated = value(await h.api.updateSubscriptions({ expectedRevision: 2, id: sourceId }))
    expect(updated).toMatchObject({ state: { revision: 3 }, results: [{ id: sourceId, ok: true, error: null }] })
    expect(updated.state.nodes.map(node => node.id).sort()).toEqual(renamed.nodes.map(node => node.id).sort())
  })

  it('uses a persisted local route after reopening and never retries a proxy failure direct', async () => {
    const initial = seed()
    initial.subscriptionRoute = { mode: 'local', protocol: 'socks5', port: 31001 }
    const h = await setup(initial)
    const reopened = await h.open()
    const app = createManagerApi({ repository: createCommittedRepository(reopened.backing, reopened.snapshot), loadSubscription: h.loader, standalone: h.standalone })
    await app.boot()
    const proxyError = safeError('SUBSCRIPTION_PROXY', 'subscription', '')
    h.loader.mockResolvedValueOnce({ ok: false, error: proxyError })
    expect(value(await app.api.updateSubscriptions({ expectedRevision: 0, id: id(1) }))).toMatchObject({
      state: { revision: 0, subscriptionRoute: initial.subscriptionRoute },
      results: [{ id: id(1), ok: false, error: proxyError }],
    })
    expect(h.loader).toHaveBeenCalledExactlyOnceWith(url, expect.any(AbortSignal), { protocol: 'socks5', port: 31001 })
    expect(h.files.writeAtomic).toHaveBeenCalledTimes(1)
  })

  it('validates a route write, persists the unbound ID, and requires explicit recovery after its source is deleted', async () => {
    const initial = seed()
    initial.sources[0].url = 'https://example.com/synthetic-subscription'
    initial.nodes[1].sourceStatus = 'ambiguous'
    initial.nodes[2].rawMapping.type = 'unsupported'
    const h = await setup(initial)
    const route = { mode: 'node', nodeId: id(2) } as const
    const set = { expectedRevision: 0, route }
    expect(await h.invoke('setSubscriptionRoute', set, event(false))).toMatchObject(denied('INVALID_REQUEST'))
    expect(await h.invoke('setSubscriptionRoute', { ...set, expectedRevision: 1 })).toMatchObject(denied('REVISION_CONFLICT'))
    expect(await h.invoke('setSubscriptionRoute', { ...set, route: { mode: 'local', protocol: 'http', port: 31001, host: 'localhost' } }))
      .toMatchObject(denied('INVALID_REQUEST'))
    for (const nodeId of [id(3), id(4), id(99)]) {
      expect(await h.api.setSubscriptionRoute({ ...set, route: { ...route, nodeId } })).toMatchObject(denied('SUBSCRIPTION_NODE'))
    }
    expect(h.files.writeAtomic).toHaveBeenCalledTimes(1)
    const chosen = value(await h.api.setSubscriptionRoute(set))
    expect(chosen).toMatchObject({ revision: 1, subscriptionRoute: route })
    expect(chosen.portBindings).toEqual([])
    expect(h.loader).not.toHaveBeenCalled()
    expect(await h.api.updateSubscriptions({ expectedRevision: 1 })).toMatchObject(denied('SUBSCRIPTION_NODE')) // Older controller double.
    expect(value(await h.api.deleteSubscription({ expectedRevision: 1, id: id(1) }))).toMatchObject({ revision: 2, subscriptionRoute: route, nodes: [] })
    expect((await h.open()).snapshot.subscriptionRoute).toEqual(route)
    expect(value(await h.api.updateSubscriptions({ expectedRevision: 2 })).results).toEqual([])
    const add = { expectedRevision: 2, subscriptionName: '新源', url: initial.sources[0].url }
    expect(await h.api.saveSubscription(add)).toMatchObject(denied('SUBSCRIPTION_NODE'))
    expect(h.loader).not.toHaveBeenCalled()
    expect(await h.invoke('setSubscriptionRoute', { expectedRevision: 2, route: { mode: 'direct' } })).toMatchObject({
      ok: true, value: { revision: 3, subscriptionRoute: { mode: 'direct' } },
    })
    expect(value(await h.api.saveSubscription({ ...add, expectedRevision: 3 }))).toMatchObject({ revision: 4, subscriptionRoute: { mode: 'direct' } })
    expect(h.loader).toHaveBeenCalledExactlyOnceWith(add.url, expect.any(AbortSignal))
  })

  it('validates and persists relative moves through IPC without an apply receipt or an extra revision for a no-op', async () => {
    const initial = seed()
    initial.portBindings = [
      { id: id(9), nodeId: id(2), port: 21001, label: '甲' },
      { id: id(10), nodeId: null, port: 21002, label: '乙' },
      { id: id(11), nodeId: id(3), port: 21003, label: '丙' },
    ]
    const h = await setup(initial)
    const move = { expectedRevision: 0, bindingId: id(11), anchorId: id(9), position: 'before' }
    expect(await h.invoke('moveBinding', move, event(false))).toMatchObject(denied('INVALID_REQUEST'))
    expect(await h.invoke('moveBinding', { ...move, position: 'middle' })).toMatchObject(denied('INVALID_REQUEST'))
    expect(await h.invoke('moveBinding', { ...move, port: 21004 })).toMatchObject(denied('INVALID_REQUEST'))
    expect(await h.invoke('moveBinding', { ...move, anchorId: id(99) })).toMatchObject(denied('NOT_FOUND'))
    expect(h.files.writeAtomic).toHaveBeenCalledOnce()
    const moved = await h.invoke('moveBinding', move)
    expect(moved).toMatchObject({ ok: true, value: { revision: 1, portBindings: [{ id: id(11) }, { id: id(9) }, { id: id(10) }] } })
    expect(moved).not.toHaveProperty('value.bindingApply')
    expect(await h.invoke('moveBinding', move)).toMatchObject(denied('REVISION_CONFLICT'))
    expect(await h.invoke('moveBinding', { ...move, expectedRevision: 1 })).toEqual(moved)
    expect((await h.open()).snapshot.portBindings.map(({ id }) => id)).toEqual([id(11), id(9), id(10)])
    expect(h.files.writeAtomic).toHaveBeenCalledTimes(2)
    expect(h.standalone.manageStandalone).not.toHaveBeenCalled()
  })

  it('renames an entire real group through IPC in a single write without applying the listener plan', async () => {
    const initial = seed()
    initial.portBindings = [
      { id: id(9), nodeId: id(2), port: 21001, label: '甲', group: '全部' },
      { id: id(10), nodeId: null, port: 21002, label: '乙', group: '其他' },
      { id: id(11), nodeId: id(3), port: 21003, label: '丙', group: '全部' },
    ]
    const apply = vi.fn<ApplyBindingChanges>().mockResolvedValue({ outcome: 'applied', issue: null })
    const h = await setup(initial, apply)
    try {
      const request = { expectedRevision: 0, from: '全部', to: '新组' }
      expect(await h.invoke('renameBindingGroup', request, event(false))).toMatchObject(denied('INVALID_REQUEST'))
      expect(await h.invoke('renameBindingGroup', { ...request, to: '其他' })).toMatchObject(denied('GROUP_DUPLICATE'))
      expect(value(await h.api.renameBindingGroup({ ...request, to: request.from })).revision).toBe(0)
      expect(await h.invoke('renameBindingGroup', request)).toMatchObject({
        ok: true,
        value: { revision: 1, portBindings: [{ id: id(9), group: '新组' }, { id: id(10), group: '其他' }, { id: id(11), group: '新组' }] },
      })
      expect((await h.open()).snapshot.portBindings).toEqual(initial.portBindings.map(binding => (
        binding.group === request.from ? { ...binding, group: request.to } : binding
      )))
      expect(h.files.writeAtomic).toHaveBeenCalledTimes(2)
      expect(apply).not.toHaveBeenCalled()
    } finally { await h.shutdown() }
  })

  it('validates custom Ping targets before persisting, changes identity with the URL and restores the default', async () => {
    const h = await setup()
    const validateTarget = vi.mocked(validatePingTarget)
    const request = { expectedRevision: 0, url: 'https://example.com/synthetic-ping' }
    try {
      expect(await h.invoke('setPingUrl', { ...request, url: 'https://127.0.0.1/ping' })).toMatchObject(denied('INVALID_REQUEST'))
      expect(await h.invoke('setPingUrl', { ...request, expectedRevision: 1 })).toMatchObject(denied('REVISION_CONFLICT'))
      expect(value(await h.api.setPingUrl({ ...request, url: DEFAULT_PING_URL })).revision).toBe(0)
      expect(validateTarget).not.toHaveBeenCalled()

      validateTarget.mockRejectedValueOnce(new Error(`synthetic DNS diagnostic for ${request.url}`))
      const deniedTarget = await h.invoke('setPingUrl', request)
      expect(deniedTarget).toMatchObject(denied('VALIDATION_FAILED'))
      expect(JSON.stringify(deniedTarget)).not.toContain(request.url)
      expect(h.files.writeAtomic).toHaveBeenCalledOnce()
      expect(value(await h.api.getState()).pingTargetId).toBeUndefined()

      validateTarget.mockResolvedValue(undefined)
      const custom = value(await h.api.setPingUrl(request))
      expect(custom).toMatchObject({ revision: 1, pingUrl: request.url, pingTargetId: expect.any(String) })
      expect(validateTarget).toHaveBeenCalledTimes(2)
      expect(validateTarget).toHaveBeenLastCalledWith(request.url, expect.any(AbortSignal))
      expect((await h.open()).snapshot).toMatchObject({ pingUrl: request.url, pingTargetId: custom.pingTargetId })
      expect(Buffer.from(h.persistedBytes()!).toString()).not.toContain(request.url)

      const repeated = value(await h.api.setPingUrl({ ...request, expectedRevision: 1 }))
      expect(repeated).toEqual(custom)
      expect(validateTarget).toHaveBeenCalledTimes(3)
      const preset = value(await h.api.setPingUrl({ expectedRevision: 1, url: PING_PRESETS[1].url }))
      const restored = value(await h.api.setPingUrl({ expectedRevision: 2, url: DEFAULT_PING_URL }))
      expect(restored).toMatchObject({ revision: 3, pingUrl: DEFAULT_PING_URL, pingTargetId: expect.any(String) })
      expect(new Set([custom.pingTargetId, preset.pingTargetId, restored.pingTargetId]).size).toBe(3)
      expect((await h.open()).snapshot).toMatchObject({ pingUrl: DEFAULT_PING_URL, pingTargetId: restored.pingTargetId })
      expect(validateTarget).toHaveBeenCalledTimes(3)
      expect(h.files.writeAtomic).toHaveBeenCalledTimes(4)
    } finally { await h.shutdown() }
  })

  it('protects an occupied source and an already bound draft, and permits rebind or explicit removal', async () => {
    const initial = seed()
    const bound = { id: id(9), nodeId: id(2), port: 21001, label: '' }
    initial.portBindings.push(bound)
    const h = await setup(initial)
    expect(await h.api.deleteSubscription({ expectedRevision: 0, id: id(1) })).toMatchObject(denied('SOURCE_IN_USE'))
    expect(await h.api.saveBinding({ expectedRevision: 0, binding: { ...bound, nodeId: null } })).toMatchObject(denied('VALIDATION_FAILED'))
    expect(await h.api.selectNode({ expectedRevision: 0, bindingId: bound.id, nodeId: null })).toMatchObject(denied('VALIDATION_FAILED'))
    expect(await h.invoke('saveBinding', { expectedRevision: 0, binding: { port: bound.port, label: '', nodeId: null } })).toMatchObject(denied('PORT_DUPLICATE'))
    expect(await h.backing.read()).toEqual(initial)
    expect(h.files.writeAtomic).toHaveBeenCalledTimes(1)
    const rebound = value(await h.api.selectNode({ expectedRevision: 0, bindingId: bound.id, nodeId: id(3) }))
    expect(rebound.portBindings[0]).toMatchObject({ nodeId: id(3), draftTarget: { nodeId: id(3), nodeName: '乙' } })
    expect(value(await h.api.deleteBinding({ expectedRevision: 1, bindingId: bound.id })).portBindings).toEqual([])
    expect(value(await h.api.deleteSubscription({ expectedRevision: 2, id: id(1) }))).toEqual({ revision: 3, sources: [], nodes: [], portBindings: [] })
    expect(h.loader).not.toHaveBeenCalled()
    expect(h.standalone.manageStandalone).not.toHaveBeenCalled()
  })
})
