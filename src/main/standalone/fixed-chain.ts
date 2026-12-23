import type { AppState, NodeRecord } from '../../shared/state.js'
import { hasBaseProxyEndpoint, hasRequiredProxyFields } from '../subscriptions/proxy-fields.js'

export { portNumber } from '../subscriptions/proxy-fields.js'

type Mapping = Record<string, unknown>
const reservedNames = new Set(['direct', 'reject', 'reject-drop', 'pass', 'compatible', 'global', 'dns', 'rematch', 'open'])
const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype', '<<'])
const base = 'name type server port udp tfo mptcp ip-version dialer-proxy'
const tls = 'tls sni servername skip-cert-verify fingerprint client-fingerprint alpn'
const stream = 'network ws-opts http-opts h2-opts grpc-opts reality-opts smux'
const protocolScalarTypes = new Map<string, Record<string, 'string' | 'boolean'>>([
  ['vless', { encryption: 'string', 'packet-addr': 'boolean', xudp: 'boolean', 'name-cert-verify': 'string' }],
  ['ss', { 'client-fingerprint': 'string' }],
])
// Only canonical keys with known semantics are safe to project. The core can
// coerce weakly typed fields; do not silently drop alternate keys or file options.
const outboundFields = new Map(Object.entries({
  socks5: `${tls} username password udp-over-tcp udp-over-tcp-version`,
  http: `${tls} username password headers`,
  ss: 'cipher password udp-over-tcp udp-over-tcp-version smux plugin plugin-opts',
  ssr: 'cipher password obfs obfs-param protocol protocol-param',
  vmess: `${tls} ${stream} uuid alterId cipher global-padding authenticated-length packet-encoding`,
  vless: `${tls} ${stream} uuid flow packet-encoding`,
  trojan: `${tls} ${stream} password`,
  snell: 'psk version obfs-opts',
  ssh: 'username password',
  anytls: `${tls} password idle-session-check-interval idle-session-timeout min-idle-session`,
  hysteria: `${tls} auth auth-str obfs protocol up down recv-window-conn recv-window disable-mtu-discovery fast-open`,
  hysteria2: `${tls} password obfs obfs-password up down ports`,
  tuic: `${tls} token uuid password heartbeat-interval request-timeout congestion-controller udp-relay-mode reduce-rtt fast-open max-udp-relay-packet-size disable-sni`,
  wireguard: 'ip ipv6 private-key public-key pre-shared-key reserved mtu',
  mieru: 'username password transport multiplexing',
}).map(([type, specific]) => [type, keys([base, specific, ...Object.keys(protocolScalarTypes.get(type) ?? {})].join(' '))]))
// These TCP implementations use the named dialer. Do not attach custom packet
// or session dialers without proof that the dependency will be honored.
const chainedTypes = keys('socks5 http ss ssr vmess vless trojan snell ssh anytls')
const networks = keys('tcp ws http h2 grpc')
const selectFields = keys('name type proxies')
const nestedFields = new Map([
  ['ws-opts', keys('path headers max-early-data early-data-header-name v2ray-http-upgrade v2ray-http-upgrade-fast-open')],
  ['http-opts', keys('method path headers')],
  ['h2-opts', keys('host path')],
  ['grpc-opts', keys('grpc-service-name grpc-user-agent')],
  ['reality-opts', keys('public-key short-id support-x25519mlkem768')],
  ['obfs-opts', keys('mode host')],
  ['smux', keys('enabled protocol max-connections min-streams max-streams statistic only-tcp padding brutal-opts')],
  ['brutal-opts', keys('enabled up down')],
])

function keys(text: string): Set<string> { return new Set(text.split(' ')) }
function mapping(value: unknown): value is Mapping {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === null || prototype === Object.prototype
}
function scalar(value: unknown): boolean {
  return typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
}
function strings(value: unknown): boolean { return Array.isArray(value) && value.every(item => typeof item === 'string') }
function inlineSsPlugin(plugin: unknown, options: unknown): boolean {
  if (!mapping(options)) return false
  if (plugin === 'obfs' ? options.mode !== 'tls' && options.mode !== 'http'
    : plugin !== 'v2ray-plugin' || options.mode !== 'websocket') return false
  return Object.entries(options).every(([key, value]) => {
    if (key === 'mode') return true
    if (key === 'host') return typeof value === 'string' && value.length > 0 && !/[\s\p{Cc}\\/?#@]/u.test(value)
    if (plugin !== 'v2ray-plugin') return false
    if (key === 'tls' || key === 'mux') return typeof value === 'boolean'
    return key === 'path' && typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') && !/[\s\p{Cc}\\#]/u.test(value)
  })
}
function literalFields(value: Mapping, allowed: Set<string>, context = ''): boolean {
  return Object.entries(value).every(([key, item]) => {
    if (!allowed.has(key)) return false
    if (key === 'plugin-opts') return inlineSsPlugin(value.plugin, item)
    const nested = nestedFields.get(key)
    if (nested) return mapping(item) && literalFields(item, nested, key)
    // HTTP headers are literal wire values; preserve their case and contents.
    if (key === 'headers') return mapping(item) && Object.entries(item).every(([name, header]) =>
      !forbiddenKeys.has(name) && (typeof header === 'string' || strings(header)))
    if (key === 'reserved') return Array.isArray(item) && item.length === 3 && item.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)
    if (key === 'alpn' || (key === 'host' && context === 'h2-opts') || (key === 'path' && context === 'http-opts')) return strings(item)
    return scalar(item)
  })
}
function inlineWireGuardKey(value: unknown): boolean {
  if (typeof value !== 'string' || value.length !== 44) return false
  const bytes = Buffer.from(value, 'base64')
  return bytes.length === 32 && bytes.toString('base64') === value
}
function fixedOutbound(proxy: Mapping): boolean {
  const type = proxy.type
  if (typeof type !== 'string') return false
  const fields = outboundFields.get(type)
  if (!fields || !hasBaseProxyEndpoint(proxy) || !hasRequiredProxyFields(proxy) || !literalFields(proxy, fields)) return false
  const scalarTypes = protocolScalarTypes.get(type)
  if (scalarTypes && Object.entries(scalarTypes).some(([key, kind]) => key in proxy && typeof proxy[key] !== kind)) return false
  if (type === 'ss' && 'plugin' in proxy && (!Object.hasOwn(proxy, 'plugin-opts') || 'dialer-proxy' in proxy)) return false
  if ('network' in proxy && (typeof proxy.network !== 'string' || !networks.has(proxy.network))) return false
  if ('dialer-proxy' in proxy && (!chainedTypes.has(type) || typeof proxy['dialer-proxy'] !== 'string' || !proxy['dialer-proxy'])) return false
  // Only inline key data; never pass a file locator or PEM through as a key.
  if (type === 'wireguard' && (!inlineWireGuardKey(proxy['private-key']) || !inlineWireGuardKey(proxy['public-key']) ||
    ('pre-shared-key' in proxy && proxy['pre-shared-key'] !== '' && !inlineWireGuardKey(proxy['pre-shared-key'])))) return false
  return true
}

type Vertex = { sourceId: string; name: string } & ({ kind: 'node'; node: NodeRecord } | { kind: 'group'; group: Mapping })
type Symbols = Map<string, Vertex | null>
export type FixedProxy = { node: NodeRecord; dialer?: FixedProxy }
type Resolution = { proxy: FixedProxy; depth: number } | 'invalid' | 'notFixed'
const maxDepth = 256

function register<T>(index: Map<string, T | null>, key: string, value: T): void {
  index.set(key, index.has(key) ? null : value)
}

/** Index one immutable repository snapshot, then resolve each reached symbol at most once. */
export function createFixedChains(state: AppState): (nodeId: string) => Resolution {
  const sources = new Map<string, Symbols | null>()
  const nodes: Symbols = new Map()
  for (const source of state.sources) register(sources, source.id, new Map<string, Vertex | null>())
  for (const source of state.sources) {
    const symbols = sources.get(source.id)
    if (!symbols) continue
    for (const group of source.groups) {
      if (typeof group.name === 'string' && group.name.length) {
        register(symbols, group.name, { kind: 'group', sourceId: source.id, name: group.name, group })
      }
    }
  }
  for (const node of state.nodes) {
    const vertex: Vertex = { kind: 'node', sourceId: node.sourceId, name: node.name, node }
    register(nodes, node.id, vertex)
    const symbols = sources.get(node.sourceId)
    if (symbols) register(symbols, node.name, vertex)
  }

  function step(vertex: Vertex): Vertex | Resolution {
    const symbols = sources.get(vertex.sourceId)
    if (!symbols || symbols.get(vertex.name) !== vertex || !vertex.name.length || reservedNames.has(vertex.name.toLowerCase())) return 'notFixed'
    const reference = (name: unknown) => typeof name === 'string' && name.length ? symbols.get(name) ?? 'notFixed' : 'notFixed'
    if (vertex.kind === 'group') {
      const group = vertex.group
      const members = group.proxies
      const fields = Object.keys(group)
      if (!mapping(group) || group.type !== 'select' || fields.length !== selectFields.size || !fields.every(field => selectFields.has(field)) ||
        !Array.isArray(members) || members.length !== 1) return 'notFixed'
      return reference(members[0])
    }
    const node = vertex.node
    if (nodes.get(node.id) !== vertex || node.sourceStatus !== 'present') return 'notFixed'
    const raw = node.rawMapping
    if (!mapping(raw) || raw.name !== node.name || typeof raw.type !== 'string' || !raw.type) return 'invalid'
    if (!fixedOutbound(raw)) return 'notFixed'
    return 'dialer-proxy' in raw ? reference(raw['dialer-proxy']) : { proxy: { node }, depth: 1 }
  }

  const memo = new Map<Vertex, Resolution>()
  function resolve(start: Vertex): Resolution {
    const path: Vertex[] = []
    const seen = new Set<Vertex>()
    let current = start
    let result: Resolution
    while (true) {
      const cached = memo.get(current)
      if (cached !== undefined) { result = cached; break }
      if (seen.has(current)) { result = 'notFixed'; break }
      const next = step(current)
      if (typeof next === 'string' || !('kind' in next)) { result = next; memo.set(current, result); break }
      path.push(current)
      seen.add(current)
      current = next
    }
    // Keep the depth of each valid suffix, even if a predecessor is too deep.
    // Collapsing single-member selectors never introduces mutable core state.
    for (let i = path.length - 1; i >= 0; i--) {
      const vertex = path[i]
      if (typeof result !== 'string') {
        const depth: number = result.depth + 1
        result = depth > maxDepth ? 'notFixed' : {
          depth,
          proxy: vertex.kind === 'node' ? { node: vertex.node, dialer: result.proxy } : result.proxy,
        }
      }
      memo.set(vertex, result)
    }
    return result
  }
  return (nodeId) => {
    const root = nodes.get(nodeId)
    if (!root) return 'notFixed'
    return memo.get(root) ?? resolve(root)
  }
}
