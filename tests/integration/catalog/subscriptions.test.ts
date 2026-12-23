import { describe, expect, it, vi } from 'vitest'
import { BindingService } from '../../../src/main/bindings/binding-service.js'
import { CatalogService } from '../../../src/main/catalog/catalog-service.js'
import type { WithSubscriptionNode } from '../../../src/main/standalone/controller.js'
import type { SubscriptionLoader, SubscriptionPayload } from '../../../src/main/subscriptions/import.js'
import { ManagerApiSchemas, MAX_NODES, MAX_NODES_PER_SOURCE, MAX_SOURCES, UUIDSchema, safeError } from '../../../src/shared/contracts.js'
import { createInitialAppState, type AppState } from '../../../src/shared/state.js'
import { error, id, memoryRepository, node, proxy, source, value } from '../../unit/catalog/fixture.js'

const loaded = (names: string[]) => ({ ok: true as const, value: { proxies: names.map((name) => proxy(name)), groups: [] } })
const fetchError = safeError('SUBSCRIPTION_FETCH', 'subscription', '', true)
const failedFetch = { ok: false as const, error: fetchError }

function barrier() {
  let open!: () => void
  const wait = new Promise<void>((resolve) => { open = resolve })
  return { wait, open }
}

describe('subscription catalog with an injected loader and repository', () => {
  it('commits healthy peers once, keeping a bound missing identity and the failed source intact', async () => {
    const [a, b] = [source(1), source(2)]
    const [target, oldA, oldB] = [node(3, a, 'Original'), node(4, a, 'Unbound'), node(5, b, 'Keep')]
    const binding = { id: id(6), port: 21001, label: '', nodeId: target.id }
    const initial = { ...createInitialAppState(), sources: [a, b], nodes: [target, oldA, oldB], portBindings: [binding] }
    const { repository, files, reopen } = await memoryRepository(initial)
    const unavailable = safeError('SUBSCRIPTION_FETCH', 'subscription', '', true)
    const load = vi.fn<SubscriptionLoader>(async (url) => url === a.url ? loaded(['Different']) : { ok: false, error: unavailable })
    const result = value(await new CatalogService(repository, load).updateSubscriptions({ expectedRevision: 0 }))
    expect(result.results).toEqual([{ id: a.id, ok: true, error: null }, { id: b.id, ok: false, error: unavailable }])
    expect(result.state).toMatchObject({
      revision: 1, sources: [{ id: a.id, nodeCount: 1 }, { id: b.id, nodeCount: 1, lastReadAt: b.lastReadAt }],
      portBindings: [{ nodeId: target.id, draftTarget: { nodeName: target.name } }],
    })
    const persisted = await reopen().read()
    expect(persisted.portBindings).toEqual([binding])
    expect(persisted.nodes).toContainEqual({ ...target, sourceStatus: 'missing' })
    expect(persisted.nodes).not.toContainEqual(oldA)
    expect(persisted.nodes.filter(({ sourceId }) => sourceId === b.id)).toEqual([oldB])
    expect(persisted.sources[1]).toEqual(b)
    expect(files.writeAtomic).toHaveBeenCalledTimes(2)
  })

  it('creates independent random source IDs, retains fixed selectors, and renames without reloading', async () => {
    const { repository, reopen, files } = await memoryRepository()
    const groups = [{ name: 'Fixed', type: 'select', proxies: ['Endpoint'] }]
    const load = vi.fn<SubscriptionLoader>(async () => ({ ok: true, value: {
      proxies: [proxy('Endpoint'), proxy('Chain', { 'dialer-proxy': 'Fixed' })], groups,
    } }))
    const service = new CatalogService(repository, load)
    const url = source(1).url
    expect(await service.saveSubscription({ expectedRevision: 0, subscriptionName: 'No URL' })).toMatchObject(error('INVALID_REQUEST'))
    expect(await service.saveSubscription({ expectedRevision: 0, subscriptionName: 'No HTTPS', url: 'http://example.test' })).toMatchObject(error('INVALID_REQUEST'))
    const extraFields = { expectedRevision: 0, id: id(1), url }
    expect(await service.deleteSubscription(extraFields)).toMatchObject(error('INVALID_REQUEST'))
    expect(await service.updateSubscriptions(extraFields)).toMatchObject(error('INVALID_REQUEST'))
    expect(load).not.toHaveBeenCalled()
    const response = await service.saveSubscription({ expectedRevision: 0, subscriptionName: '  第一组  ', url })
    expect(ManagerApiSchemas.saveSubscription.response.parse(response)).toEqual(response)
    const first = value(response)
    const [origin] = first.sources
    expect(UUIDSchema.parse(origin.id)).toBe(origin.id)
    expect(origin.id[14]).toBe('4')
    expect(origin).toMatchObject({ subscriptionName: '第一组', nodeCount: 2 })
    expect(first.nodes.map(({ materializationStatus }) => materializationStatus)).toEqual(['supported', 'supported'])
    expect(await service.saveSubscription({ expectedRevision: 1, subscriptionName: ' 第一组 ', url })).toMatchObject(error('VALIDATION_FAILED'))
    const second = value(await service.saveSubscription({ expectedRevision: 1, subscriptionName: '另一组', url }))
    expect(second.sources[1].id).not.toBe(origin.id)
    expect(second.nodes[2].id).not.toBe(first.nodes[0].id)
    expect((await reopen().read()).sources.map((entry) => [entry.url, entry.groups])).toEqual([[url, groups], [url, groups]])
    const renamed = value(await service.saveSubscription({ expectedRevision: 2, id: origin.id, subscriptionName: ' 改名 ' }))
    expect(renamed.sources[0]).toEqual({ ...origin, subscriptionName: '改名' })
    expect(renamed.nodes).toEqual(second.nodes)
    expect(value(await service.saveSubscription({ expectedRevision: 3, id: origin.id, subscriptionName: '改名' }))).toEqual(renamed)
    expect(load).toHaveBeenCalledTimes(2)
    expect(files.writeAtomic).toHaveBeenCalledTimes(4)
    expect(JSON.stringify(renamed)).not.toMatch(/https:|synthetic-|rawMapping|groups|password|server/)
  })

  it('adds by link alone with collision-free names, separate skips and unsupported nodes, and scheduling off by default', async () => {
    const sources = [source(1, ' 订阅 1 '), source(3)]
    const { repository, reopen } = await memoryRepository({ ...createInitialAppState(), sources })
    const usage = { upload: 0, download: 7, total: 50, expire: 1_800_000_000 }
    const mixed = { proxies: [proxy('Supported'), proxy('Known to the catalog only', { type: 'unsupported' })], groups: [], skippedCount: 2, usage }
    const load = vi.fn<SubscriptionLoader>().mockResolvedValueOnce({ ok: true, value: mixed }).mockResolvedValueOnce(loaded(['Fresh']))
    const service = new CatalogService(repository, load)
    const url = source(9).url
    const first = value(await service.saveSubscription({ expectedRevision: 0, url }))
    const second = value(await service.saveSubscription({ expectedRevision: 1, url }))
    expect(second.sources.map(({ subscriptionName }) => subscriptionName)).toEqual([' 订阅 1 ', '订阅 3', '订阅 2', '订阅 4'])
    const [mixedSource, completeSource] = second.sources.slice(2)
    expect(mixedSource).toStrictEqual({
      id: first.sources[2].id, subscriptionName: '订阅 2', lastReadAt: first.sources[2].lastReadAt, nodeCount: 2, skippedCount: 2, usage,
    })
    expect(completeSource).not.toHaveProperty('autoUpdateMinutes')
    expect(completeSource).not.toHaveProperty('usage')
    expect(completeSource).not.toHaveProperty('skippedCount')
    expect(completeSource.id).not.toBe(mixedSource.id)
    expect(second.nodes.filter(node => node.sourceId === mixedSource.id)).toMatchObject([
      { sourceStatus: 'present', materializationStatus: 'supported' }, { sourceStatus: 'present', materializationStatus: 'unsupported' },
    ])
    expect(ManagerApiSchemas.saveSubscription.response.parse({ ok: true, value: second })).toStrictEqual({ ok: true, value: second })
    expect(JSON.stringify(second)).not.toMatch(/https:|synthetic-|rawMapping|groups|password|server/)
    expect((await reopen().read()).sources.slice(2).map(entry => entry.url)).toEqual([url, url])
    expect(load.mock.calls.map(([address]) => address)).toEqual([url, url])
  })

  it('edits preferences offline and retains the exact URL, name, and last successful metadata until a new read', async () => {
    const origin = { ...source(1), skippedCount: 1, usage: { total: 50, expire: 1_800_000_000 } }
    const target = node(2, origin, 'Stable')
    const initial = { ...createInitialAppState(), sources: [origin], nodes: [target] }
    const { repository, reopen, files } = await memoryRepository(initial)
    const load = vi.fn<SubscriptionLoader>().mockResolvedValue(loaded(['Stable']))
    const service = new CatalogService(repository, load)
    const enabled = value(await service.saveSubscription({ expectedRevision: 0, id: origin.id, autoUpdateMinutes: 15 }))
    expect(enabled.sources[0]).toMatchObject({ subscriptionName: origin.subscriptionName, autoUpdateMinutes: 15, usage: origin.usage, skippedCount: 1 })
    const request = { expectedRevision: 1, id: origin.id, url: origin.url, subscriptionName: 'Renamed' }
    expect(value(await service.saveSubscription(request)).sources[0]).toMatchObject({ subscriptionName: 'Renamed', autoUpdateMinutes: 15 })
    const disabled = value(await service.saveSubscription({ expectedRevision: 2, id: origin.id, autoUpdateMinutes: 0 }))
    expect(disabled.sources[0]).toStrictEqual({ ...enabled.sources[0], subscriptionName: 'Renamed', autoUpdateMinutes: 0 })
    expect(await service.saveSubscription(request)).toMatchObject(error('REVISION_CONFLICT'))
    expect(value(await service.saveSubscription({ expectedRevision: 3, id: origin.id, autoUpdateMinutes: 0 }))).toStrictEqual(disabled)
    expect(load).not.toHaveBeenCalled()
    expect(await reopen().read()).toStrictEqual({ ...initial, revision: 3, sources: [{ ...origin, subscriptionName: 'Renamed', autoUpdateMinutes: 0 }] })
    expect(files.writeAtomic).toHaveBeenCalledTimes(4)

    const newUrl = source(4).url
    const replaced = value(await service.saveSubscription({ expectedRevision: 3, id: origin.id, url: newUrl }))
    expect(replaced.sources[0]).toStrictEqual({
      id: origin.id, subscriptionName: 'Renamed', lastReadAt: replaced.sources[0].lastReadAt, nodeCount: 1, autoUpdateMinutes: 0,
    })
    expect(replaced.sources[0].lastReadAt).not.toBe(origin.lastReadAt)
    expect(replaced.nodes[0].id).toBe(target.id)
    expect(load.mock.calls.map(([address]) => address)).toEqual([newUrl])
    const persisted = await reopen().read()
    expect(persisted.sources).toStrictEqual([{
      id: origin.id, url: newUrl, subscriptionName: 'Renamed', lastReadAt: replaced.sources[0].lastReadAt, groups: [], autoUpdateMinutes: 0,
    }])
    expect(files.writeAtomic).toHaveBeenCalledTimes(5)
  })

  it.each(['http', 'socks5'] as const)('uses the saved %s proxy for adds and replacements, not for metadata edits', async protocol => {
    const { repository } = await memoryRepository()
    const load = vi.fn<SubscriptionLoader>().mockResolvedValue(loaded(['New']))
    const service = new CatalogService(repository, load)
    const route = { mode: 'local', protocol, port: 31001 } as const
    expect(value(await service.setSubscriptionRoute({ expectedRevision: 0, route })).revision).toBe(1)
    const first = source(1)
    const created = value(await service.saveSubscription({ expectedRevision: 1, url: first.url, subscriptionName: first.subscriptionName }))
    const [{ id }] = created.sources
    const second = source(2)
    expect(value(await service.saveSubscription({ expectedRevision: 2, id, url: second.url })).subscriptionRoute).toEqual(route)
    value(await service.saveSubscription({ expectedRevision: 3, id, subscriptionName: 'Renamed' }))
    expect(value(await service.deleteSubscription({ expectedRevision: 4, id })).subscriptionRoute).toEqual(route)
    expect(load.mock.calls).toEqual([first.url, second.url].map(url => [url, expect.any(AbortSignal), { protocol, port: 31001 }]))
  })

  it('rejects a malformed loaded route rather than interpreting it as direct', async () => {
    const initial = { ...createInitialAppState(), sources: [source(1)], subscriptionRoute: { mode: 'local', protocol: 'http' } }
    const mutate = vi.fn()
    const load = vi.fn<SubscriptionLoader>()
    const service = new CatalogService({ read: async () => initial as AppState, mutate }, load)
    expect(await service.updateSubscriptions({ expectedRevision: 0 })).toMatchObject(error('SUBSCRIPTION_PROXY'))
    expect(load).not.toHaveBeenCalled()
    expect(mutate).not.toHaveBeenCalled()
  })

  it.each([undefined, 0, 65_536, 1.5, '31001'])('fails closed when the node controller supplies an unusable port (%s)', async port => {
    const origin = { ...source(1), url: 'https://example.com/synthetic-subscription' }
    const target = node(2, origin, 'Available')
    const initial: AppState = {
      ...createInitialAppState(), sources: [origin], nodes: [target], subscriptionRoute: { mode: 'node', nodeId: target.id },
    }
    const { repository, files } = await memoryRepository(initial)
    const load = vi.fn<SubscriptionLoader>()
    const withNode: WithSubscriptionNode = async ({ signal }, use) => ({ ok: true, value: await use(port as number, signal) })
    const service = new CatalogService(repository, load, withNode)
    expect(await service.updateSubscriptions({ expectedRevision: 0 })).toMatchObject(error('SUBSCRIPTION_NODE'))
    expect(load).not.toHaveBeenCalled()
    expect(await repository.read()).toEqual(initial)
    expect(files.writeAtomic).toHaveBeenCalledTimes(1)
  })

  it('rejects additions at the source limit before invoking the loader', async () => {
    const sources = Array.from({ length: MAX_SOURCES }, (_, index) => source(index + 1))
    const { repository, files } = await memoryRepository({ ...createInitialAppState(), sources })
    const load = vi.fn<SubscriptionLoader>(async () => loaded(['New']))
    const service = new CatalogService(repository, load)
    expect(await service.saveSubscription({ expectedRevision: 0, subscriptionName: '超额', url: source(200).url })).toMatchObject(error('SUBSCRIPTION_LIMIT'))
    expect(load).not.toHaveBeenCalled()
    expect(files.writeAtomic).toHaveBeenCalledTimes(1)
  })

  it('replaces URL and preserves exact bound identity only after a successful read', async () => {
    const origin = source(1)
    const original = node(2, origin, 'Stable')
    const binding = { id: id(3), port: 30, label: '', nodeId: original.id }
    const initial = { ...createInitialAppState(), sources: [origin], nodes: [original], portBindings: [binding] }
    const { repository, reopen, files } = await memoryRepository(initial)
    const load = vi.fn<SubscriptionLoader>().mockRejectedValueOnce(new Error('synthetic-read-diagnostic')).mockResolvedValueOnce({
      ok: true, value: { proxies: [proxy('Stable', { port: 444 })], groups: [] },
    })
    const service = new CatalogService(repository, load)
    const request = { expectedRevision: 0, id: origin.id, subscriptionName: '新名称', url: source(2).url }
    const failure = await service.saveSubscription(request)
    expect(failure).toMatchObject(error('SUBSCRIPTION_FETCH'))
    expect(JSON.stringify(failure)).not.toContain('synthetic-read-diagnostic')
    expect(await reopen().read()).toEqual(initial)
    const replaced = value(await service.saveSubscription(request))
    expect(replaced).toMatchObject({ revision: 1, sources: [{ id: origin.id, subscriptionName: '新名称' }], nodes: [{ id: original.id }] })
    const persisted = await reopen().read()
    expect(persisted.sources[0].url).toBe(request.url)
    expect(persisted.sources[0].lastReadAt).not.toBe(origin.lastReadAt)
    expect(persisted.nodes[0].rawMapping.port).toBe(444)
    expect(persisted.portBindings).toEqual([binding])
    expect(files.writeAtomic).toHaveBeenCalledTimes(2)
  })

  it('accepts an ID-only edit of a redacted source without loading or committing', async () => {
    const a = source(1, '  线路 / 备用  ')
    const b = source(2, '线路 / 应急')
    const initial = { ...createInitialAppState(), sources: [a, b] }
    const { repository, reopen, files } = await memoryRepository(initial)
    const mutate = vi.fn(repository.mutate.bind(repository))
    const load = vi.fn<SubscriptionLoader>()
    const service = new CatalogService({ read: () => repository.read(), mutate }, load)
    const request = { expectedRevision: 0, id: a.id }
    expect(value(await service.saveSubscription(request))).toMatchObject({
      revision: 0, sources: [a, b].map(({ id }) => ({ id, subscriptionName: '订阅名称已隐藏' })),
    })
    expect(await service.saveSubscription({ ...request, expectedRevision: 1 })).toMatchObject(error('REVISION_CONFLICT'))
    expect(await service.saveSubscription({ ...request, id: id(99) })).toMatchObject(error('NOT_FOUND'))
    expect(await reopen().read()).toEqual(initial)
    expect(load).not.toHaveBeenCalled()
    expect(mutate).not.toHaveBeenCalled()
    expect(files.writeAtomic).toHaveBeenCalledTimes(1)
  })

  it('keeps two redacted source names independent through URL replacement, failed writes and a real rename', async () => {
    const a = source(1, '  线路 / 备用  ')
    const b = source(2, '线路 / 应急')
    const original = node(3, a, 'Stable')
    const peer = node(4, b, 'Stable')
    const binding = { id: id(5), port: 35, label: '', nodeId: original.id }
    const initial = { ...createInitialAppState(), sources: [a, b], nodes: [original, peer], portBindings: [binding] }
    const { repository, reopen, files } = await memoryRepository(initial)
    const load = vi.fn<SubscriptionLoader>().mockResolvedValueOnce(failedFetch).mockResolvedValue(loaded(['Stable']))
    const service = new CatalogService(repository, load)
    const request = { expectedRevision: 0, id: a.id, url: source(6).url }
    expect(await service.saveSubscription({ expectedRevision: 0 })).toMatchObject(error('INVALID_REQUEST'))
    expect(await service.saveSubscription({ expectedRevision: 0, url: request.url, subscriptionName: '' })).toMatchObject(error('INVALID_REQUEST'))
    expect(await service.saveSubscription({ ...request, subscriptionName: '' })).toMatchObject(error('INVALID_REQUEST'))
    expect(load).not.toHaveBeenCalled()
    expect(await service.saveSubscription(request)).toMatchObject(error('SUBSCRIPTION_FETCH'))
    expect(files.writeAtomic).toHaveBeenCalledTimes(1)
    expect(await reopen().read()).toEqual(initial)

    files.writeAtomic.mockRejectedValueOnce(new Error('synthetic-storage-diagnostic'))
    const failed = await service.saveSubscription(request)
    expect(failed).toMatchObject(error('STORAGE_WRITE_FAILED'))
    expect(JSON.stringify(failed)).not.toMatch(/synthetic-|https:/)
    expect(await repository.read()).toEqual(initial)
    expect(await reopen().read()).toEqual(initial)

    const reply = await service.saveSubscription(request)
    expect(ManagerApiSchemas.saveSubscription.response.parse(reply)).toEqual(reply)
    const replaced = value(reply)
    expect(replaced).toMatchObject({ revision: 1, sources: [a, b].map(({ id }) => ({ id, subscriptionName: '订阅名称已隐藏' })),
      nodes: [{ id: original.id }, { id: peer.id }], portBindings: [{ nodeId: original.id }] })
    expect(JSON.stringify(replaced)).not.toMatch(/synthetic-|线路 \/|https:|rawMapping/)
    const persisted = await reopen().read()
    expect(persisted.sources).toEqual([{ ...a, url: request.url, lastReadAt: replaced.sources[0].lastReadAt }, b])
    expect(persisted.portBindings).toEqual([binding])
    expect(await service.saveSubscription({ expectedRevision: 1, id: b.id, subscriptionName: a.subscriptionName })).toMatchObject(error('VALIDATION_FAILED'))
    const renamed = value(await service.saveSubscription({ expectedRevision: 1, id: b.id, subscriptionName: '  应急线路  ' }))
    expect(renamed).toMatchObject({ revision: 2, sources: [replaced.sources[0], { ...replaced.sources[1], subscriptionName: '应急线路' }] })
    expect((await reopen().read()).sources).toEqual([persisted.sources[0], { ...b, subscriptionName: '应急线路' }])
    expect(load.mock.calls.map(([url]) => url)).toEqual([request.url, request.url, request.url])
    expect(files.writeAtomic).toHaveBeenCalledTimes(4)
  })

  it('rejects a stale URL-only edit rather than restoring the name from before the download', async () => {
    const origin = source(1, '线路 / 备用')
    const { repository, reopen, files } = await memoryRepository({ ...createInitialAppState(), sources: [origin] })
    const entered = barrier()
    const release = barrier()
    const service = new CatalogService(repository, async () => {
      entered.open(); await release.wait
      return loaded(['Late'])
    })
    const replacing = service.saveSubscription({ expectedRevision: 0, id: origin.id, url: source(2).url })
    await Promise.race([entered.wait, replacing])
    const renamed = await service.saveSubscription({ expectedRevision: 0, id: origin.id, subscriptionName: '新名称' })
    release.open()
    expect(value(renamed).revision).toBe(1)
    expect(await replacing).toMatchObject(error('REVISION_CONFLICT'))
    expect(await reopen().read()).toEqual({ ...createInitialAppState(), revision: 1, sources: [{ ...origin, subscriptionName: '新名称' }] })
    expect(files.writeAtomic).toHaveBeenCalledTimes(2)
  })

  it('restores a bound identity after a single-source update resolves an ambiguity', async () => {
    const [a, b] = [source(1), source(2)]
    const target = node(3, a, 'Same')
    const peer = node(4, b, 'Same')
    const binding = { id: id(5), port: 34, label: '', nodeId: target.id }
    const initial = { ...createInitialAppState(), sources: [a, b], nodes: [target, peer], portBindings: [binding] }
    const { repository, reopen } = await memoryRepository(initial)
    const load = vi.fn<SubscriptionLoader>().mockResolvedValueOnce(loaded(['Same', 'Same'])).mockResolvedValueOnce(loaded(['Same']))
    const service = new CatalogService(repository, load)
    const ambiguous = value(await service.updateSubscriptions({ expectedRevision: 0, id: a.id }))
    expect(ambiguous.state.nodes).toMatchObject([
      { id: target.id, sourceStatus: 'ambiguous', materializationStatus: 'unsupported' },
      { id: peer.id, sourceStatus: 'present', materializationStatus: 'supported' },
    ])
    const restored = value(await service.updateSubscriptions({ expectedRevision: 1, id: a.id }))
    expect(restored.state).toMatchObject({ revision: 2, nodes: [{ id: target.id, sourceStatus: 'present', materializationStatus: 'supported' }, { id: peer.id }] })
    expect(restored.results).toEqual([{ id: a.id, ok: true, error: null }])
    expect((await reopen().read()).portBindings).toEqual([binding])
    expect(load.mock.calls.map(([url]) => url)).toEqual([a.url, a.url])
  })

  it('does not choose a survivor when a partial refresh could resolve a bound duplicate', async () => {
    const origin = { ...source(1), skippedCount: 2, usage: { total: 500 }, autoUpdateMinutes: 30 }
    const ambiguous = { ...node(2, origin, 'Same', 'ambiguous'), rawMapping: {} }
    const binding = { id: id(3), port: 40, label: '', nodeId: ambiguous.id }
    const initial = { ...createInitialAppState(), sources: [origin], nodes: [ambiguous], portBindings: [binding] }
    const { repository, reopen, files } = await memoryRepository(initial)
    const payload = { proxies: [proxy('Same', { port: 444 })], groups: [], skippedCount: 1, usage: { total: 600 } }
    const load = vi.fn<SubscriptionLoader>().mockResolvedValueOnce({ ok: true, value: payload }).mockResolvedValueOnce(loaded(['Same']))
    const service = new CatalogService(repository, load)
    const rejected = value(await service.updateSubscriptions({ expectedRevision: 0, id: origin.id }))
    expect(rejected.results).toEqual([{ id: origin.id, ok: false, error: safeError('SUBSCRIPTION_PARTIAL', 'subscription', '') }])
    expect(rejected.state.revision).toBe(0)
    expect(await reopen().read()).toStrictEqual(initial)
    expect(files.writeAtomic).toHaveBeenCalledTimes(1)

    const complete = value(await service.updateSubscriptions({ expectedRevision: 0, id: origin.id }))
    expect(complete.state.nodes).toMatchObject([{ id: ambiguous.id, sourceStatus: 'present', materializationStatus: 'supported' }])
    expect(complete.state.sources).toStrictEqual([{
      id: origin.id, subscriptionName: origin.subscriptionName, lastReadAt: complete.state.sources[0].lastReadAt,
      nodeCount: 1, autoUpdateMinutes: 30,
    }])
    expect((await reopen().read()).portBindings).toStrictEqual([binding])
    expect(files.writeAtomic).toHaveBeenCalledTimes(2)
  })

  it('rejects changed or ambiguous dialer chains, yet commits unbound peers and unrelated changes to the same source', async () => {
    const groups = [{ name: 'Dialer', type: 'select', proxies: ['Hop'] }]
    const a = { ...source(1), groups, skippedCount: 2, usage: { total: 50 }, autoUpdateMinutes: 30 }
    const b = source(2)
    const trunk = { ...node(3, a, 'Root'), rawMapping: proxy('Root', { 'dialer-proxy': 'Dialer' }) }
    const hop = node(4, a, 'Hop')
    const unused = node(5, a, 'Unused')
    const peer = node(6, b, 'Hop')
    const binding = { id: id(7), port: 41, label: '', nodeId: trunk.id }
    const initial = { ...createInitialAppState(), sources: [a, b], nodes: [trunk, hop, unused, peer], portBindings: [binding] }
    const { repository, reopen, files } = await memoryRepository(initial)
    const mixed = { groups, usage: { total: 70 }, skippedCount: 1 }
    let candidate: SubscriptionPayload = { ...mixed, proxies: [trunk.rawMapping, proxy('Hop', { port: 444 })] }
    const load: SubscriptionLoader = async url => ({ ok: true, value: url === b.url
      ? { ...loaded(['Peer updated']).value, skippedCount: 1 }
      : candidate })
    const service = new CatalogService(repository, load)
    const result = value(await service.updateSubscriptions({ expectedRevision: 0 }))
    const partial = safeError('SUBSCRIPTION_PARTIAL', 'subscription', '')
    expect(result.results).toStrictEqual([{ id: a.id, ok: false, error: partial }, { id: b.id, ok: true, error: null }])
    expect(result.state).toMatchObject({ revision: 1, sources: [{ id: a.id, lastReadAt: a.lastReadAt, skippedCount: 2 }, { id: b.id, skippedCount: 1 }] })
    const beforeReplacement = await reopen().read()
    expect(beforeReplacement.sources[0]).toStrictEqual(a)
    expect(beforeReplacement.nodes.slice(0, 3)).toStrictEqual([trunk, hop, unused])
    expect(beforeReplacement.portBindings).toStrictEqual([binding])

    candidate = { ...mixed, proxies: [trunk.rawMapping, hop.rawMapping, proxy('Hop', { port: 444 })] }
    const failedReplacement = await service.saveSubscription({ expectedRevision: 1, id: a.id, url: source(9).url,
      subscriptionName: 'Rejected edit', autoUpdateMinutes: 0 })
    expect(failedReplacement).toStrictEqual({ ok: false, error: partial })
    expect(await reopen().read()).toStrictEqual(beforeReplacement)
    expect(files.writeAtomic).toHaveBeenCalledTimes(2)

    candidate = { ...mixed, proxies: [trunk.rawMapping, hop.rawMapping, proxy('Only an unbound change')] }
    const accepted = value(await service.updateSubscriptions({ expectedRevision: 1, id: a.id }))
    expect(accepted.results).toStrictEqual([{ id: a.id, ok: true, error: null }])
    expect(accepted.state).toMatchObject({
      revision: 2,
      sources: [{ id: a.id, nodeCount: 3, usage: mixed.usage, skippedCount: 1, autoUpdateMinutes: 30 }, result.state.sources[1]],
      nodes: [{ id: trunk.id, materializationStatus: 'supported' }, { id: hop.id }, { name: 'Only an unbound change' }, { name: 'Peer updated' }],
    })
    const saved = await reopen().read()
    expect(saved.nodes.slice(0, 2)).toStrictEqual([trunk, hop])
    expect(saved.nodes.some(({ id }) => id === unused.id)).toBe(false)
    expect(saved.portBindings).toStrictEqual([binding])
    expect(files.writeAtomic).toHaveBeenCalledTimes(3)
  })

  it('protects a bound missing source until the user explicitly rebinds its port', async () => {
    const [a, b] = [source(1), source(2)]
    const [target, peer] = [node(3, a, 'Same', 'missing'), node(4, b, 'Same')]
    const row = { id: id(5), port: 31, label: '', nodeId: target.id }
    const initial = { ...createInitialAppState(), sources: [a, b], nodes: [target, peer], portBindings: [row] }
    const { repository, reopen, files } = await memoryRepository(initial)
    const load = vi.fn<SubscriptionLoader>()
    const service = new CatalogService(repository, load)
    expect(await service.deleteSubscription({ expectedRevision: 0, id: a.id })).toMatchObject(error('SOURCE_IN_USE'))
    expect(await repository.read()).toEqual(initial)
    value(await new BindingService(repository).selectNode({ expectedRevision: 0, bindingId: row.id, nodeId: peer.id }))
    expect(await service.deleteSubscription({ expectedRevision: 0, id: a.id })).toMatchObject(error('REVISION_CONFLICT'))
    const removed = value(await service.deleteSubscription({ expectedRevision: 1, id: a.id }))
    expect(removed).toMatchObject({ revision: 2, sources: [{ id: b.id }], nodes: [{ id: peer.id }], portBindings: [{ nodeId: peer.id }] })
    expect(await reopen().read()).toEqual({ ...initial, revision: 2, sources: [b], nodes: [peer], portBindings: [{ ...row, nodeId: peer.id }] })
    expect(load).not.toHaveBeenCalled()
    expect(files.writeAtomic).toHaveBeenCalledTimes(3)
  })

  it('isolates retained-row overflow and malformed snapshots from a successful peer', async () => {
    const [a, b, c] = [source(1), source(2), source(3)]
    const [oldA, oldB] = [node(4, a, 'Bound'), node(5, b, 'Existing')]
    const binding = { id: id(6), port: 32, label: '', nodeId: oldA.id }
    const initial = { ...createInitialAppState(), sources: [a, b, c], nodes: [oldA, oldB], portBindings: [binding] }
    const { repository, files } = await memoryRepository(initial)
    const load: SubscriptionLoader = async (url) => {
      if (url === a.url) return loaded(Array.from({ length: MAX_NODES_PER_SOURCE }, (_, i) => `Incoming ${i}`))
      if (url === b.url) return { ok: true, value: { proxies: [proxy('Broken', { size: Infinity })], groups: [] } }
      return loaded(['Updated'])
    }
    const result = await new CatalogService(repository, load).updateSubscriptions({ expectedRevision: 0 })
    expect(ManagerApiSchemas.updateSubscriptions.response.parse(result)).toEqual(result)
    expect(value(result).results).toMatchObject([
      { id: a.id, ...error('SUBSCRIPTION_LIMIT') }, { id: b.id, ...error('SUBSCRIPTION_FORMAT') }, { id: c.id, ok: true, error: null },
    ])
    const saved = await repository.read()
    expect(saved).toMatchObject({ revision: 1, sources: [a, b, { id: c.id }], nodes: [oldA, oldB, { name: 'Updated' }], portBindings: [binding] })
    expect(files.writeAtomic).toHaveBeenCalledTimes(2)
  })

  it('admits shrinkage before growth at global capacity and reports the overflow on its own source', async () => {
    const [a, b, c] = [source(1), source(2), source(3)]
    const fixed = Array.from({ length: Math.ceil((MAX_NODES - 4) / MAX_NODES_PER_SOURCE) }, (_, index) => source(10 + index))
    const initial = { ...createInitialAppState(), sources: [a, b, c, ...fixed], nodes: [
      node(50, a, 'Grow A'), node(51, b, 'Grow B'), node(52, c, 'Shrink A'), node(53, c, 'Shrink B'),
      ...Array.from({ length: MAX_NODES - 4 }, (_, i) => ({
        id: id(100 + i), sourceId: fixed[Math.floor(i / MAX_NODES_PER_SOURCE)].id, name: `Fixed ${i}`,
        rawMapping: {}, sourceStatus: 'ambiguous' as const,
      })),
    ] }
    const { repository, files } = await memoryRepository(initial)
    const fasterPeer = barrier()
    const load: SubscriptionLoader = async (url) => {
      if (url === a.url) { await fasterPeer.wait; return loaded(['Grow A', 'A gains']) }
      if (url === b.url) { fasterPeer.open(); return loaded(['Grow B', 'B gains']) }
      if (url === c.url) return loaded(['Shrink A'])
      return failedFetch
    }
    const result = value(await new CatalogService(repository, load).updateSubscriptions({ expectedRevision: 0 }))
    expect(result.results.slice(0, 3)).toEqual([
      { id: a.id, ok: true, error: null }, { id: b.id, ok: false, error: expect.objectContaining({ code: 'SUBSCRIPTION_LIMIT' }) },
      { id: c.id, ok: true, error: null },
    ])
    expect(result.state).toMatchObject({ revision: 1, sources: [{ id: a.id, nodeCount: 2 }, { id: b.id, lastReadAt: b.lastReadAt, nodeCount: 1 },
      { id: c.id, nodeCount: 1 }, ...fixed.map(({ id, lastReadAt }) => ({ id, lastReadAt }))] })
    expect(result.state.nodes).toHaveLength(MAX_NODES)
    expect((await repository.read()).nodes.filter(({ sourceId }) => sourceId === b.id)).toEqual([initial.nodes[1]])
    expect(files.writeAtomic).toHaveBeenCalledTimes(2)
  }, 10_000)

  it('keeps the new loader error codes without exposing diagnostics or rewriting failed sources', async () => {
    const codes = ['SUBSCRIPTION_EMPTY', 'SUBSCRIPTION_HTML', 'SUBSCRIPTION_PROVIDER', 'SUBSCRIPTION_AUTH'] as const
    const sources = codes.map((_, index) => source(index + 1))
    const initial = { ...createInitialAppState(), sources }
    const { repository, reopen, files } = await memoryRepository(initial)
    const load: SubscriptionLoader = async url => ({
      ok: false, error: { ...safeError(codes[sources.findIndex(entry => entry.url === url)], 'storage', ''), safeMessage: url },
    })
    const reply = await new CatalogService(repository, load).updateSubscriptions({ expectedRevision: 0 })
    const result = value(reply)
    expect(result.results).toStrictEqual(sources.map(({ id }, index) => ({ id, ok: false, error: safeError(codes[index], 'subscription', '') })))
    expect(ManagerApiSchemas.updateSubscriptions.response.parse(reply)).toStrictEqual(reply)
    expect(JSON.stringify(reply)).not.toMatch(/https:|synthetic-/)
    expect(await reopen().read()).toStrictEqual(initial)
    expect(files.writeAtomic).toHaveBeenCalledTimes(1)
  })

  it('does not persist or expose malformed metadata from a loader', async () => {
    const origin = source(1)
    const initial = { ...createInitialAppState(), sources: [origin] }
    const { repository, reopen, files } = await memoryRepository(initial)
    const malformed = { ...loaded(['Incoming']).value, usage: { total: 7, header: origin.url } }
    const service = new CatalogService(repository, async () => ({ ok: true, value: malformed }))
    const result = value(await service.updateSubscriptions({ expectedRevision: 0 }))
    expect(result.results).toStrictEqual([{ id: origin.id, ok: false, error: safeError('SUBSCRIPTION_FORMAT', 'subscription', '') }])
    expect(JSON.stringify(result)).not.toMatch(/https:|synthetic-/)
    expect(await reopen().read()).toStrictEqual(initial)
    expect(files.writeAtomic).toHaveBeenCalledTimes(1)
  })

  it('updates only the requested source and avoids revision writes for empty or all-failed batches', async () => {
    const [a, b] = [source(1), source(2)]
    const initial = { ...createInitialAppState(), sources: [a, b], nodes: [node(3, a, 'Keep A'), node(4, b, 'Keep B')] }
    const { repository, reopen, files } = await memoryRepository(initial)
    const load = vi.fn<SubscriptionLoader>(async (url) => {
      if (url === a.url) throw new Error('synthetic-internal-secret')
      return { ok: false, error: { ...fetchError, safeMessage: 'synthetic-unsafe-text' } }
    })
    const service = new CatalogService(repository, load)
    expect(await service.updateSubscriptions({ expectedRevision: 1 })).toMatchObject(error('REVISION_CONFLICT'))
    expect(await service.updateSubscriptions({ expectedRevision: 0, id: id(99) })).toMatchObject(error('NOT_FOUND'))
    expect(load).not.toHaveBeenCalled()
    const single = value(await service.updateSubscriptions({ expectedRevision: 0, id: b.id }))
    expect(single.results).toEqual([{ id: b.id, ...failedFetch }])
    expect(load.mock.calls.map(([url]) => url)).toEqual([b.url])
    const all = value(await service.updateSubscriptions({ expectedRevision: 0 }))
    expect(all.results).toEqual([{ id: a.id, ...failedFetch }, { id: b.id, ...failedFetch }])
    expect(all.state.revision).toBe(0)
    expect(await reopen().read()).toEqual(initial)
    expect(files.writeAtomic).toHaveBeenCalledTimes(1)
    const empty = await memoryRepository()
    expect(value(await new CatalogService(empty.repository, load).updateSubscriptions({ expectedRevision: 0 })).results).toEqual([])
    expect(empty.files.writeAtomic).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])('rejects a stale in-flight batch even when its loader returns ok=%s', async (ok) => {
    const origin = source(1)
    const initial = { ...createInitialAppState(), sources: [origin], nodes: [node(2, origin, 'Old')] }
    const { repository, files } = await memoryRepository(initial)
    const started = barrier()
    const release = barrier()
    const service = new CatalogService(repository, async () => {
      started.open(); await release.wait
      return ok ? loaded(['Late']) : failedFetch
    })
    const update = service.updateSubscriptions({ expectedRevision: 0 })
    await started.wait
    const winner = value(await new BindingService(repository).saveBinding({ expectedRevision: 0, binding: { port: 33, label: '', nodeId: null } }))
    release.open()
    expect(await update).toMatchObject(error('REVISION_CONFLICT'))
    expect(await repository.read()).toEqual(winner)
    expect(files.writeAtomic).toHaveBeenCalledTimes(2)
  })

  it('bounds concurrent reads and stops starting new ones on cancellation, without publishing completed peers', async () => {
    const sources = Array.from({ length: 10 }, (_, index) => source(index + 1))
    const initial = { ...createInitialAppState(), sources }
    const { repository, files } = await memoryRepository(initial)
    const entered = barrier()
    const release = barrier()
    let inFlight = 0
    const load = vi.fn<SubscriptionLoader>(async () => {
      if (++inFlight === 2) entered.open()
      await release.wait
      inFlight--
      return loaded(['Completed'])
    })
    const service = new CatalogService(repository, load)
    const cancel = new AbortController()
    const update = service.updateSubscriptions({ expectedRevision: 0 }, cancel.signal)
    await entered.wait
    const started = load.mock.calls.length
    expect(started).toBeGreaterThan(1)
    expect(started).toBeLessThan(sources.length)
    cancel.abort()
    release.open()
    expect(await update).toMatchObject(error('CANCELLED'))
    expect(load.mock.calls.every(([, signal]) => signal === cancel.signal)).toBe(true)
    expect(load).toHaveBeenCalledTimes(started)
    expect(await repository.read()).toEqual(initial)
    expect(files.writeAtomic).toHaveBeenCalledTimes(1)
  })

  it('cancels a replacement while waiting to enter the serialized commit', async () => {
    const origin = source(1)
    const initial = { ...createInitialAppState(), sources: [origin], nodes: [node(2, origin, 'Old')] }
    const { repository, files } = await memoryRepository(initial)
    const pending = barrier()
    const release = barrier()
    const service = new CatalogService({
      read: () => repository.read(),
      mutate: async (revision, change) => {
        pending.open(); await release.wait
        return repository.mutate(revision, change)
      },
    }, async () => loaded(['New']))
    const cancel = new AbortController()
    const update = service.saveSubscription({ expectedRevision: 0, id: origin.id, subscriptionName: 'New', url: source(2).url }, cancel.signal)
    await pending.wait
    cancel.abort()
    release.open()
    expect(await update).toMatchObject(error('CANCELLED'))
    expect(await repository.read()).toEqual(initial)
    expect(files.writeAtomic).toHaveBeenCalledTimes(1)
  })

  it('reports the real outcome when cancellation comes after the atomic write has begun', async () => {
    const origin = source(1)
    const initial = { ...createInitialAppState(), sources: [origin] }
    const { repository, reopen, files } = await memoryRepository(initial)
    const writing = barrier()
    const release = barrier()
    const write = files.writeAtomic.getMockImplementation()!
    files.writeAtomic.mockImplementationOnce(async (path, bytes) => {
      writing.open(); await release.wait
      await write(path, bytes)
    })
    const service = new CatalogService(repository, async () => loaded(['Committed']))
    const cancel = new AbortController()
    const update = service.updateSubscriptions({ expectedRevision: 0 }, cancel.signal)
    await writing.wait
    expect(await reopen().read()).toEqual(initial)
    cancel.abort()
    release.open()
    expect(value(await update).state).toMatchObject({ revision: 1, nodes: [{ name: 'Committed' }] })
    expect((await reopen().read()).revision).toBe(1)
    expect(files.writeAtomic).toHaveBeenCalledTimes(2)
  })

  it('returns a storage error without publishing any successful candidate and can retry the same revision', async () => {
    const [a, b] = [source(1), source(2)]
    const initial = { ...createInitialAppState(), sources: [a, b], nodes: [node(3, a, 'Old')] }
    const { repository, reopen, files } = await memoryRepository(initial)
    files.writeAtomic.mockRejectedValueOnce(new Error('synthetic-storage-private'))
    const service = new CatalogService(repository, async (url) => url === a.url ? loaded(['Fresh']) : failedFetch)
    const result = await service.updateSubscriptions({ expectedRevision: 0 })
    expect(result).toMatchObject(error('STORAGE_WRITE_FAILED'))
    expect(JSON.stringify(result)).not.toMatch(/synthetic-storage-private|Fresh/)
    expect(await repository.read()).toEqual(initial)
    expect(await reopen().read()).toEqual(initial)
    const retried = value(await service.updateSubscriptions({ expectedRevision: 0 }))
    expect(retried.state).toMatchObject({ revision: 1, nodes: [{ name: 'Fresh' }] })
    expect(retried.results).toEqual([{ id: a.id, ok: true, error: null }, { id: b.id, ...failedFetch }])
    expect((await reopen().read()).revision).toBe(1)
    expect(files.writeAtomic).toHaveBeenCalledTimes(3)
  })
})
