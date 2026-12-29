import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { nodeIdentity } from '../../../src/main/catalog/identity.js'
import { compileStandalone, createNodeIssue, createNodeSupport } from '../../../src/main/standalone/compiler.js'
import { createFixedChains } from '../../../src/main/standalone/fixed-chain.js'
import { firstHysteriaPort } from '../../../src/main/standalone/hysteria-ports.js'
import { parseShareLink } from '../../../src/main/subscriptions/share-link.js'
import type { AppState, NodeRecord, SourceRecord } from '../../../src/shared/state.js'

type Mapping = Record<string, unknown>
const notFixed = { ok: false, issue: 'notFixed' }
const invalid = { ok: false, issue: 'invalid' }
const inlineKey = 'A'.repeat(43) + '='

function id(kind: number, index: number) { return `0000000${kind}-0000-4000-8000-${String(index).padStart(12, '0')}` }
function source(index: number, groups: Mapping[] = []): SourceRecord {
  return { id: id(1, index), subscriptionName: `Synthetic ${index}`, url: `https://source-${index}.example.invalid/sub`, lastReadAt: '2026-01-01T00:00:00.000Z', groups }
}
function node(source: SourceRecord, name: string, extra: Mapping = {}, nodeId = nodeIdentity(source.id, name)): NodeRecord {
  return { id: nodeId, sourceId: source.id, name, sourceStatus: 'present',
    rawMapping: { name, type: 'socks5', server: 'proxy.example.invalid', port: 1080, password: 'synthetic-only', ...extra } }
}
function group(name: string, member: string): Mapping { return { name, type: 'select', proxies: [member] } }
function fixture() {
  const sources = [source(1, [group('Gateway', 'Nested'), group('Nested', 'Hop')]), source(2), source(3)]
  const entry = node(sources[0], 'Entry', { server: 'entry.example.invalid', 'dialer-proxy': 'Gateway' })
  const hop = node(sources[0], 'Hop', { type: 'http', server: 'hop.example.invalid', tls: true, username: 'synthetic-user' })
  const sibling = node(sources[1], 'Entry', { type: 'vless', server: 'ws.example.invalid', uuid: id(4, 0), tls: true,
    network: 'ws', 'ws-opts': { path: '/synthetic', headers: { Host: 'ws.example.invalid', Authorization: 'synthetic-header' } } })
  delete sibling.rawMapping.password
  const another = node(sources[2], 'Another', { type: 'trojan', server: 'tls.example.invalid' })
  const state: AppState = {
    schemaVersion: 2, revision: 0, sources, nodes: [entry, hop, sibling, another],
    portBindings: [entry, sibling, another, entry].map((target, index) => ({ id: id(3, index), nodeId: target.id, port: 21000 + index, label: `label ${index}` })),
  }
  return { state, entry, hop, sibling, another, groups: sources[0].groups }
}
function plan(state: AppState) {
  const result = compileStandalone(state)
  if (!result.ok) throw new Error(result.issue)
  return result.plan
}
type Outbound = Mapping & { name: string; server: string; type: string; 'dialer-proxy'?: string }
type Listener = { name: string; type: string; listen: string; port: number; proxy: string; udp: boolean }
function configOf(state: AppState) {
  // Parse as YAML, as the core does; inspect the concrete listener and outbound references.
  return parse(plan(state).config) as { proxies: Outbound[]; listeners: Listener[]; rules: string[] }
}
function expectBlocked(state: AppState, target: NodeRecord, expected = notFixed) {
  expect(createNodeSupport(state)(target.id)).toBe(false)
  expect(compileStandalone(state)).toEqual(expected)
}

describe('standalone fixed egress from a v2 subscription snapshot (synthetic only)', () => {
  it('deduplicates selected nodes, resolves exact per-source chains and emits only guarded listeners', () => {
    const { state, entry, hop, sibling, another } = fixture()
    const before = structuredClone(state)
    const config = configOf(state)
    expect(plan(state).ports).toEqual([21000, 21001, 21002, 21003])
    const [exit, via, ws, tls] = [entry, hop, sibling, another].map(node => {
      const outbound = config.proxies.find(proxy => proxy.server === node.rawMapping.server)
      if (!outbound) throw new Error('missing outbound')
      return outbound
    })
    expect(config.proxies).toHaveLength(4)
    expect(new Set(config.proxies.map(proxy => proxy.name)).size).toBe(4)
    expect(exit).toEqual({ ...entry.rawMapping, name: exit.name, 'dialer-proxy': via.name })
    expect(via).toEqual({ ...hop.rawMapping, name: via.name })
    expect(ws).toEqual({ ...sibling.rawMapping, name: ws.name })
    expect(tls).toEqual({ ...another.rawMapping, name: tls.name })
    expect(config).toEqual({
      mode: 'rule', 'log-level': 'silent', 'allow-lan': false, 'geo-auto-update': false, 'find-process-mode': 'off',
      profile: { 'store-selected': false, 'store-fake-ip': false },
      dns: { enable: false }, sniffer: { enable: false }, tun: { enable: false }, rules: ['MATCH,REJECT'],
      proxies: config.proxies,
      listeners: [exit, ws, tls, exit].map((target, index) => ({
        name: `am_port_${state.portBindings[index].id}`, port: 21000 + index,
        type: 'mixed', listen: '127.0.0.1', udp: false, proxy: target.name,
      })),
    })
    expect(new Set(config.listeners.map(listener => listener.name)).size).toBe(4)
    expect(state).toEqual(before)
  })

  it('uses the same check for the catalog, a new binding or temporary measurement, and the full plan', () => {
    const { state, entry, hop, sibling } = fixture()
    hop.rawMapping.type = 'direct'
    const measureOnly = node(state.sources[0], 'Measure only')
    state.nodes.push(measureOnly)
    const supported = createNodeSupport(state)
    expect(state.nodes.map(({ id }) => supported(id))).toEqual([false, false, true, true, true])
    expect(supported(id(2, 99))).toBe(false)
    for (const target of state.nodes) {
      expect(compileStandalone({ ...state, portBindings: [{ id: id(3, 99), port: 23000, label: '', nodeId: target.id }] }).ok)
        .toBe(supported(target.id))
    }
    expectBlocked(state, entry)
    expect(plan({ ...state, portBindings: [state.portBindings[1]] }).ports).toEqual([21001])
    expect(supported(sibling.id)).toBe(true)
  })

  it('compares the active plan with fresh drafts; only selected dependency, target or port edits change it', () => {
    const { state, entry, hop, sibling } = fixture()
    const active = plan(state)
    state.portBindings.reverse().forEach(binding => { binding.label = 'changed only label' })
    state.portBindings.push({ id: id(3, 9), port: 21000, label: 'empty', nodeId: null })
    state.sources[0].subscriptionName = 'Renamed source'
    state.sources[0].url = 'https://replacement.example.invalid/sub'
    state.sources[0].lastReadAt = '2026-01-02T00:00:00.000Z'
    state.sources[0].groups.reverse().push({ name: 'Unused', type: 'fallback' })
    state.nodes.reverse().push(node(state.sources[1], 'Unused', { type: 'direct' }))
    entry.rawMapping = Object.fromEntries(Object.entries(entry.rawMapping).reverse())
    state.revision++
    expect(plan(state)).toEqual(active)

    hop.rawMapping.password = 'synthetic-replaced'
    const changedDependency = plan(state)
    expect(changedDependency.fingerprint).not.toBe(active.fingerprint)
    expect(active.config).not.toContain('synthetic-replaced')
    state.portBindings[0].port = 22000
    const changedPort = plan(state)
    expect(changedPort.fingerprint).not.toBe(changedDependency.fingerprint)
    state.portBindings[0].nodeId = sibling.id
    expect(plan(state).fingerprint).not.toBe(changedPort.fingerprint)
  })

  it('fails a stale bound dependency closed, then recovers its exact identity on update', () => {
    const { state, entry, hop, sibling } = fixture()
    const expected = plan(state)
    const refreshed = structuredClone(state)
    const index = refreshed.nodes.findIndex(({ id }) => id === hop.id)
    for (const sourceStatus of ['missing', 'ambiguous'] as const) {
      refreshed.nodes[index].sourceStatus = sourceStatus
      expectBlocked(refreshed, entry)
      expect(createNodeSupport(refreshed)(sibling.id)).toBe(true)
    }
    refreshed.nodes[index] = node(refreshed.sources[0], hop.name, hop.rawMapping)
    expect(refreshed.nodes[index].id).toBe(hop.id)
    expect(plan(refreshed)).toEqual(expected)
  })

  it('returns empty without a config and enforces unique bound IDs, ports and a 512-port cap', () => {
    const { state, entry } = fixture()
    const bindings = state.portBindings
    state.portBindings = [{ ...bindings[0], nodeId: null }]
    expect(compileStandalone(state)).toEqual({ ok: false, issue: 'empty' })
    state.portBindings = bindings
    for (const port of [0, 65536, 1.25, 21001, NaN]) {
      bindings[0].port = port
      expect(compileStandalone(state)).toEqual(invalid)
    }
    bindings[0].port = 21000
    bindings[0].id = bindings[1].id
    expect(compileStandalone(state)).toEqual(invalid)
    state.portBindings = Array.from({ length: 512 }, (_, i) => ({ ...bindings[0], nodeId: entry.id, port: 25000 + i, id: id(3, i) }))
    expect(plan(state).ports).toHaveLength(512)
    state.portBindings.push({ ...state.portBindings[0], port: 26000, id: id(3, 512) })
    expect(compileStandalone(state)).toEqual(invalid)
  })

  it.each(['direct', 'reject', 'reject-drop', 'pass', 'dns', 'rematch', 'open', 'compatible', 'unknown', 'SS'])('rejects outbound type %s as either a bound target or a dialer', type => {
    const { state, entry, hop } = fixture()
    const original = entry.rawMapping.type
    entry.rawMapping.type = type
    expectBlocked(state, entry)
    entry.rawMapping.type = original
    hop.rawMapping.type = type
    expectBlocked(state, entry)
  })

  it.each(['DIRECT', 'dIrEcT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE', 'GLOBAL', 'DNS', 'REMATCH', 'OPEN', 'missing'])('rejects unresolved or reserved dialer %s', target => {
    const { state, entry } = fixture()
    entry.rawMapping['dialer-proxy'] = target
    if (target !== 'missing') state.nodes.push(node(state.sources[0], target))
    expectBlocked(state, entry)
  })

  it.each(['fallback', 'url-test', 'load-balance', 'relay', 'smart'])('does not flatten dynamic or unproved strategy %s', type => {
    const { state, entry, groups } = fixture()
    groups[0].type = type
    expectBlocked(state, entry)
  })

  it('rejects group alternatives, fallback, empty membership and extra or aliased keys', () => {
    const { state, entry, groups } = fixture()
    for (const members of [['Hop', 'DIRECT'], [], ['DIRECT'], [false]]) {
      groups[0].proxies = members
      expectBlocked(state, entry)
    }
    groups[0].proxies = ['Hop']
    for (const key of ['include-all', 'Include-All', 'include_all', 'proxies_', 'use', 'disable-udp', 'filter', 'url']) {
      groups[0][key] = true
      expectBlocked(state, entry)
      delete groups[0][key]
    }
    expect(compileStandalone(state).ok).toBe(true)
  })

  it.each(['Dialer-Proxy', 'dialer_proxy', 'dialerProxy', 'DIALER_PROXY', 'Name', 'Type', 'Server', 'proxy', 'detour', 'listeners', 'plugin', 'Plugin_Opts', 'certificate', 'Private_Key', 'ca-file'])('rejects unchecked key %s rather than silently discarding it', key => {
    const { state, entry } = fixture()
    entry.rawMapping[key] = './dummy-secret-resource'
    expectBlocked(state, entry)
    expect(JSON.stringify(compileStandalone(state))).not.toContain('dummy-secret')
  })

  it.each([
    { problem: 'missing cipher', fields: { password: 'synthetic-only' } },
    { problem: 'empty cipher', fields: { cipher: '', password: 'synthetic-only' } },
    { problem: 'blank cipher', fields: { cipher: ' \t', password: 'synthetic-only' } },
    { problem: 'non-string cipher', fields: { cipher: 42, password: 'synthetic-only' } },
    { problem: 'missing password', fields: { cipher: 'aes-128-gcm' } },
  ])('rejects SS with $problem as a bound target or a fixed dialer', ({ fields }) => {
    const { state, entry, hop } = fixture()
    hop.rawMapping = { name: hop.name, type: 'ss', server: 'hop.example.invalid', port: 1080, ...fields }
    const supported = createNodeSupport(state)
    const direct = compileStandalone({ ...state, portBindings: [{ ...state.portBindings[0], nodeId: hop.id }] })
    const chained = compileStandalone(state)
    expect({
      direct: [supported(hop.id), direct.ok ? 'compiled' : direct.issue],
      chained: [supported(entry.id), chained.ok ? 'compiled' : chained.issue],
    }).toEqual({ direct: [false, 'notFixed'], chained: [false, 'notFixed'] })
  })

  it.each([
    { problem: 'missing password', credentials: {} },
    { problem: 'empty password', credentials: { password: '' } },
    { problem: 'blank password', credentials: { password: '  ' } },
    { problem: 'non-string password', credentials: { password: 123 } },
  ])('rejects a Trojan with $problem as a bound target or a fixed dialer', ({ credentials }) => {
    const { state, entry, hop } = fixture()
    hop.rawMapping = { name: hop.name, type: 'trojan', server: 'hop.example.invalid', port: 443, ...credentials }
    expectBlocked({ ...state, portBindings: [{ ...state.portBindings[0], nodeId: hop.id }] }, hop)
    expectBlocked(state, entry)
  })

  it('leaves unrelated incomplete SS out of the selected plan and accepts it after repair', () => {
    const { state, entry } = fixture()
    const broken = node(state.sources[0], 'Unused SS', { type: 'ss' })
    const withBroken = { ...state, nodes: [...state.nodes, broken] }
    const supported = createNodeSupport(withBroken)
    expect([supported(broken.id), supported(entry.id)]).toEqual([false, true])
    expect(plan(withBroken)).toEqual(plan(state))

    const repaired = { ...broken, rawMapping: { ...broken.rawMapping, cipher: 'aes-128-gcm' } }
    const refreshed = { ...withBroken, nodes: [...state.nodes, repaired], portBindings: [{ ...state.portBindings[0], nodeId: broken.id }] }
    expect(createNodeSupport(refreshed)(broken.id)).toBe(true)
    const config = configOf(refreshed)
    expect(config.proxies).toEqual([{ ...repaired.rawMapping, name: config.listeners[0].proxy }])
  })

  it.each([
    { type: 'vless', field: 'encryption', value: 'none', wrongType: true },
    { type: 'vless', field: 'packet-addr', value: false, wrongType: 'false' },
    { type: 'vless', field: 'xudp', value: true, wrongType: 1 },
    { type: 'vless', field: 'name-cert-verify', value: 'tls.example.invalid', wrongType: true },
    { type: 'ss', field: 'client-fingerprint', value: 'chrome', wrongType: false },
  ])('preserves $type field $field only as its declared scalar type', ({ type, field, value, wrongType }) => {
    const { state, entry, sibling } = fixture()
    const target = type === 'vless' ? sibling : entry
    if (type === 'ss') Object.assign(target.rawMapping, { type, cipher: 'chacha20-ietf-poly1305' })
    target.rawMapping[field] = value
    const { listeners, proxies } = configOf(state)
    const selected = listeners[type === 'vless' ? 1 : 0].proxy
    expect(proxies.find(proxy => proxy.name === selected)).toMatchObject({ type, server: target.rawMapping.server, [field]: value })
    for (const invalidValue of [null, [value], { value }, wrongType]) {
      target.rawMapping[field] = invalidValue
      expectBlocked(state, target)
    }
  })

  it('preserves Mihomo VMess packet, certificate name and gRPC options', () => {
    const { state, hop } = fixture()
    hop.rawMapping = { name: hop.name, type: 'vmess', server: 'grpc.example.invalid', port: 443,
      uuid: id(4, 1), cipher: 'auto', alterId: 0, network: 'grpc', tls: true, 'packet-addr': false, xudp: true,
      'name-cert-verify': 'cert.example.invalid', 'grpc-opts': { 'grpc-service-name': 'synthetic.v1',
        'ping-interval': 0, 'max-connections': 4, 'min-streams': 2, 'max-streams': 8 } }

    expect(createNodeSupport(state)(hop.id)).toBe(true)
    expect(configOf(state).proxies[0]).toEqual({ ...hop.rawMapping, name: `am_node_${hop.id}` })
  })

  it('projects legacy VMess WS onto modern options without mutating a bound dialer', () => {
    const { state, entry, hop } = fixture()
    const headers = Object.freeze({ Host: 'ws.example.invalid', 'X-Synthetic': 'wire value' })
    const modern = Object.freeze({ 'max-early-data': 512, headers: { 'X-Synthetic': 'wire value', Host: 'ws.example.invalid' } })
    const base = { name: hop.name, type: 'vmess', server: 'ws.example.invalid', port: 443,
      uuid: id(4, 1), cipher: 'auto', alterId: 0, network: 'ws' }
    hop.rawMapping = Object.freeze({ ...base, 'ws-path': '/tunnel?mode=ws', 'ws-headers': headers, 'ws-opts': modern })
    const before = structuredClone(state)
    const { proxies, listeners } = configOf(state)

    expect(proxies[0]).toEqual({
      ...base, name: `am_node_${hop.id}`, 'ws-opts': { ...modern, path: '/tunnel?mode=ws' },
    })
    expect(proxies.find(proxy => proxy.name === listeners[0].proxy)?.['dialer-proxy']).toBe(proxies[0].name)
    expect(state).toEqual(before)
    const chain = createFixedChains(state)(entry.id)
    expect(typeof chain === 'string' ? chain : chain.proxy.dialer?.node).toBe(hop)

    hop.rawMapping = { ...base, 'ws-opts': { ...modern, path: '/tunnel?mode=ws' } }
    expect(configOf(state).proxies).toEqual(proxies)
  })

  it.each([
    { field: 'packet-addr', value: 'false' }, { field: 'xudp', value: 1 }, { field: 'name-cert-verify', value: true },
  ])('rejects weakly typed VMess $field', ({ field, value }) => {
    const { state, entry } = fixture()
    entry.rawMapping = { name: entry.name, type: 'vmess', server: 'vmess.example.invalid', port: 443,
      uuid: id(4, 1), [field]: value }
    expectBlocked(state, entry)
    expect(createNodeIssue(state)(entry.id)).toEqual({ code: 'invalidField', field })
  })

  it.each(['ping-interval', 'max-connections', 'min-streams', 'max-streams'])(
    'requires a nonnegative safe integer for VMess grpc-opts.%s', field => {
      const { state, entry } = fixture()
      const raw = { name: entry.name, type: 'vmess', server: 'grpc.example.invalid', port: 443,
        uuid: id(4, 1), network: 'grpc' }
      for (const value of [-1, 0.5, '5', false, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        entry.rawMapping = { ...raw, 'grpc-opts': { [field]: value } }
        expectBlocked(state, entry)
        expect(createNodeIssue(state)(entry.id)).toEqual({ code: 'invalidField', field: `grpc-opts.${field}` })
      }
      entry.rawMapping = { ...raw, 'grpc-opts': { [field]: Number.MAX_SAFE_INTEGER } }
      expect(createNodeIssue(state)(entry.id)).toBeUndefined()
      expect(configOf(state).proxies[0]['grpc-opts']).toEqual({ [field]: Number.MAX_SAFE_INTEGER })
    },
  )

  it('accepts legacy-only VMess WS and rejects malformed, conflicting or inactive aliases', () => {
    const { state, entry, sibling } = fixture()
    const base = { name: entry.name, type: 'vmess', server: 'ws.example.invalid', port: 443,
      uuid: id(4, 1), network: 'ws' }
    const headers = { Host: 'ws.example.invalid' }
    const valid = { ...base, 'ws-path': '/edge', 'ws-headers': headers }
    entry.rawMapping = valid
    expect(configOf(state).proxies[0]).toEqual({
      ...base, name: `am_node_${entry.id}`, 'ws-opts': { path: '/edge', headers },
    })
    for (const { extra, code, field } of [
      { extra: { network: 'tcp' }, code: 'unsupportedField', field: 'ws-path' },
      { extra: { 'ws-path': true }, code: 'invalidField', field: 'ws-path' },
      { extra: { 'ws-path': '//synthetic.invalid' }, code: 'invalidField', field: 'ws-path' },
      { extra: { 'ws-path': '/bad%xx' }, code: 'invalidField', field: 'ws-path' },
      { extra: { 'ws-headers': { Host: ['synthetic.invalid'] } }, code: 'invalidField', field: 'ws-headers' },
      { extra: { 'ws-headers': { 'X-Synthetic Header': 'dummy' } }, code: 'invalidField', field: 'ws-headers' },
      { extra: { 'ws-headers': { 'X-Synthetic': 'dummy\r\nHost: elsewhere.invalid' } }, code: 'invalidField', field: 'ws-headers' },
      { extra: { 'ws-headers': JSON.parse('{"__proto__":"dummy"}') }, code: 'invalidField', field: 'ws-headers' },
      { extra: { 'ws-opts': false }, code: 'invalidField', field: 'ws-opts' },
      { extra: { 'ws-opts': { path: '/different' } }, code: 'conflict', field: 'ws-opts.path' },
      { extra: { 'ws-opts': { headers: { Host: 'different.example.invalid' } } }, code: 'conflict', field: 'ws-opts.headers' },
    ]) {
      entry.rawMapping = { ...valid, ...extra }
      expectBlocked(state, entry)
      expect(createNodeIssue(state)(entry.id)).toEqual({ code, field })
    }
    entry.rawMapping = valid
    sibling.rawMapping['ws-path'] = '/legacy'
    expectBlocked(state, sibling)
    expect(createNodeIssue(state)(sibling.id)).toEqual({ code: 'unsupportedField', field: 'ws-path' })
    delete sibling.rawMapping['ws-path']
    expect(compileStandalone(state).ok).toBe(true)
  })

  it('reports safe issue paths and keeps dependency failures local to the chain', () => {
    const { state, entry, hop, sibling } = fixture()
    const original = hop.rawMapping
    for (const { fields, issue } of [
      { fields: { type: 'dummy-protocol' }, issue: { code: 'unsupportedProtocol' } },
      { fields: { port: '443' }, issue: { code: 'invalidEndpoint', field: 'port' } },
      { fields: { server: 'C:/synthetic/path' }, issue: { code: 'invalidEndpoint', field: 'server' } },
      { fields: { certificate: './dummy.pem' }, issue: { code: 'unsupportedField', field: 'certificate' } },
      { fields: { 'C:/synthetic/path': 'dummy' }, issue: { code: 'unsupportedField' } },
      { fields: { 'ws-opts.path': 'dummy' }, issue: { code: 'unsupportedField' } },
    ]) {
      hop.rawMapping = { ...original, ...fields }
      const reason = createNodeIssue(state)
      expect(reason(entry.id)).toEqual({ code: 'dependency' })
      expect(reason(hop.id)).toEqual(issue)
      expect(reason(sibling.id)).toBeUndefined()
      expectBlocked(state, entry)
    }

    hop.rawMapping = { ...original, name: 'Wrong raw name' }
    expectBlocked(state, entry, invalid)
    const invalidReason = createNodeIssue(state)
    expect(invalidReason(hop.id)).toEqual({ code: 'invalidField' })
    expect(invalidReason(entry.id)).toEqual({ code: 'dependency' })

    hop.rawMapping = { ...original, 'dialer-proxy': 'Entry' }
    expect(createNodeIssue(state)(entry.id)).toEqual({ code: 'dependency' })
    expectBlocked(state, entry)
    hop.rawMapping = original

    const ws = sibling.rawMapping['ws-opts'] as Mapping
    ws['certificate'] = './dummy.pem'
    expect(createNodeIssue(state)(sibling.id)).toEqual({ code: 'unsupportedField', field: 'ws-opts' })
    delete ws['certificate']
    ws.headers = { 'X-Synthetic-Secret': { secret: './dummy.pem' } }
    expect(createNodeIssue(state)(sibling.id)).toEqual({ code: 'invalidField', field: 'ws-opts.headers' })
    ws.headers = { Host: 'ws.example.invalid' }
    expect(createNodeIssue(state)(entry.id)).toBeUndefined()
    expect(compileStandalone(state).ok).toBe(true)
  })

  it('materializes a mixed set of share URI outbounds with exact listeners and no extra policy', () => {
    const s = source(1)
    const uuid = id(4, 1)
    const vmess = Buffer.from(JSON.stringify({ v: '2', ps: 'Legacy VMess', add: 'edge.example.test', port: '8443', id: uuid, net: 'ws', path: '/edge', tls: 'tls' })).toString('base64')
    const links = [
      `ss://aes-128-gcm:synthetic-auth@edge.example.test:8388/?plugin=${encodeURIComponent('v2ray-plugin;tls;host=front.example.test;path=/plugin')}#SS`,
      `vmess://${vmess}`,
      `vless://${uuid}@edge.example.test:8443?type=grpc&security=tls&sni=front.example.test&serviceName=edge.v1#VLESS`,
      'trojan://synthetic-auth@edge.example.test?type=ws&path=%2Fedge#Trojan',
      `tuic://${uuid}:synthetic-auth@edge.example.test?alpn=h3&congestion_control=bbr#TUIC`,
      'anytls://synthetic-auth@edge.example.test?min_idle_session=1#AnyTLS',
      'hysteria://edge.example.test?auth=synthetic-auth&upmbps=20&downmbps=50#Hysteria',
      'http-proxy://edge.example.test:3128#HTTP',
      'socks5://edge.example.test#SOCKS',
    ]
    const nodes = links.map(link => {
      const rawMapping = parseShareLink(link)
      return { ...node(s, String(rawMapping.name)), rawMapping }
    })
    const portBindings = nodes.map((target, index) => ({ id: id(3, index), nodeId: target.id, port: 21000 + index, label: '' }))
    const state: AppState = { schemaVersion: 2, revision: 0, sources: [s], nodes, portBindings }
    const supported = createNodeSupport(state)
    expect(nodes.every(target => supported(target.id))).toBe(true)
    const { listeners, proxies, rules } = configOf(state)
    expect(rules).toEqual(['MATCH,REJECT'])
    expect(proxies).toEqual(nodes.map(target => ({ ...target.rawMapping, name: `am_node_${target.id}` })))
    expect(listeners).toEqual(portBindings.map(binding => ({ name: `am_port_${binding.id}`, type: 'mixed',
      listen: '127.0.0.1', port: binding.port, proxy: `am_node_${binding.nodeId}`, udp: false })))

    const plugin = nodes[0]
    const raw = plugin.rawMapping
    for (const fields of [
      { plugin: './synthetic.exe' }, { 'plugin-opts': { mode: 'websocket', cert: './synthetic.pem' } },
      { 'plugin-opts': { mode: 'quic' } }, { 'plugin-opts': { mode: 'websocket', tls: 'true' } },
      { 'plugin-opts': { mode: 'websocket', path: '//alternative.example.invalid/path' } },
      { 'dialer-proxy': 'Trojan' },
    ]) {
      plugin.rawMapping = { ...raw, ...fields }
      expectBlocked(state, plugin)
    }
    plugin.rawMapping = raw
    expect(configOf(state).proxies).toEqual(proxies)
  })

  it('compiles a Hysteria2 share URI with disjoint hopping ports and a certificate pin', () => {
    const s = source(1)
    const fingerprint = 'ab'.repeat(32)
    const raw = parseShareLink(`hy2://synthetic-only@hop.example.invalid:8443?mport=443,30000-30004,45000-45010&pinSHA256=${fingerprint}#Hop`)
    const hop = node(s, 'Hop')
    hop.rawMapping = raw
    const binding = { id: id(3, 0), nodeId: hop.id, port: 21000, label: '' }
    const state: AppState = { schemaVersion: 2, revision: 0, sources: [s], nodes: [hop], portBindings: [binding] }
    expect(createNodeSupport(state)(hop.id)).toBe(true)
    const { listeners, proxies, rules } = configOf(state)
    expect(rules).toEqual(['MATCH,REJECT'])
    expect(listeners).toEqual([{ name: `am_port_${binding.id}`, type: 'mixed', listen: '127.0.0.1', port: 21000, proxy: `am_node_${hop.id}`, udp: false }])
    expect(proxies).toEqual([{
      name: listeners[0].proxy, type: 'hysteria2', server: 'hop.example.invalid', port: 8443, password: 'synthetic-only',
      ports: '443,30000-30004,45000-45010', 'skip-cert-verify': false, fingerprint,
    }])
  })

  it('preserves Hysteria2 ports and pin in a fixed chain and a temporary measurement plan', () => {
    const { state, entry, hop } = fixture()
    hop.rawMapping = { name: hop.name, type: 'hysteria2', server: 'hop.example.invalid', port: 443, ports: '30000-30004',
      password: 'synthetic-only', sni: 'hop.example.invalid', fingerprint: 'ab'.repeat(32) }
    const name = `am_node_${hop.id}`
    const fixed = configOf(state)
    expect(fixed.proxies.find(proxy => proxy.name === name)).toEqual({ ...hop.rawMapping, name })
    expect(fixed.proxies.find(proxy => proxy.name === fixed.listeners[0].proxy)?.['dialer-proxy']).toBe(name)

    const binding = { id: id(3, 99), nodeId: hop.id, port: 23000, label: '' }
    const measurement = configOf({ ...state, portBindings: [binding] })
    expect(measurement.proxies).toEqual([{ ...hop.rawMapping, name }])
    expect(measurement.listeners).toEqual([{
      name: `am_port_${binding.id}`, type: 'mixed', listen: '127.0.0.1', port: binding.port, proxy: name, udp: false,
    }])
    const supported = createNodeSupport(state)
    expect([supported(entry.id), supported(hop.id)]).toEqual([true, true])
  })

  it.each([['1-1', 1], ['1-65535', 1], ['65535-65535', 65535], ['443', 443], ['65535,1-2,3-4', 65535]])('accepts a canonical Hysteria2 port list %s', (ports, first) => {
    expect(firstHysteriaPort(ports)).toBe(first)
  })

  it.each([
    { kind: 'undefined', ports: undefined },
    { kind: 'null', ports: null },
    { kind: 'number', ports: 443 },
    { kind: 'boolean', ports: true },
    { kind: 'array', ports: ['1-2'] },
    { kind: 'object', ports: { start: 1, end: 2 } },
    { kind: 'empty string', ports: '' },
    { kind: 'empty segment', ports: '1-2,,3-4' },
    { kind: 'bad second range', ports: '1-2,3-65536' },
    { kind: 'zero endpoint', ports: '0-2' },
    { kind: 'high endpoint', ports: '65535-65536' },
    { kind: 'reversed endpoints', ports: '20-10' },
    { kind: 'padded start', ports: '01-2' },
    { kind: 'padded end', ports: '1-02' },
    { kind: 'signed endpoint', ports: '+1-2' },
    { kind: 'fractional endpoint', ports: '1-2.5' },
    { kind: 'non-ASCII digits', ports: '１-２' },
    { kind: 'leading whitespace', ports: ' 1-2' },
    { kind: 'embedded whitespace', ports: '1 -2' },
    { kind: 'trailing newline', ports: '1-2\n' },
  ])('rejects $kind Hysteria2 ports', ({ ports }) => {
    expect(firstHysteriaPort(ports)).toBeUndefined()
    const { state, entry } = fixture()
    delete entry.rawMapping['dialer-proxy']
    Object.assign(entry.rawMapping, { type: 'hysteria2', ports })
    expectBlocked(state, entry)
  })

  it('still requires a base port and rejects unsupported Hysteria2 fields or dialers with valid ports', () => {
    const { state, entry } = fixture()
    delete entry.rawMapping['dialer-proxy']
    const valid = { ...entry.rawMapping, type: 'hysteria2', ports: '1000-1002' }
    entry.rawMapping = valid
    const expected = plan(state)
    entry.rawMapping = { ...valid }
    delete entry.rawMapping.port
    expectBlocked(state, entry)
    for (const fields of [
      { port: 65536 }, { port: '1080' }, { Ports: '1000-1002' }, { 'hop-interval': 10 },
      { fingerprint: ['synthetic'] }, { 'dialer-proxy': 'Hop' },
    ]) {
      entry.rawMapping = { ...valid, ...fields }
      expectBlocked(state, entry)
    }
    entry.rawMapping = valid
    expect(plan(state)).toEqual(expected)
  })

  it('preserves VLESS TCP Reality options without rewriting the short ID', () => {
    const { state, sibling } = fixture()
    sibling.rawMapping = { name: sibling.name, type: 'vless', server: 'reality.example.invalid', port: 443,
      uuid: id(4, 0), encryption: 'none', network: 'tcp', tls: true, servername: 'reality.example.invalid',
      flow: 'xtls-rprx-vision', 'client-fingerprint': 'chrome', 'skip-cert-verify': false,
      'reality-opts': { 'public-key': Buffer.alloc(32, 90).toString('base64url'), 'short-id': '00ab' } }
    const { proxies, listeners } = configOf(state)
    const name = listeners[1].proxy
    expect(proxies.find(proxy => proxy.name === name)).toEqual({ ...sibling.rawMapping, name })
  })

  const protocols: [string, Mapping][] = [
    ['socks5', { username: 'synthetic' }], ['http', { headers: { Host: 'peer.example.invalid' } }],
    ['ss', { cipher: 'aes-128-gcm', password: '  synthetic-only  ' }], ['ssr', { cipher: 'aes-128-cfb', protocol: 'origin', obfs: 'plain', password: 'synthetic' }],
    ['vmess', { uuid: id(4, 1), alterId: 0, cipher: 'auto' }], ['vless', { uuid: id(4, 1) }], ['trojan', { password: 'synthetic' }],
    ['snell', { psk: 'synthetic', version: 3 }], ['ssh', { username: 'synthetic', password: 'synthetic' }], ['anytls', { password: 'synthetic' }],
    ['hysteria', { auth: 'synthetic', up: '10 Mbps' }], ['hysteria2', { password: 'synthetic', up: '10 Mbps' }],
    ['tuic', { uuid: id(4, 1), password: 'synthetic' }],
    ['wireguard', { ip: '192.0.2.1', 'private-key': inlineKey, 'public-key': inlineKey, reserved: [0, 1, 255] }],
    ['mieru', { username: 'synthetic', password: 'synthetic', transport: 'TCP' }],
  ]
  it.each(protocols)('retains literal fields for whitelisted protocol %s', (type, fields) => {
    const { state, entry } = fixture()
    entry.rawMapping = { name: entry.name, type, server: 'proxy.example.invalid', port: 443, ...fields }
    const target = configOf(state).proxies.find(proxy => proxy.type === type && proxy.server === 'proxy.example.invalid')
    expect(target).toEqual({ ...entry.rawMapping, name: target?.name })
    expect(createNodeSupport(state)(entry.id)).toBe(true)
  })

  it.each(protocols.filter(([type]) => type !== 'hysteria2'))('rejects Hysteria2 ports on otherwise supported %s', (type, fields) => {
    const { state, entry } = fixture()
    entry.rawMapping = { name: entry.name, type, server: 'proxy.example.invalid', port: 443, ...fields, ports: '30000-30004' }
    expectBlocked(state, entry)
  })

  it.each(protocols.filter(([type]) => ['hysteria', 'hysteria2', 'tuic', 'wireguard', 'mieru'].includes(type)))('rejects an unproved custom dialer on %s', (type, fields) => {
    const { state, entry } = fixture()
    entry.rawMapping = { name: entry.name, type, server: 'proxy.example.invalid', port: 443, ...fields, 'dialer-proxy': 'Hop' }
    expectBlocked(state, entry)
  })

  it('blocks filesystem-like keys and nested resources while keeping literal transport paths and headers', () => {
    const { state, entry, sibling } = fixture()
    const ws = sibling.rawMapping['ws-opts'] as Mapping
    ws.CA_File = 'C:/dummy/key.pem'
    expectBlocked(state, sibling)
    delete ws.CA_File
    ws.headers = JSON.parse('{"__proto__":"dummy"}')
    expectBlocked(state, sibling)
    ws.headers = { Host: 'ws.example.invalid' }
    entry.rawMapping = { name: entry.name, type: 'wireguard', server: 'proxy.example.invalid', port: 443, 'public-key': inlineKey }
    for (const value of ['./dummy.key', 'C:\\dummy\\key', '-----BEGIN DUMMY-----', 'wrong-length', 42]) {
      entry.rawMapping['private-key'] = value
      expectBlocked(state, entry)
    }
    entry.rawMapping['private-key'] = inlineKey
    expect(compileStandalone(state).ok).toBe(true)
  })

  it('rejects cycles on the node and selector paths without poisoning another source', () => {
    const { state, entry, hop, sibling, groups } = fixture()
    hop.rawMapping['dialer-proxy'] = 'Entry'
    expectBlocked(state, entry)
    delete hop.rawMapping['dialer-proxy']
    groups[1].proxies = ['Gateway']
    expectBlocked(state, entry)
    expect(createNodeSupport(state)(sibling.id)).toBe(true)
  })

  it('never guesses case, whitespace, cross-source matches or reserved roots', () => {
    const { state, entry, hop } = fixture()
    for (const reference of ['hop', 'Hop ', 'Another']) {
      entry.rawMapping['dialer-proxy'] = reference
      expectBlocked(state, entry)
    }
    const exact = node(state.sources[0], 'Hop ')
    state.nodes.push(exact)
    entry.rawMapping['dialer-proxy'] = 'Hop '
    const { listeners, proxies } = configOf(state)
    const target = proxies.find(proxy => proxy.name === listeners[0].proxy)
    expect(proxies.find(proxy => proxy.name === target?.['dialer-proxy'])?.server).toBe(exact.rawMapping.server)
    expect(exact.id).not.toBe(hop.id)
    const reserved = node(state.sources[0], 'gLoBaL')
    state.nodes.push(reserved)
    state.portBindings[0].nodeId = reserved.id
    expectBlocked(state, reserved)
  })

  it.each([
    { name: 'dIrEcT', groups: [] },
    { name: 'Shared', groups: [group('Shared', 'Caller')] },
  ])('reports only the node’s own name conflict for $name', ({ name, groups }) => {
    const subscription = source(1, groups)
    const target = node(subscription, name)
    const caller = node(subscription, 'Caller', { 'dialer-proxy': name })
    const binding = { id: id(3, 1), nodeId: target.id, port: 21000, label: '' }
    const state: AppState = {
      schemaVersion: 2, revision: 0, sources: [subscription], nodes: [caller, target], portBindings: [binding],
    }
    const reason = createNodeIssue(state)
    expect(reason(caller.id)).toEqual({ code: 'dependency' })
    expect(reason(target.id)).toEqual({ code: 'conflict', field: 'name' })
    expectBlocked(state, target)
    expectBlocked({ ...state, portBindings: [{ ...binding, nodeId: caller.id }] }, caller)

    for (const sourceStatus of ['missing', 'ambiguous'] as const) {
      const unavailable = { ...state, nodes: [caller, { ...target, sourceStatus }] }
      expect(createNodeIssue(unavailable)(target.id)).toEqual({ code: 'dependency' })
    }

    const renamed = node(subscription, 'Renamed')
    const repaired = {
      ...state, nodes: [node(subscription, 'Caller', { 'dialer-proxy': renamed.name }), renamed],
      portBindings: [{ ...binding, nodeId: caller.id }],
    }
    expect(createNodeIssue(repaired)(renamed.id)).toBeUndefined()
    expect(compileStandalone(repaired).ok).toBe(true)
  })

  it('rejects local name and ID conflicts only when reached, including a conflict between a node and selector', () => {
    const { state, entry, hop, sibling, groups } = fixture()
    state.nodes.push({ ...sibling, id: hop.id })
    expectBlocked(state, entry)
    state.nodes.pop()
    state.nodes.push({ ...hop, id: id(2, 97) })
    expectBlocked(state, entry)
    state.nodes.pop()
    groups.push(group('Gateway', 'Hop'))
    expectBlocked(state, entry)
    groups.pop()
    groups.push(group('Hop', 'Entry'))
    expectBlocked(state, entry)
    expect(createNodeSupport(state)(hop.id)).toBe(false)
    groups.pop()
    state.sources.push({ ...state.sources[0] })
    expectBlocked(state, entry)
    expect(createNodeSupport(state)(sibling.id)).toBe(true)
    state.sources.shift(); state.sources.pop()
    expectBlocked(state, entry)
  })

  it('classifies a selected record whose raw identity does not match as invalid', () => {
    const { state, entry, hop } = fixture()
    hop.rawMapping.name = 'Wrong raw name'
    expectBlocked(state, entry, invalid)
  })

  it('rejects a path over 256 symbols without losing its valid suffix or consuming the call stack', () => {
    const s = source(1)
    const nodes = Array.from({ length: 5_000 }, (_, i) => node(s, `Node ${i}`, i < 4_999 ? { 'dialer-proxy': `Node ${i + 1}` } : {}, id(2, i)))
    const state: AppState = { schemaVersion: 2, revision: 0, sources: [s], nodes, portBindings: [] }
    const support = createNodeSupport(state)
    expect(support(nodes[0].id)).toBe(false)
    expect(support(nodes[5_000 - 256].id)).toBe(true)
    expect(support(nodes[5_000 - 257].id)).toBe(false)
    const suffixFirst = createNodeSupport(state)
    expect(suffixFirst(nodes[5_000 - 256].id)).toBe(true)
    expect(suffixFirst(nodes[5_000 - 257].id)).toBe(false)
    state.portBindings = [{ id: id(3, 0), port: 21000, label: '', nodeId: nodes[5_000 - 256].id }]
    expect(configOf(state).proxies).toHaveLength(256)
    state.portBindings[0].nodeId = nodes[5_000 - 257].id
    expectBlocked(state, nodes[5_000 - 257])
  })

  it('indexes a 50,000-node catalog once and memoizes shared dependencies for bulk support', () => {
    const sources = Array.from({ length: 10 }, (_, i) => source(i + 1, [group('Gateway', 'Node 0')]))
    let hopChecks = 0
    const nodes = sources.flatMap((s, sourceIndex) => Array.from({ length: 5_000 }, (_, i) => {
      const record = node(s, `Node ${i}`, i === 0 ? {} : { 'dialer-proxy': 'Gateway' }, id(2, sourceIndex * 5_000 + i))
      if (i === 0) record.rawMapping = new Proxy(record.rawMapping, { ownKeys(target) { hopChecks++; return Reflect.ownKeys(target) } })
      if (i === 1) record.sourceStatus = 'missing'
      return record
    }))
    let indexedReads = 0
    const observed = new Proxy(nodes, { get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) indexedReads++
      return Reflect.get(target, key, receiver)
    } })
    const support = createNodeSupport({ schemaVersion: 2, revision: 0, sources, nodes: observed, portBindings: [] })
    expect(nodes.filter(({ id }) => support(id))).toHaveLength(49_990)
    expect(indexedReads).toBe(nodes.length)
    expect(hopChecks).toBe(sources.length)
  })
})
