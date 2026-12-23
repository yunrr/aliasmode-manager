import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { CatalogService } from '../../../src/main/catalog/catalog-service.js'
import { compileStandalone } from '../../../src/main/standalone/compiler.js'
import { createSubscriptionLoader } from '../../../src/main/subscriptions/import.js'
import { safeError } from '../../../src/shared/contracts.js'
import { createInitialAppState } from '../../../src/shared/state.js'
import { id, memoryRepository, node, source, value } from '../../unit/catalog/fixture.js'

const sourceUrl = 'https://subscriptions.example.net/fixture'
const fakeUuid = 'de000000-0000-4000-8000-000000000001'
const fakePin = 'ab'.repeat(32)
const fakeKey = Buffer.alloc(32, 7).toString('base64url')

function loader(bodyFor: (path: string) => string, hold?: (path: string, send: () => void) => void) {
  type Transport = Parameters<typeof createSubscriptionLoader>[0]
  const request = vi.fn<Transport['request']>((options, respond) => Object.assign(new EventEmitter(), {
    destroy() {},
    end() {
      const path = options.path ?? ''
      const send = () => {
        const body = Buffer.from(bodyFor(path))
        respond(Object.assign(Readable.from([body]), {
          statusCode: 200, complete: true, headers: { 'content-length': String(body.length) },
        }))
      }
      if (hold) hold(path, send)
      else send()
    },
  }))
  return { request, load: createSubscriptionLoader({ resolve: async () => [{ address: '1.1.1.1', family: 4 }], request }) }
}

const variants = [
  `hysteria2://synthetic%3Apass@quic.example.test:443/?insecure=false&pinSHA256=${fakePin}&sni=quic.example.test&fixtureLabel=lab&fixtureNote=`,
  `hy2://synthetic-pass@hop.example.test:8443?insecure=true&pinSHA256=${fakePin}&sni=hop.example.test&mport=10000-10005&fixtureLabel=lab&fixtureNote=`,
  `vless://${fakeUuid}@tls.example.test:443?encryption=none&fp=chrome&headerType=none&host=front.example.test&insecure=0&path=%2Fa%3Fx%3D%252F&security=tls&serviceName=&sni=tls.example.test&type=ws&quicSecurity=none&key=&seed=&fixtureLabel=lab&fixtureNote=`,
  `vless://${fakeUuid}@reality.example.test:443?encryption=none&flow=xtls-rprx-vision&fp=chrome&headerType=none&host=&insecure=0&path=&pbk=${fakeKey}&security=reality&serviceName=&sid=00ab&sni=reality.example.test&type=tcp&quicSecurity=none&key=&seed=&fixtureLabel=lab&fixtureNote=`,
]

function encode(text: string): string {
  return Buffer.from(text).toString('base64')
}

describe('local subscription conversion through the Manager loader', () => {
  it('retains all 35 nodes of the four legacy fixtures without reordering, dropping or forwarding extensions', async () => {
    const names = Array.from({ length: 35 }, (_, i) => i < 2 ? '同名节点' : `合成节点 ${i} 🌱`)
    const body = encode(names.map((name, i) => `${variants[i % variants.length]}#${encodeURIComponent(name)}`).join('\r\n'))
    const { load, request } = loader(() => body.match(/.{1,76}/g)?.join('\r\n') ?? body)
    const result = await load(sourceUrl, new AbortController().signal)
    expect(request).toHaveBeenCalledOnce()
    const payload = value(result)
    expect(payload.groups).toEqual([])
    expect(payload.proxies.map(({ name }) => name)).toEqual(names)
    expect(payload.proxies[0]).toEqual({
      name: names[0], type: 'hysteria2', server: 'quic.example.test', port: 443,
      password: 'synthetic:pass', sni: 'quic.example.test', fingerprint: fakePin, 'skip-cert-verify': false,
    })
    expect(payload.proxies[1]).toEqual({
      name: names[1], type: 'hysteria2', server: 'hop.example.test', port: 8443, ports: '10000-10005',
      password: 'synthetic-pass', sni: 'hop.example.test', fingerprint: fakePin, 'skip-cert-verify': true,
    })
    expect(payload.proxies[2]).toEqual({
      name: names[2], type: 'vless', server: 'tls.example.test', port: 443, uuid: fakeUuid,
      network: 'ws', encryption: 'none', udp: true, tls: true, servername: 'tls.example.test', 'skip-cert-verify': false,
      'client-fingerprint': 'chrome', 'ws-opts': { path: '/a?x=%2F', headers: { Host: 'front.example.test' } },
    })
    expect(payload.proxies[3]).toEqual({
      name: names[3], type: 'vless', server: 'reality.example.test', port: 443, uuid: fakeUuid,
      network: 'tcp', encryption: 'none', udp: true, tls: true, servername: 'reality.example.test', 'skip-cert-verify': false,
      'client-fingerprint': 'chrome', flow: 'xtls-rprx-vision', 'reality-opts': { 'public-key': fakeKey, 'short-id': '00ab' },
    })
  })

  it.each([
    { encoding: 'plain', wrap: (text: string) => text },
    { encoding: 'Base64', wrap: encode },
  ])('keeps good rows and returns only a count for rejected $encoding rows', async ({ wrap }) => {
    const text = `\uFEFF# lab\r\n${variants[0]}#First\r\nfuture-protocol://skip-placeholder\r\nbroken-row\r\n${variants[1]}#Last\n`
    const { load, request } = loader(() => wrap(text))
    const payload = value(await load(sourceUrl, new AbortController().signal))
    expect(request).toHaveBeenCalledOnce()
    expect(payload.proxies.map(({ name }) => name)).toEqual(['First', 'Last'])
    expect(payload.groups).toEqual([])
    expect(payload.skippedCount).toBe(2)
    expect(JSON.stringify(payload)).not.toMatch(/skip-placeholder|broken-row|providerUrls/)
  })

  it('rejects an unsafe provider in wrapped YAML instead of importing its direct nodes', async () => {
    const text = `proxies: [{name: Would be imported, type: ss, server: node.example.test, port: 443, cipher: aes-128-gcm, password: fictional}]
proxy-providers:
  safe: {type: http, url: https://providers.example.net/fixture}
  denied: {type: http, url: https://providers.example.net/other, header: {Authorization: private-fixture}}
`
    const { load, request } = loader(() => encode(text))
    expect(await load(sourceUrl, new AbortController().signal)).toEqual({
      ok: false, error: safeError('SUBSCRIPTION_PROVIDER', 'subscription', '', false),
    })
    expect(request).toHaveBeenCalledOnce()
  })

  it.each([
    { protocol: 'Hysteria2', link: variants[0], repeated: 'synthetic:pass' },
    { protocol: 'VLESS', link: variants[3], repeated: fakeUuid.toUpperCase() },
    {
      protocol: 'Hysteria2 with adjacent percent', link: variants[0].replace('synthetic%3Apass', 'ab%3Asynthetic-only'),
      repeated: 'ab:synthetic-only', copy: '%ab%3asynthetic-only%f',
    },
    { protocol: 'VLESS with adjacent percent', link: variants[3], repeated: fakeUuid, copy: `%DE%30${fakeUuid.slice(3)}%f` },
  ])('preserves a bound snapshot when a $protocol label copies its credential', async ({ link, repeated, copy = repeated }) => {
    const origin = { ...source(1), url: sourceUrl }
    const original = node(2, origin, 'Stable fixture')
    const binding = { id: id(3), port: 24001, label: '', nodeId: original.id }
    const initial = { ...createInitialAppState(), sources: [origin], nodes: [original], portBindings: [binding] }
    const { repository, reopen, files } = await memoryRepository(initial)
    const body = encode(`${variants[1]}#Would%20be%20new\n${link}#${encodeURIComponent(`Before ${copy} after`)}`)
    const { load } = loader(() => body)
    const parsed = value(await load(sourceUrl, new AbortController().signal))
    expect(parsed.proxies.map(({ name }) => name)).toEqual(['Would be new'])
    expect(parsed.skippedCount).toBe(1)
    const catalog = new CatalogService(repository, load)
    const result = value(await catalog.updateSubscriptions({ id: origin.id, expectedRevision: 0 }))
    expect(result.results).toEqual([{ id: origin.id, ok: false, error: safeError('SUBSCRIPTION_PARTIAL', 'subscription', '', false) }])
    expect(result.state).toMatchObject({
      revision: 0,
      nodes: [{ id: original.id, name: original.name, sourceStatus: 'present' }],
      portBindings: [{ nodeId: original.id, draftTarget: { nodeName: original.name } }],
    })
    const response = JSON.stringify(result)
    expect(response.includes(repeated) || response.includes(copy)).toBe(false)
    expect(await reopen().read()).toEqual(initial)
    expect(files.writeAtomic).toHaveBeenCalledTimes(1)
  })

  it('keeps all four imported shapes usable in the isolated fixed-port compiler', async () => {
    const links = variants.map((uri, i) => `${uri}${i < 2 ? '&headerType=none' : ''}#Fixture-${i}`)
    const { repository } = await memoryRepository()
    const catalog = new CatalogService(repository, loader(() => encode(links.join('\n'))).load)
    const imported = value(await catalog.saveSubscription({ subscriptionName: 'Fixture', url: sourceUrl, expectedRevision: 0 }))
    expect(imported.nodes.map(node => node.materializationStatus)).toEqual(['supported', 'supported', 'supported', 'supported'])
    const saved = await repository.read()
    const portBindings = saved.nodes.map((node, i) => ({ id: id(10 + i), label: '', nodeId: node.id, port: 24001 + i }))
    const compiled = compileStandalone({ ...saved, portBindings })
    if (!compiled.ok) throw new Error(compiled.issue)
    const config: unknown = JSON.parse(compiled.plan.config)
    const selected = saved.nodes.map(node => `am_node_${node.id}`)
    expect(compiled.plan.ports).toEqual([24001, 24002, 24003, 24004])
    expect(config).toMatchObject({
      rules: ['MATCH,REJECT'],
      listeners: selected.map((proxy, i) => ({ port: 24001 + i, listen: '127.0.0.1', proxy })),
      proxies: [
        { name: selected[0], type: 'hysteria2', fingerprint: fakePin, 'skip-cert-verify': false },
        { name: selected[1], type: 'hysteria2', port: 8443, ports: '10000-10005', fingerprint: fakePin },
        { name: selected[2], type: 'vless', network: 'ws', tls: true, 'ws-opts': { path: '/a?x=%2F', headers: { Host: 'front.example.test' } } },
        { name: selected[3], type: 'vless', network: 'tcp', flow: 'xtls-rprx-vision', 'reality-opts': { 'public-key': fakeKey, 'short-id': '00ab' } },
      ],
    })
    expect(compiled.plan.config).not.toMatch(/headerType|headertype|quicSecurity|quicsecurity|fixtureLabel/)
  })

  it.each([
    { location: 'direct', type: 'trojan', invalidPorts: undefined },
    { location: 'remote provider', type: 'trojan', invalidPorts: undefined },
    { location: 'direct', type: 'hysteria2', invalidPorts: '443,8443-65536' },
    { location: 'remote provider', type: 'hysteria2', invalidPorts: '443,8445-8443' },
  ])('rejects malformed $type in $location YAML without replacing a bound plan', async ({ location, type, invalidPorts }) => {
    const origin = { ...source(1), url: sourceUrl, skippedCount: 2, usage: { download: 12, total: 50 } }
    const endpoint = { name: 'Bound fixture', type, server: 'bound.example.test', port: 443 }
    const original = { ...node(2, origin, endpoint.name), rawMapping: {
      ...endpoint, password: 'synthetic-only', ...(invalidPorts === undefined ? {} : { ports: '443,8443-8445' }),
    } }
    const binding = { id: id(3), port: 24001, label: '', nodeId: original.id }
    const initial = { ...createInitialAppState(), sources: [origin], nodes: [original], portBindings: [binding] }
    const { repository, reopen, files } = await memoryRepository(initial)
    const originalPlan = compileStandalone(initial)
    expect(originalPlan.ok).toBe(true)

    const yaml = (row: Record<string, unknown>) => `proxies:
  - ${JSON.stringify(row)}
  - {name: Healthy peer, type: socks5, server: peer.example.test, port: 1080}
  - {name: Future, type: future-protocol}
`
    let body = yaml(invalidPorts === undefined ? endpoint : { ...original.rawMapping, ports: invalidPorts })
    const root = 'proxy-providers: {remote: {type: http, url: https://providers.example.net/nodes}}'
    const { load, request } = loader(path => location === 'remote provider' && path !== '/nodes' ? root : body)
    const catalog = new CatalogService(repository, load)
    const result = value(await catalog.updateSubscriptions({ id: origin.id, expectedRevision: 0 }))
    const stored = await reopen().read()
    const storedPlan = compileStandalone(stored)
    expect({ results: result.results, planIssue: storedPlan.ok ? null : storedPlan.issue }).toEqual({
      results: [{ id: origin.id, ok: false, error: safeError('SUBSCRIPTION_PARTIAL', 'subscription', '', false) }],
      planIssue: null,
    })
    expect(stored).toEqual(initial)
    expect(storedPlan).toEqual(originalPlan)
    expect(files.writeAtomic).toHaveBeenCalledTimes(1)

    body = yaml(original.rawMapping)
    const recovered = value(await catalog.updateSubscriptions({ id: origin.id, expectedRevision: 0 }))
    expect(recovered.results).toEqual([{ id: origin.id, ok: true, error: null }])
    expect(recovered.state.revision).toBe(1)
    expect(recovered.state.nodes.map(({ name, materializationStatus }) => [name, materializationStatus])).toEqual([
      [original.name, 'supported'], ['Healthy peer', 'supported'], ['Future', 'unsupported'],
    ])
    expect(recovered.state.sources[0]).not.toHaveProperty('skippedCount')
    expect(recovered.state.sources[0]).not.toHaveProperty('usage')
    expect(recovered.state.sources[0].lastReadAt).not.toBe(origin.lastReadAt)
    const afterRetry = await reopen().read()
    expect(afterRetry.nodes[0]).toEqual(original)
    expect(afterRetry.portBindings).toEqual([binding])
    expect(compileStandalone(afterRetry)).toEqual(originalPlan)
    expect(files.writeAtomic).toHaveBeenCalledTimes(2)
    expect(request.mock.calls.map(([options]) => options.path)).toEqual(location === 'direct'
      ? ['/fixture', '/fixture'] : ['/fixture', '/nodes', '/fixture', '/nodes'])
  })

  it('queues source reads, commits unaffected sources, and retains and recovers a bound identity on partial failure', async () => {
    const paths = Array.from({ length: 5 }, (_, i) => `/batch/${i}?key=fixture-${i}`)
    const sources = paths.map((path, i) => ({ ...source(i + 1), url: new URL(path, sourceUrl).href }))
    const original = node(10, sources[0], 'Bound fixture')
    const binding = { id: id(11), port: 24001, label: '', nodeId: original.id }
    const initial = { ...createInitialAppState(), sources, nodes: [original], portBindings: [binding] }
    const { repository, reopen, files } = await memoryRepository(initial)
    const retry = encode(`${variants[0]}#Bound%20fixture`)
    const bodies = [
      encode(`${variants[0]}#Never%20persist\nss://synthetic-bad@bad.example.test:443#unknown`),
      'proxies: [{name: YAML peer, type: ss, server: peer.example.test, port: 443, cipher: aes-128-gcm, password: fictional}]\n' +
        'proxy-groups: [{name: Fixed, type: select, proxies: [YAML peer]}]',
      encode(`${variants[1]}#Hopping`),
      encode(`${variants[2]}#Ambiguous\n${variants[3]}#Ambiguous`),
      encode(`${variants[3]}#Reality`),
    ]
    const held = new Map<string, () => void>()
    const { load, request } = loader((path) => bodies[paths.indexOf(path)], (path, send) => held.set(path, send))
    const catalog = new CatalogService(repository, load)
    const updating = catalog.updateSubscriptions({ expectedRevision: 0 })
    await vi.waitFor(() => expect([...held.keys()]).toEqual(paths.slice(0, 4)), { interval: 1 })
    expect(await repository.read()).toEqual(initial)
    held.get(paths[0])?.()
    await vi.waitFor(() => expect([...held.keys()]).toEqual(paths), { interval: 1 })
    expect(files.writeAtomic).toHaveBeenCalledTimes(1)
    for (const path of paths.slice(1).reverse()) held.get(path)?.()

    const result = value(await updating)
    const partial = safeError('SUBSCRIPTION_PARTIAL', 'subscription', '', false)
    expect(result.results).toEqual(sources.map(({ id }, index) => ({ id, ok: index !== 0, error: index === 0 ? partial : null })))
    expect(result.state.revision).toBe(1)
    expect(JSON.stringify(result)).not.toMatch(/Never persist|synthetic-bad|subscriptions\.example\.net|fixture-[0-9]|synthetic-pass|rawMapping/)
    expect(files.writeAtomic).toHaveBeenCalledTimes(2)
    expect(request).toHaveBeenCalledTimes(5)
    const saved = await reopen().read()
    expect(saved.sources[0]).toEqual(sources[0])
    expect(saved.sources[1].groups).toEqual([{ name: 'Fixed', type: 'select', proxies: ['YAML peer'] }])
    expect(saved.nodes.map(({ name, sourceStatus }) => [name, sourceStatus])).toEqual([
      ['Bound fixture', 'present'], ['YAML peer', 'present'], ['Hopping', 'present'], ['Ambiguous', 'ambiguous'], ['Reality', 'present'],
    ])
    expect(saved.nodes[0]).toEqual(original)
    expect(saved.nodes[3].rawMapping).toEqual({})
    expect(saved.portBindings).toEqual([binding])

    const recovered = value(await new CatalogService(repository, loader(() => retry).load)
      .updateSubscriptions({ id: sources[0].id, expectedRevision: 1 }))
    expect(recovered.results).toEqual([{ id: sources[0].id, ok: true, error: null }])
    expect(recovered.state.revision).toBe(2)
    const afterRetry = await reopen().read()
    expect(afterRetry.nodes[0]).toMatchObject({ id: original.id, rawMapping: { type: 'hysteria2' } })
    expect(afterRetry.portBindings).toEqual([binding])
    expect(files.writeAtomic).toHaveBeenCalledTimes(3)
  })
})
