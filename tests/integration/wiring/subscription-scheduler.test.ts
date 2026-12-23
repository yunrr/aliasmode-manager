import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCommittedRepository, createManagerApi } from '../../../src/main/bindings/manager-api.js'
import type { WithSubscriptionNode } from '../../../src/main/standalone/controller.js'
import type { SubscriptionLoader, SubscriptionPayload } from '../../../src/main/subscriptions/import.js'
import { safeError, type ApiResult } from '../../../src/shared/contracts.js'
import { deferred, fakeStandalone, harness, id, payload, seed, url, value } from './fixture.js'

const minute = 60_000
const start = Date.parse('2026-12-22T00:00:00.000Z')
const advance = (minutes = 1) => vi.advanceTimersByTimeAsync(minutes * minute)
const loaded = { ok: true, value: payload } as const
const otherUrl = 'https://other.example.invalid/synthetic'

function enabledSeed() {
  const initial = seed()
  initial.sources[0].autoUpdateMinutes = 15
  return initial
}

async function setup(initial = enabledSeed(), withSubscriptionNode?: WithSubscriptionNode) {
  const h = await harness(initial)
  const standalone = { ...fakeStandalone(), ...(withSubscriptionNode ? { withSubscriptionNode } : {}) }
  const loader = vi.fn<SubscriptionLoader>().mockResolvedValue(loaded)
  const repository = createCommittedRepository(h.backing, h.snapshot)
  const window = new AbortController()
  const getWindowSignal = vi.fn(() => window.signal)
  const app = createManagerApi({ repository, loadSubscription: loader, standalone, getWindowSignal })
  return { ...h, ...app, standalone, loader, getWindowSignal, closeWindow: () => window.abort() }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(start)
})
afterEach(() => { vi.useRealTimers() })

describe('automatic subscription updates in the main process', () => {
  it('starts after boot, does not depend on the window, and updates only the catalog', async () => {
    const h = await setup()
    const boot = deferred<void>()
    const download = deferred<ApiResult<SubscriptionPayload>>()
    h.standalone.boot.mockReturnValueOnce(boot.promise)
    h.loader.mockReturnValueOnce(download.promise)
    const ready = h.boot()
    expect(h.boot()).toBe(ready)
    await advance(2)
    expect(h.loader).not.toHaveBeenCalled()

    boot.resolve()
    await ready
    await advance()
    expect(h.loader).toHaveBeenCalledExactlyOnceWith(url, expect.any(AbortSignal))
    const [, signal] = h.loader.mock.calls[0]
    h.closeWindow()
    expect(h.getWindowSignal).not.toHaveBeenCalled()
    expect(signal.aborted).toBe(false)
    download.resolve(loaded)
    await advance(0)

    const state = value(await h.api.getState())
    expect(state.revision).toBe(1)
    expect(state.sources[0].lastReadAt).toBe('2026-12-22T00:03:00.000Z')
    expect((await h.open()).snapshot.revision).toBe(1)
    expect(h.standalone.boot).toHaveBeenCalledTimes(1)
    expect(h.standalone.manageStandalone).not.toHaveBeenCalled()
    expect(h.standalone.pingNodes).not.toHaveBeenCalled()
    await h.shutdown()
  })

  it('does not fetch legacy or disabled sources, then uses the newly enabled interval', async () => {
    const initial = seed()
    initial.sources.push({ ...initial.sources[0], id: id(6), url: otherUrl, subscriptionName: '已关闭', autoUpdateMinutes: 0 })
    const h = await setup(initial)
    await h.boot()
    await advance(30)
    expect(h.loader).not.toHaveBeenCalled()
    expect(h.files.writeAtomic).toHaveBeenCalledTimes(1)

    const enabled = await h.api.saveSubscription({ id: id(1), expectedRevision: 0, autoUpdateMinutes: 15 })
    expect(value(enabled).revision).toBe(1)
    expect(h.loader).not.toHaveBeenCalled()
    await advance()
    expect(h.loader).toHaveBeenCalledExactlyOnceWith(url, expect.any(AbortSignal))
    expect(value(await h.api.getState()).revision).toBe(2)
    await advance(14)
    expect(h.loader).toHaveBeenCalledTimes(1)
    await advance()
    expect(h.loader.mock.calls.map(([target]) => target)).toEqual([url, url])
    await h.shutdown()
  })

  it('skips busy ticks, re-reads the latest revision and shares the gate with manual work', async () => {
    const initial = enabledSeed()
    initial.sources.push({ ...initial.sources[0], id: id(6), url: otherUrl, subscriptionName: '订阅乙' })
    const h = await setup(initial)
    await h.boot()
    const proxy = { protocol: 'http', port: 31001 } as const
    expect(value(await h.api.setSubscriptionRoute({ expectedRevision: 0, route: { mode: 'local', ...proxy } })).revision).toBe(1)
    const manualDownload = deferred<ApiResult<SubscriptionPayload>>()
    const autoDownload = deferred<ApiResult<SubscriptionPayload>>()
    h.loader.mockReturnValueOnce(manualDownload.promise).mockReturnValueOnce(autoDownload.promise)

    const manual = h.api.updateSubscriptions({ id: id(1), expectedRevision: 1 })
    await advance(2)
    expect(h.loader).toHaveBeenCalledExactlyOnceWith(url, expect.any(AbortSignal), proxy)
    manualDownload.resolve(loaded)
    expect(value(await manual).state.revision).toBe(2)

    await advance()
    expect(h.loader).toHaveBeenNthCalledWith(2, otherUrl, expect.any(AbortSignal), proxy)
    expect(await h.api.updateSubscriptions({ expectedRevision: 2 })).toMatchObject({ ok: false, error: { code: 'BUSY' } })
    expect(await h.api.manageStandalone({ action: 'stop' })).toMatchObject({ ok: false, error: { code: 'BUSY' } })
    await advance(2)
    expect(h.loader).toHaveBeenCalledTimes(2)
    expect(value(await h.api.getState()).revision).toBe(2)

    autoDownload.resolve(loaded)
    await advance(0)
    const state = value(await h.api.getState())
    expect(state.revision).toBe(3)
    expect(state.sources.find(source => source.id === id(6))?.lastReadAt).toBe('2026-12-22T00:05:00.000Z')
    expect(h.standalone.manageStandalone).not.toHaveBeenCalled()
    await h.shutdown()
  })

  it('backs off a source-local failure without writing or retrying through another route', async () => {
    const initial = enabledSeed()
    const proxy = { protocol: 'socks5', port: 31001 } as const
    initial.subscriptionRoute = { mode: 'local', ...proxy }
    const h = await setup(initial)
    h.loader.mockResolvedValueOnce({ ok: false, error: safeError('SUBSCRIPTION_PROXY', 'subscription', '') })
    await h.boot()
    await advance()
    expect(h.loader).toHaveBeenCalledExactlyOnceWith(url, expect.any(AbortSignal), proxy)
    expect(await h.backing.read()).toEqual(initial)
    expect(h.files.writeAtomic).toHaveBeenCalledTimes(1)
    await advance(4)
    expect(h.loader).toHaveBeenCalledTimes(1)
    await advance()
    expect(h.loader).toHaveBeenNthCalledWith(2, url, expect.any(AbortSignal), proxy)
    expect(value(await h.api.getState()).revision).toBe(1)
    await h.shutdown()
  })

  function declinedNodeRoute() {
    const initial = enabledSeed()
    initial.sources[0].url = 'https://example.com/synthetic-subscription'
    initial.subscriptionRoute = { mode: 'node', nodeId: id(2) }
    const broker = vi.fn<(...args: Parameters<WithSubscriptionNode>) => Promise<ApiResult<never>>>()
      .mockResolvedValue({ ok: false, error: safeError('CANCELLED', 'subscription', '') })
    return { initial, broker }
  }

  it('does not ask for node approval on a timer, but preserves it for manual refresh', async () => {
    const { initial, broker } = declinedNodeRoute()
    const h = await setup(initial, broker)
    await h.boot()
    await advance(5)
    expect(broker).not.toHaveBeenCalled()
    expect(h.getWindowSignal).not.toHaveBeenCalled()
    expect(h.loader).not.toHaveBeenCalled()
    expect(h.files.writeAtomic).toHaveBeenCalledTimes(1)
    expect(await h.backing.read()).toEqual(initial)

    expect(await h.api.updateSubscriptions({ id: id(1), expectedRevision: 0 }))
      .toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
    expect(broker).toHaveBeenCalledExactlyOnceWith({ nodeId: id(2), expectedRevision: 0, signal: expect.any(AbortSignal) }, expect.any(Function))
    expect(h.getWindowSignal).toHaveBeenCalledTimes(1)
    expect(h.loader).not.toHaveBeenCalled()
    expect(h.files.writeAtomic).toHaveBeenCalledTimes(1)
    expect(await h.backing.read()).toEqual(initial)
    await h.shutdown()
  })

  it.each([
    { route: { mode: 'direct' }, proxyArgs: [] },
    { route: { mode: 'local', protocol: 'http', port: 31001 }, proxyArgs: [{ protocol: 'http', port: 31001 }] },
  ] as const)('resumes due refreshes without retry debt after switching node to $route.mode', async ({ route, proxyArgs }) => {
    const { initial, broker } = declinedNodeRoute()
    initial.sources.push({
      ...initial.sources[0], id: id(6), url: otherUrl, subscriptionName: '订阅乙', lastReadAt: new Date(start).toISOString(),
    })
    const h = await setup(initial, broker)
    await h.boot()
    await advance(2)
    expect(h.loader).not.toHaveBeenCalled()

    const switched = await h.api.setSubscriptionRoute({ expectedRevision: 0, route })
    expect(value(switched).revision).toBe(1)
    expect(h.loader).not.toHaveBeenCalled()
    await advance()
    // The old retry delay would still block the overdue source on this tick.
    expect(h.loader).toHaveBeenCalledExactlyOnceWith(initial.sources[0].url, expect.any(AbortSignal), ...proxyArgs)
    const state = value(await h.api.getState())
    expect(state.revision).toBe(2)
    expect(state.sources[0].lastReadAt).toBe(new Date(start + 3 * minute).toISOString())

    await advance(11)
    expect(h.loader).toHaveBeenCalledTimes(1)
    await advance()
    expect(h.loader).toHaveBeenNthCalledWith(2, otherUrl, expect.any(AbortSignal), ...proxyArgs)
    expect(value(await h.api.getState()).revision).toBe(3)
    expect(broker).not.toHaveBeenCalled()
    await h.shutdown()
  })

  it('preserves the prior catalog and ports if a partial download would break a binding', async () => {
    const initial = enabledSeed()
    initial.portBindings.push({ id: id(9), nodeId: id(2), label: '', port: 21001 })
    const h = await setup(initial)
    h.loader.mockResolvedValueOnce({ ok: true, value: { ...payload, proxies: payload.proxies.slice(1), skippedCount: 1 } })
    await h.boot()
    await advance()
    expect(h.loader).toHaveBeenCalledTimes(1)
    expect(await h.backing.read()).toEqual(initial)
    expect(h.files.writeAtomic).toHaveBeenCalledTimes(1)
    await h.shutdown()
  })

  it('cannot arm a timer if boot finishes after shutdown starts', async () => {
    const h = await setup()
    const boot = deferred<void>()
    h.standalone.boot.mockReturnValueOnce(boot.promise)
    const ready = h.boot()
    await h.shutdown()
    boot.resolve()
    await ready
    await advance(10)
    expect(h.loader).not.toHaveBeenCalled()
    expect(h.files.writeAtomic).toHaveBeenCalledTimes(1)
  })

  it('abandons a stuck download on shutdown, ignoring late data and future ticks', async () => {
    const h = await setup()
    const download = deferred<ApiResult<SubscriptionPayload>>()
    h.loader.mockReturnValueOnce(download.promise)
    await h.boot()
    await advance()
    expect(h.loader).toHaveBeenCalledTimes(1)
    await h.shutdown()
    expect(h.loader.mock.calls[0][1].aborted).toBe(true)
    expect(h.standalone.shutdown).toHaveBeenCalledTimes(1)
    download.resolve(loaded)
    await advance(10)
    expect(h.loader).toHaveBeenCalledTimes(1)
    expect((await h.open()).snapshot.revision).toBe(0)
    expect(h.files.writeAtomic).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])('drains an admitted atomic write on shutdown (saved: %s)', async (saved) => {
    const h = await setup()
    const release = deferred<void>()
    const write = h.files.writeAtomic.getMockImplementation()!
    h.files.writeAtomic.mockImplementationOnce(async (path, data) => {
      await release.promise
      if (!saved) throw new Error('synthetic write failure')
      await write(path, data)
    })
    await h.boot()
    await advance()
    expect(h.files.writeAtomic).toHaveBeenCalledTimes(2)
    const quit = vi.fn()
    const quitting = h.shutdown().then(quit)
    await advance(2)
    expect(h.standalone.shutdown).toHaveBeenCalledTimes(1)
    expect(quit).not.toHaveBeenCalled()
    expect(value(await h.api.getState()).revision).toBe(0)
    expect(h.loader).toHaveBeenCalledTimes(1)

    release.resolve()
    await quitting
    expect(quit).toHaveBeenCalledTimes(1)
    expect(value(await h.api.getState()).revision).toBe(Number(saved))
    expect((await h.open()).snapshot.revision).toBe(Number(saved))
  })
})
