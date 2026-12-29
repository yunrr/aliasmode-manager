import { EventEmitter } from 'node:events'
import type { IpcMainInvokeEvent } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { IPC_CHANNELS, PING_NODES_PROGRESS_IPC, type ManagerMethod } from '../../../src/shared/ipc-channels.js'
import { safeError, type ManagerApi, type ManagerStateDto, type NodePingResultDto, type StandaloneStatus } from '../../../src/shared/contracts.js'
import { dispatchManagerIpc, registerManagerIpc, type IpcMainPort } from '../../../src/main/ipc.js'

const electron = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn<(key: string, api: ManagerApi) => void>(),
  invoke: vi.fn<(channel: string, request: unknown) => Promise<unknown>>(async () => null),
  on: vi.fn<(channel: string, listener: (event: unknown, payload: unknown) => void) => void>(),
  removeListener: vi.fn(),
}))
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: electron.exposeInMainWorld },
  ipcRenderer: { invoke: electron.invoke, on: electron.on, removeListener: electron.removeListener },
}))

const documentUrl = 'file:///app/out/renderer/index.html'
const sourceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const nodeId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const subscriptionUrl = 'https://example.invalid/subscription?token=synthetic-secret'
const emptyState: ManagerStateDto = { revision: 0, sources: [], nodes: [], portBindings: [] }
const rejected = { ok: false, error: { code: 'INVALID_REQUEST' } }
const internal = { ok: false, error: { code: 'INTERNAL_ERROR' } }

function trustedEvent(url = documentUrl, frameIsMain = true): IpcMainInvokeEvent {
  const mainFrame = { url, send: vi.fn(), isDestroyed: vi.fn(() => false), detached: false }
  const senderFrame = frameIsMain ? mainFrame : { url }
  const sender = Object.assign(new EventEmitter(), { mainFrame, isDestroyed: vi.fn(() => false) })
  return { sender, senderFrame } as unknown as IpcMainInvokeEvent
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function mockApi(overrides: Partial<ManagerApi> = {}): ManagerApi {
  const unavailable = async () => ({ ok: false as const, error: safeError('NOT_READY', 'ipc', '') })
  return {
    getState: async () => ({ ok: true, value: emptyState }),
    getStandalone: unavailable, manageStandalone: unavailable,
    saveBinding: unavailable, selectNode: unavailable, deleteBinding: unavailable, moveBinding: unavailable, pingNodes: unavailable,
    saveSubscription: unavailable, deleteSubscription: unavailable, updateSubscriptions: unavailable,
    setSubscriptionRoute: unavailable, renameBindingGroup: unavailable, setPingUrl: unavailable,
    waitBindingApply: unavailable, ...overrides,
  }
}

function register(api: ManagerApi, origin = trustedEvent()) {
  const handlers = new Map<string, (event: IpcMainInvokeEvent, request: unknown) => Promise<unknown>>()
  const ipcMain: IpcMainPort = {
    handle: (channel, handler) => { handlers.set(channel, handler) },
    removeHandler: (channel) => { handlers.delete(channel) },
  }
  const dispose = registerManagerIpc(ipcMain, api, documentUrl, origin.sender)
  return { handlers, dispose, origin }
}

describe('narrow main-process IPC boundary', () => {
  it('verifies registered sender identity, main frame and exact local document URL', async () => {
    const getState = vi.fn<ManagerApi['getState']>(async () => ({ ok: true, value: emptyState }))
    const { handlers, origin, dispose } = register(mockApi({ getState }))
    const handler = handlers.get(IPC_CHANNELS.getState)!
    const subframe = { ...origin, senderFrame: trustedEvent().senderFrame }
    const emptyFrame = { ...origin, senderFrame: null }
    expect(await handler(trustedEvent(), {})).toMatchObject(rejected)
    expect(await handler(subframe, {})).toMatchObject(rejected)
    expect(await handler(emptyFrame, {})).toMatchObject(rejected)
    for (const differentUrl of ['https://remote.invalid/', `${documentUrl}#other`, `${documentUrl}?demo=1`]) {
      const atWrongUrl = trustedEvent(differentUrl)
      const other = register(mockApi({ getState }), atWrongUrl)
      expect(await other.handlers.get(IPC_CHANNELS.getState)!(atWrongUrl, {})).toMatchObject(rejected)
      other.dispose()
    }
    expect(getState).not.toHaveBeenCalled()
    expect(await handler(origin, {})).toEqual({ ok: true, value: emptyState })
    expect(getState).toHaveBeenCalledExactlyOnceWith()
    dispose()
    expect(handlers.size).toBe(0)
  })

  it('does not trust arbitrary message text even for a recognized error code', async () => {
    const getState: ManagerApi['getState'] = async () => ({
      ok: false, error: { code: 'NOT_READY', stage: 'ipc', retryable: false, safeMessage: subscriptionUrl },
    })
    const result = await dispatchManagerIpc('getState', trustedEvent(), {}, mockApi({ getState }), documentUrl)
    expect(result).toMatchObject(internal)
    expect(JSON.stringify(result)).not.toContain('synthetic-secret')
  })

  it('rejects unknown channels, invalid requests and thrown details', async () => {
    const saveBinding = vi.fn<ManagerApi['saveBinding']>(async () => ({ ok: true, value: emptyState }))
    const api = mockApi({ saveBinding, getState: async () => { throw new Error('synthetic token and path') } })
    const binding = { port: 65_536, label: 'bad', nodeId: null }
    expect(await dispatchManagerIpc('saveBinding', trustedEvent(), { expectedRevision: 0, binding }, api, documentUrl)).toMatchObject(rejected)
    for (const key of ['constructor', '__proto__', 'manager:get-state']) {
      expect(await dispatchManagerIpc(key as ManagerMethod, trustedEvent(), {}, api, documentUrl)).toMatchObject(rejected)
    }
    expect(saveBinding).not.toHaveBeenCalled()
    const thrown = await dispatchManagerIpc('getState', trustedEvent(), {}, api, documentUrl)
    expect(thrown).toMatchObject(internal)
    expect(JSON.stringify(thrown)).not.toContain('synthetic token and path')
  })

  it('registers only fixed business channels and routes only valid Ping requests', async () => {
    const request = { expectedRevision: 7, nodeIds: [nodeId] }
    const response = { ok: true as const, value: { results: [{ nodeId, status: 'ok' as const, delayMs: 42 }] } }
    const pingNodes = vi.fn<ManagerApi['pingNodes']>().mockResolvedValue(response)
    const { origin, handlers, dispose } = register(mockApi({ pingNodes }))
    expect([...handlers.keys()].sort()).toEqual([...Object.values(IPC_CHANNELS), PING_NODES_PROGRESS_IPC.invoke].sort())
    expect(handlers.has(PING_NODES_PROGRESS_IPC.result)).toBe(false)
    expect(handlers.has('manager:unbind')).toBe(false)
    const handler = handlers.get(IPC_CHANNELS.pingNodes)!
    expect(await handler(origin, { ...request, expectedRevision: -1 })).toMatchObject(rejected)
    expect(await handler(origin, { ...request, nodeIds: [nodeId, nodeId] })).toMatchObject(rejected)
    for (const extra of [{ url: subscriptionUrl }, { port: 4001 }, { controller: 'synthetic' }, { path: 'synthetic' }]) {
      expect(await handler(origin, { ...request, ...extra })).toMatchObject(rejected)
    }
    expect(pingNodes).not.toHaveBeenCalled()
    expect(await handler(origin, request)).toEqual(response)
    expect(pingNodes).toHaveBeenCalledExactlyOnceWith(request)
    pingNodes.mockImplementationOnce(async () => ({ ok: true, value: { results: [{ ...response.value.results[0], rawName: 'synthetic-private' }] } }))
    const unsafe = await handler(origin, request)
    expect(unsafe).toMatchObject(internal)
    expect(JSON.stringify(unsafe)).not.toContain('synthetic-private')
    dispose()
  })

  it('only sends strict, requested, unique progress from the fixed handler while the call is pending', async () => {
    const result = { nodeId, status: 'ok', delayMs: 42, totalMs: 100 } as const
    const response = { ok: true, value: { results: [result] } } as const
    const work = deferred<Awaited<ReturnType<ManagerApi['pingNodes']>>>()
    const pingNodes = vi.fn<ManagerApi['pingNodes']>(() => work.promise)
    const { origin, handlers, dispose } = register(mockApi({ pingNodes }))
    const handler = handlers.get(PING_NODES_PROGRESS_IPC.invoke)!
    const request = { expectedRevision: 7, nodeIds: [nodeId] }
    const packet = { requestId: sourceId, request }
    expect(await handler(trustedEvent(), packet)).toMatchObject(rejected)
    expect(await handler({ ...origin, senderFrame: trustedEvent().senderFrame }, packet)).toMatchObject(rejected)
    for (const invalid of [request, { ...packet, requestId: 'invalid' }, { ...packet, channel: 'other' }, { ...packet, request: { ...request, url: subscriptionUrl } }]) {
      expect(await handler(origin, invalid)).toMatchObject(rejected)
    }
    expect(await handlers.get(IPC_CHANNELS.pingNodes)!(origin, packet)).toMatchObject(rejected)
    expect(pingNodes).not.toHaveBeenCalled()

    const pending = handler(origin, packet)
    expect(await handler(origin, packet)).toMatchObject(rejected)
    const [, publish] = pingNodes.mock.calls[0]
    const send = origin.senderFrame!.send
    const secretRow = { ...result, rawName: subscriptionUrl }
    publish?.(secretRow)
    publish?.({ ...result, nodeId: sourceId })
    publish?.({ ...result, delayMs: 0 })
    expect(send).not.toHaveBeenCalled()
    expect(pingNodes).toHaveBeenCalledExactlyOnceWith(request, expect.any(Function))
    publish?.(result)
    publish?.(result)
    expect(send).toHaveBeenCalledExactlyOnceWith(PING_NODES_PROGRESS_IPC.result, { requestId: sourceId, result })
    work.resolve({ ok: true, value: { results: [result] } })
    expect(await pending).toEqual(response)
    publish?.(result)
    expect(send).toHaveBeenCalledOnce()
    dispose()
  })

  it.each(['same-URL reload', 'same-URL commit', 'URL changed', 'frame replaced', 'frame destroyed', 'window destroyed', 'disposed', 'terminal rejection', 'send throws'] as const)(
    'isolates a pending progress callback after %s', async cause => {
      const row = { nodeId, status: 'timeout', delayMs: null } as const
      const work = deferred<Awaited<ReturnType<ManagerApi['pingNodes']>>>()
      const pingNodes = vi.fn<ManagerApi['pingNodes']>(() => work.promise)
      const { origin, handlers, dispose } = register(mockApi({ pingNodes }))
      const frame = origin.senderFrame!
      const pending = handlers.get(PING_NODES_PROGRESS_IPC.invoke)!(origin, { requestId: sourceId, request: { expectedRevision: 7, nodeIds: [nodeId] } })
      const [, publish] = pingNodes.mock.calls[0]
      if (cause === 'same-URL reload') origin.sender.emit('did-start-navigation', { isMainFrame: true })
      if (cause === 'same-URL commit') origin.sender.emit('did-navigate')
      if (cause === 'URL changed') Object.assign(frame, { url: `${documentUrl}#other` })
      if (cause === 'frame replaced') Object.assign(origin.sender, { mainFrame: trustedEvent().senderFrame })
      if (cause === 'frame destroyed') vi.mocked(frame.isDestroyed).mockReturnValue(true)
      if (cause === 'window destroyed') vi.mocked(origin.sender.isDestroyed).mockReturnValue(true)
      if (cause === 'disposed') dispose()
      if (cause === 'send throws') vi.mocked(frame.send).mockImplementationOnce(() => { throw new Error('frame send failed') })
      if (cause === 'terminal rejection') {
        work.reject(new Error('synthetic failure'))
        expect(await pending).toMatchObject(internal)
      }
      expect(() => publish?.(row)).not.toThrow()
      expect(frame.send).toHaveBeenCalledTimes(cause === 'send throws' ? 1 : 0)
      if (cause !== 'terminal rejection') {
        const reply = { ok: true, value: { results: [row] } } as const
        work.resolve({ ok: true, value: { results: [row] } })
        expect(await pending).toEqual(reply)
      }
      if (cause !== 'disposed') dispose()
      expect(origin.sender.listenerCount('did-start-navigation')).toBe(0)
      expect(handlers.size).toBe(0)
    },
  )

  it('routes the new methods only through the trusted frame and validates their results', async () => {
    const expectedRevision = 3
    const target = { expectedRevision, url: 'https://cp.cloudflare.com/generate_204' }
    const rename = { expectedRevision, from: '全部', to: '工作' }
    const final = { ok: true as const, value: { outcome: 'applied' as const, issue: null } }
    const snapshot = { ok: true as const, value: { ...emptyState, revision: 4, pingUrl: target.url, pingTargetId: sourceId } }
    const setPingUrl = vi.fn<ManagerApi['setPingUrl']>().mockResolvedValue(snapshot)
    const renameBindingGroup = vi.fn<ManagerApi['renameBindingGroup']>().mockResolvedValue(snapshot)
    const waitBindingApply = vi.fn<ManagerApi['waitBindingApply']>().mockResolvedValue(final)
    const { handlers, origin, dispose } = register(mockApi({ setPingUrl, renameBindingGroup, waitBindingApply }))
    const set = handlers.get(IPC_CHANNELS.setPingUrl)!
    const group = handlers.get(IPC_CHANNELS.renameBindingGroup)!
    const wait = handlers.get(IPC_CHANNELS.waitBindingApply)!
    for (const [invoke, input] of [[set, target], [group, rename], [wait, { expectedRevision }]] as const) {
      expect(await invoke(trustedEvent(), input)).toMatchObject(rejected)
      expect(await invoke(origin, { ...input, extra: true })).toMatchObject(rejected)
    }
    expect(await set(origin, { ...target, url: subscriptionUrl })).toMatchObject(rejected)
    expect(await group(origin, { ...rename, to: ' ' })).toMatchObject(rejected)
    expect(await set(origin, target)).toStrictEqual(snapshot)
    expect(await group(origin, rename)).toStrictEqual(snapshot)
    expect(await wait(origin, { expectedRevision })).toStrictEqual(final)
    expect(setPingUrl).toHaveBeenCalledExactlyOnceWith(target)
    expect(renameBindingGroup).toHaveBeenCalledExactlyOnceWith(rename)
    expect(waitBindingApply).toHaveBeenCalledExactlyOnceWith({ expectedRevision })
    waitBindingApply.mockResolvedValueOnce({ ok: true, value: { outcome: 'pending', issue: null } })
    expect(await wait(origin, { expectedRevision })).toMatchObject(internal)
    dispose()
  })

  it('only dispatches strict move requests from the trusted frame and rejects apply data on move', async () => {
    const request = { expectedRevision: 0, bindingId: sourceId, anchorId: nodeId, position: 'before' } as const
    const response = { ok: true as const, value: { ...emptyState, revision: 1 } }
    const moveBinding = vi.fn<ManagerApi['moveBinding']>().mockResolvedValue(response)
    const { origin, handlers, dispose } = register(mockApi({ moveBinding }))
    const move = handlers.get('manager:move-binding')!
    expect(await move(trustedEvent(), request)).toMatchObject(rejected)
    for (const invalid of [{ ...request, position: 'swap' }, { ...request, anchorId: undefined }, { ...request, order: [] }]) {
      expect(await move(origin, invalid)).toMatchObject(rejected)
    }
    expect(moveBinding).not.toHaveBeenCalled()
    expect(await move(origin, request)).toStrictEqual(response)
    expect(moveBinding).toHaveBeenCalledExactlyOnceWith(request)
    const unsafe = { ...response.value, bindingApply: { outcome: 'applied', issue: null } }
    moveBinding.mockResolvedValueOnce({ ...response, value: unsafe })
    expect(await move(origin, request)).toMatchObject(internal)
    dispose()
  })

  it('treats the subscription URL as input-only and rejects contradictory update results', async () => {
    const request = { expectedRevision: 3, subscriptionName: '合成订阅', url: subscriptionUrl }
    const saveSubscription = vi.fn<ManagerApi['saveSubscription']>(async () => ({ ok: true, value: emptyState }))
    const updateSubscriptions = vi.fn<ManagerApi['updateSubscriptions']>(async () => ({ ok: true, value: {
      state: emptyState, results: [{ id: sourceId, ok: true, error: safeError('SUBSCRIPTION_FETCH', 'subscription', '') }],
    } }))
    const { origin, handlers, dispose } = register(mockApi({ saveSubscription, updateSubscriptions }))
    const save = handlers.get(IPC_CHANNELS.saveSubscription)!
    const update = handlers.get(IPC_CHANNELS.updateSubscriptions)!
    expect(await save(trustedEvent(), request)).toMatchObject(rejected)
    expect(await save(origin, { ...request, confirmed: true })).toMatchObject(rejected)
    expect(await save(origin, { expectedRevision: 3, subscriptionName: '合成订阅' })).toMatchObject(rejected)
    expect(saveSubscription).not.toHaveBeenCalled()
    expect(await save(origin, request)).toEqual({ ok: true, value: emptyState })
    expect(saveSubscription).toHaveBeenCalledExactlyOnceWith(request)
    saveSubscription.mockImplementationOnce(async () => ({ ok: true, value: { ...emptyState, sources: [{
      id: sourceId, subscriptionName: '合成订阅', lastReadAt: '2026-01-02T03:04:05.000Z', nodeCount: 1, url: subscriptionUrl,
    }] } }))
    const returnedUrl = await save(origin, request)
    expect(returnedUrl).toMatchObject(internal)
    expect(JSON.stringify(returnedUrl)).not.toContain('synthetic-secret')
    expect(await update(origin, { expectedRevision: 3, url: subscriptionUrl })).toMatchObject(rejected)
    expect(updateSubscriptions).not.toHaveBeenCalled()
    expect(await update(origin, { expectedRevision: 3 })).toMatchObject(internal)
    dispose()
  })

  it('requires the trusted window and a strict route, and validates route responses', async () => {
    const request = { expectedRevision: 0, route: { mode: 'node' as const, nodeId } }
    const response = { ok: true as const, value: { ...emptyState, revision: 1, subscriptionRoute: request.route } }
    const setSubscriptionRoute = vi.fn<ManagerApi['setSubscriptionRoute']>().mockResolvedValue(response)
    const { origin, handlers, dispose } = register(mockApi({ setSubscriptionRoute }))
    const set = handlers.get(IPC_CHANNELS.setSubscriptionRoute)!
    expect(await set(trustedEvent(), request)).toMatchObject(rejected)
    expect(await set({ ...origin, senderFrame: trustedEvent().senderFrame }, request)).toMatchObject(rejected)
    for (const invalid of [
      { ...request, url: subscriptionUrl }, { ...request, route: { ...request.route, confirmed: true } },
      { ...request, route: { mode: 'local', protocol: 'http', port: 4001, host: '127.0.0.1' } },
    ]) expect(await set(origin, invalid)).toMatchObject(rejected)
    expect(setSubscriptionRoute).not.toHaveBeenCalled()
    expect(await set(origin, request)).toStrictEqual(response)
    expect(setSubscriptionRoute).toHaveBeenCalledExactlyOnceWith(request)
    const unsafeRoute = { ...request.route, url: subscriptionUrl }
    setSubscriptionRoute.mockResolvedValueOnce({ ok: true, value: { ...response.value, subscriptionRoute: unsafeRoute } })
    const unsafe = await set(origin, request)
    expect(unsafe).toMatchObject(internal)
    expect(JSON.stringify(unsafe)).not.toContain('synthetic-secret')
    dispose()
  })

  it('rejects injected standalone paths, consent and response secrets before crossing IPC', async () => {
    const request = { action: 'chooseCore', expectedRevision: 7 } as const
    const status: StandaloneStatus = { configured: false, closeToTray: false, phase: 'unconfigured', ports: [], pendingChanges: false, issue: null }
    const getStandalone = vi.fn<ManagerApi['getStandalone']>(async () => ({ ok: true, value: status }))
    const manageStandalone = vi.fn<ManagerApi['manageStandalone']>(async () => ({ ok: true, value: status }))
    const api = mockApi({ getStandalone, manageStandalone })
    const marker = 'C:/synthetic/private.exe'
    expect(await dispatchManagerIpc('getStandalone', trustedEvent(), { path: marker }, api, documentUrl)).toMatchObject(rejected)
    expect(getStandalone).not.toHaveBeenCalled()
    expect(await dispatchManagerIpc('getStandalone', trustedEvent(), {}, api, documentUrl)).toEqual({ ok: true, value: status })
    expect(await dispatchManagerIpc('manageStandalone', trustedEvent(documentUrl, false), request, api, documentUrl)).toMatchObject(rejected)
    expect(await dispatchManagerIpc('manageStandalone', trustedEvent(), { ...request, path: marker }, api, documentUrl)).toMatchObject(rejected)
    expect(await dispatchManagerIpc('manageStandalone', trustedEvent(), { ...request, confirmed: true }, api, documentUrl)).toMatchObject(rejected)
    expect(manageStandalone).not.toHaveBeenCalled()
    expect(await dispatchManagerIpc('manageStandalone', trustedEvent(), request, api, documentUrl)).toEqual({ ok: true, value: status })
    expect(manageStandalone).toHaveBeenCalledExactlyOnceWith(request)
    getStandalone.mockImplementationOnce(async () => ({ ok: true, value: { ...status, corePath: marker } }))
    const malformed = await dispatchManagerIpc('getStandalone', trustedEvent(), {}, api, documentUrl)
    expect(malformed).toMatchObject(internal)
    expect(JSON.stringify(malformed)).not.toContain(marker)
    manageStandalone.mockResolvedValueOnce({ ok: false, error: safeError('BUSY', 'standalone', marker, true) })
    const sanitized = await dispatchManagerIpc('manageStandalone', trustedEvent(), request, api, documentUrl)
    expect(sanitized).toMatchObject({ ok: false, error: { code: 'BUSY' } })
    expect(JSON.stringify(sanitized)).not.toContain(marker)
  })

  it('exposes only frozen business methods and invokes the exact whitelisted channels', async () => {
    await import('../../../src/preload/index.js')
    expect(electron.exposeInMainWorld).toHaveBeenCalledTimes(1)
    const [key, api] = electron.exposeInMainWorld.mock.calls[0]
    expect(key).toBe('managerApi')
    expect(Object.isFrozen(api)).toBe(true)
    expect(Object.keys(api).sort()).toEqual(Object.keys(IPC_CHANNELS).sort())
    const subscription = { expectedRevision: 3, subscriptionName: '合成订阅', url: subscriptionUrl }
    const update = { expectedRevision: 3 }
    const deletion = { expectedRevision: 3, id: sourceId }
    const ping = { expectedRevision: 3, nodeIds: [nodeId] }
    const move = { expectedRevision: 3, bindingId: sourceId, anchorId: nodeId, position: 'after' } as const
    const tray = { action: 'setTray', enabled: true } as const
    const route = { expectedRevision: 3, route: { mode: 'local', protocol: 'http', port: 4001 } } as const
    await api.saveSubscription(subscription)
    await api.updateSubscriptions(update)
    await api.deleteSubscription(deletion)
    await api.pingNodes(ping)
    await api.getState()
    await api.getStandalone()
    await api.manageStandalone(tray)
    await api.setSubscriptionRoute(route)
    await api.moveBinding(move)
    const rename = { expectedRevision: 3, from: '全部', to: '工作' }
    const target = { expectedRevision: 3, url: 'https://cp.cloudflare.com/generate_204' }
    await api.renameBindingGroup(rename)
    await api.setPingUrl(target)
    await api.waitBindingApply(update)
    expect(electron.invoke.mock.calls).toEqual([
      ['manager:save-subscription', subscription], ['manager:update-subscriptions', update], ['manager:delete-subscription', deletion],
      ['manager:ping-nodes', ping], ['manager:get-state', {}], ['manager:get-standalone', {}], ['manager:manage-standalone', tray],
      ['manager:set-subscription-route', route], ['manager:move-binding', move],
      ['manager:rename-binding-group', rename], ['manager:set-ping-url', target], ['manager:wait-binding-apply', update],
    ])
  })

  it('isolates preload observers by request ID and removes the listener after success and rejection', async () => {
    vi.resetModules()
    await import('../../../src/preload/index.js')
    const [, api] = electron.exposeInMainWorld.mock.calls.at(-1)!
    const firstReply = deferred<unknown>(), secondReply = deferred<unknown>()
    electron.invoke.mockClear().mockReturnValueOnce(firstReply.promise).mockReturnValueOnce(secondReply.promise)
    const firstObserver = vi.fn<(row: NodePingResultDto) => void>(() => { throw new Error('sync observer failure') })
    const secondObserver = vi.fn(async () => { throw new Error('async observer failure') })
    const request = { expectedRevision: 3, nodeIds: [nodeId] }
    const first = api.pingNodes(request, firstObserver)
    const second = api.pingNodes(request, secondObserver)
    expect(electron.invoke).toHaveBeenCalledTimes(2)
    const [[firstChannel, firstPacket], [secondChannel, secondPacket]] = electron.invoke.mock.calls
    expect(firstChannel).toBe(PING_NODES_PROGRESS_IPC.invoke)
    expect(secondChannel).toBe(PING_NODES_PROGRESS_IPC.invoke)
    expect(firstPacket).toEqual({ requestId: expect.any(String), request })
    expect(secondPacket).toEqual({ requestId: expect.any(String), request })
    const firstId = (firstPacket as { requestId: string }).requestId
    const secondId = (secondPacket as { requestId: string }).requestId
    expect(firstId).not.toBe(secondId)
    expect(electron.on).toHaveBeenCalledOnce()
    const [channel, receive] = electron.on.mock.calls[0]
    expect(channel).toBe(PING_NODES_PROGRESS_IPC.result)
    const privateEvent = { sender: 'never expose this' }
    const result = { nodeId, status: 'ok', delayMs: 20 } as const
    receive(privateEvent, null)
    receive(privateEvent, { requestId: sourceId, result })
    receive(privateEvent, { requestId: firstId, result: { ...result, nodeId: sourceId } })
    expect(firstObserver).not.toHaveBeenCalled()
    receive(privateEvent, { requestId: firstId, result })
    receive(privateEvent, { requestId: firstId, result })
    expect(firstObserver).toHaveBeenCalledExactlyOnceWith(result)
    expect(secondObserver).not.toHaveBeenCalled()
    const reply = { ok: true, value: { results: [result] } }
    firstReply.resolve(reply)
    expect(await first).toEqual(reply)
    expect(electron.removeListener).not.toHaveBeenCalled()
    receive(privateEvent, { requestId: secondId, result })
    expect(secondObserver).toHaveBeenCalledExactlyOnceWith(result)
    secondReply.reject(new Error('IPC rejected'))
    await expect(second).rejects.toThrow('IPC rejected')
    expect(electron.removeListener).toHaveBeenCalledExactlyOnceWith(PING_NODES_PROGRESS_IPC.result, receive)
    receive(privateEvent, { requestId: secondId, result })
    expect(secondObserver).toHaveBeenCalledOnce()
  })
})
