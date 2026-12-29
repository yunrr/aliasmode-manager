import { isDeepStrictEqual } from 'node:util'
import { safeMaterializationField, type MaterializationIssue } from '../../shared/contracts.js'
import type { AppState, NodeRecord } from '../../shared/state.js'
import { hasBaseProxyEndpoint, hasRequiredProxyFields, portNumber } from '../subscriptions/proxy-fields.js'

export { portNumber } from '../subscriptions/proxy-fields.js'

type Mapping = Record<string, unknown>
const reservedNames = new Set(['direct', 'reject', 'reject-drop', 'pass', 'compatible', 'global', 'dns', 'rematch', 'open'])
const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype', '<<'])
const base = 'name type server port udp tfo mptcp ip-version dialer-proxy'
const tls = 'tls sni servername skip-cert-verify fingerprint client-fingerprint alpn'
const stream = 'network ws-opts http-opts h2-opts grpc-opts reality-opts smux'
const vmessScalars = { 'packet-addr': 'boolean', xudp: 'boolean', 'name-cert-verify': 'string' } as const
const protocolScalarTypes = new Map<string, Record<string, 'string' | 'boolean'>>([
  ['vmess', vmessScalars],
  ['vless', { ...vmessScalars, encryption: 'string' }],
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
const vmessGrpcLimits = keys('ping-interval max-connections min-streams max-streams')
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
function originPath(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') && !/[\s\p{Cc}\\#]/u.test(value)
}
function inlineSsPlugin(plugin: unknown, options: unknown): boolean {
  if (!mapping(options)) return false
  if (plugin === 'obfs' ? options.mode !== 'tls' && options.mode !== 'http'
    : plugin !== 'v2ray-plugin' || options.mode !== 'websocket') return false
  return Object.entries(options).every(([key, value]) => {
    if (key === 'mode') return true
    if (key === 'host') return typeof value === 'string' && value.length > 0 && !/[\s\p{Cc}\\/?#@]/u.test(value)
    if (plugin !== 'v2ray-plugin') return false
    if (key === 'tls' || key === 'mux') return typeof value === 'boolean'
    return key === 'path' && originPath(value)
  })
}
function fieldIssue(code: MaterializationIssue['code'], key?: string): MaterializationIssue {
  const field = key === undefined ? undefined : safeMaterializationField(key)
  return field === undefined ? { code } : { code, field }
}
function literalIssue(value: Mapping, allowed: Set<string>, type: string, context = ''): MaterializationIssue | undefined {
  for (const [key, item] of Object.entries(value)) {
    const grpcLimit = type === 'vmess' && context === 'grpc-opts' && vmessGrpcLimits.has(key)
    if (!allowed.has(key) && !grpcLimit) {
      // A dotted raw key is not a validated nested path.
      return fieldIssue('unsupportedField', context || (key.includes('.') ? undefined : key))
    }
    const nested = nestedFields.get(key)
    if (nested && mapping(item)) {
      const issue = literalIssue(item, nested, type, context ? `${context}.${key}` : key)
      if (issue) return issue
    } else if (nested || !literalValue(value, key, item, context, grpcLimit)) {
      return fieldIssue('invalidField', context ? `${context}.${key}` : key)
    }
  }
}
function literalValue(value: Mapping, key: string, item: unknown, context: string, grpcLimit: boolean): boolean {
  if (grpcLimit) return typeof item === 'number' && Number.isSafeInteger(item) && item >= 0
  if (key === 'plugin-opts') return inlineSsPlugin(value.plugin, item)
  // HTTP headers are literal wire values; preserve their case and contents.
  if (key === 'headers') return mapping(item) && Object.entries(item).every(([name, header]) =>
    !forbiddenKeys.has(name) && (typeof header === 'string' || strings(header)))
  if (key === 'reserved') return Array.isArray(item) && item.length === 3 && item.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)
  if (key === 'alpn' || (key === 'host' && context === 'h2-opts') || (key === 'path' && context === 'http-opts')) return strings(item)
  return scalar(item)
}
function inlineWireGuardKey(value: unknown): boolean {
  if (typeof value !== 'string' || value.length !== 44) return false
  const bytes = Buffer.from(value, 'base64')
  return bytes.length === 32 && bytes.toString('base64') === value
}
type Outbound = { mapping: Mapping } | { issue: MaterializationIssue }

function projectLegacyWs(proxy: Mapping): Outbound {
  const hasPath = Object.hasOwn(proxy, 'ws-path')
  const hasHeaders = Object.hasOwn(proxy, 'ws-headers')
  if (!hasPath && !hasHeaders) return { mapping: proxy }
  if (proxy.network !== 'ws') return { issue: fieldIssue('unsupportedField', hasPath ? 'ws-path' : 'ws-headers') }

  const { 'ws-path': path, 'ws-headers': headers, 'ws-opts': modern, ...outbound } = proxy
  if (hasPath && (!originPath(path) || /%(?![\da-f]{2})/i.test(path))) return { issue: fieldIssue('invalidField', 'ws-path') }
  if (hasHeaders && (!mapping(headers) || !Object.entries(headers).every(([name, value]) =>
    !forbiddenKeys.has(name) && /^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(name) &&
    typeof value === 'string' && !/\p{Cc}/u.test(value.replaceAll('\t', ''))))) {
    return { issue: fieldIssue('invalidField', 'ws-headers') }
  }

  const modernOptions = mapping(modern) ? modern : undefined
  if (!modernOptions && Object.hasOwn(proxy, 'ws-opts')) return { issue: fieldIssue('invalidField', 'ws-opts') }
  const options = { ...modernOptions }
  if (hasPath && Object.hasOwn(options, 'path') && options.path !== path) return { issue: fieldIssue('conflict', 'ws-opts.path') }
  if (hasHeaders && Object.hasOwn(options, 'headers') && !isDeepStrictEqual(options.headers, headers)) {
    return { issue: fieldIssue('conflict', 'ws-opts.headers') }
  }
  if (hasPath) options.path = path
  if (hasHeaders) options.headers = headers
  return { mapping: { ...outbound, 'ws-opts': options } }
}

function parseFixedOutbound(raw: Mapping, type: string): Outbound {
  const fields = outboundFields.get(type)
  if (!fields) return { issue: { code: 'unsupportedProtocol' } }
  if (!hasBaseProxyEndpoint(raw)) return { issue: fieldIssue('invalidEndpoint', portNumber(raw.port) ? 'server' : 'port') }
  if (!hasRequiredProxyFields(raw)) return { issue: fieldIssue('invalidField', type === 'vmess' || type === 'vless' ? 'uuid' : undefined) }

  const projected = type === 'vmess' ? projectLegacyWs(raw) : { mapping: raw }
  if ('issue' in projected) return projected
  const proxy = projected.mapping
  const issue = literalIssue(proxy, fields, type)
  if (issue) return { issue }
  for (const [key, kind] of Object.entries(protocolScalarTypes.get(type) ?? {})) {
    if (key in proxy && typeof proxy[key] !== kind) return { issue: fieldIssue('invalidField', key) }
  }
  if (type === 'ss' && 'plugin' in proxy) {
    if (!Object.hasOwn(proxy, 'plugin-opts')) return { issue: fieldIssue('invalidField', 'plugin-opts') }
    if ('dialer-proxy' in proxy) return { issue: { code: 'dependency' } }
  }
  if ('network' in proxy) {
    if (typeof proxy.network !== 'string') return { issue: fieldIssue('invalidField', 'network') }
    if (!networks.has(proxy.network)) return { issue: fieldIssue('unsupportedField', 'network') }
  }
  if ('dialer-proxy' in proxy) {
    if (!chainedTypes.has(type)) return { issue: { code: 'dependency' } }
    if (typeof proxy['dialer-proxy'] !== 'string' || !proxy['dialer-proxy']) {
      return { issue: fieldIssue('invalidField', 'dialer-proxy') }
    }
  }
  // Only inline key data; never pass a file locator or PEM through as a key.
  if (type === 'wireguard') {
    if (!inlineWireGuardKey(proxy['private-key'])) return { issue: fieldIssue('invalidField', 'private-key') }
    if (!inlineWireGuardKey(proxy['public-key']) ||
      ('pre-shared-key' in proxy && proxy['pre-shared-key'] !== '' && !inlineWireGuardKey(proxy['pre-shared-key']))) {
      return { issue: { code: 'invalidField' } }
    }
  }
  return projected
}

type Vertex = { sourceId: string; name: string } & ({ kind: 'node'; node: NodeRecord } | { kind: 'group'; group: Mapping })
type Symbols = Map<string, Vertex | null>
export type FixedProxy = { node: NodeRecord; dialer?: FixedProxy; projected?: Mapping }
type Resolved = { proxy: FixedProxy; depth: number }
type Failure = { status: 'invalid' | 'notFixed'; issue: MaterializationIssue }
type Resolution = Resolved | Failure
type Link = { target: Vertex; proxy: FixedProxy | undefined }
const dependencyFailure: Failure = { status: 'notFixed', issue: { code: 'dependency' } }
const maxDepth = 256

function register<T>(index: Map<string, T | null>, key: string, value: T): void {
  index.set(key, index.has(key) ? null : value)
}

/** Index one immutable repository snapshot, then resolve each reached symbol at most once. */
export function createFixedChainResolver(state: AppState) {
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

  function step(vertex: Vertex): Link | Resolution {
    const symbols = sources.get(vertex.sourceId)
    if (!symbols || !vertex.name.length) return dependencyFailure
    if (vertex.kind === 'node' && (nodes.get(vertex.node.id) !== vertex || vertex.node.sourceStatus !== 'present')) {
      return dependencyFailure
    }
    if (symbols.get(vertex.name) !== vertex || reservedNames.has(vertex.name.toLowerCase())) {
      return vertex.kind === 'node' ? { status: 'notFixed', issue: { code: 'conflict', field: 'name' } } : dependencyFailure
    }
    const reference = (name: unknown, proxy?: FixedProxy): Link | Failure => {
      const target = typeof name === 'string' && name.length ? symbols.get(name) : undefined
      return target ? { target, proxy } : dependencyFailure
    }
    if (vertex.kind === 'group') {
      const group = vertex.group
      const members = group.proxies
      const fields = Object.keys(group)
      if (!mapping(group) || group.type !== 'select' || fields.length !== selectFields.size || !fields.every(field => selectFields.has(field)) ||
        !Array.isArray(members) || members.length !== 1) return dependencyFailure
      return reference(members[0])
    }
    const node = vertex.node
    const raw = node.rawMapping
    if (!mapping(raw) || raw.name !== node.name) return { status: 'invalid', issue: { code: 'invalidField' } }
    if (typeof raw.type !== 'string' || !raw.type) return { status: 'invalid', issue: fieldIssue('invalidField', 'type') }
    const outbound = parseFixedOutbound(raw, raw.type)
    if ('issue' in outbound) return { status: 'notFixed', issue: outbound.issue }
    const proxy: FixedProxy = outbound.mapping === raw ? { node } : { node, projected: outbound.mapping }
    return 'dialer-proxy' in raw ? reference(raw['dialer-proxy'], proxy) : { proxy, depth: 1 }
  }

  const memo = new Map<Vertex, Resolution>()
  function resolve(start: Vertex): Resolution {
    const path: { vertex: Vertex; proxy: FixedProxy | undefined }[] = []
    const seen = new Set<Vertex>()
    let current = start
    let result: Resolution
    while (true) {
      const cached = memo.get(current)
      if (cached !== undefined) { result = cached; break }
      if (seen.has(current)) { result = dependencyFailure; break }
      const next = step(current)
      if (!('target' in next)) { result = next; memo.set(current, result); break }
      path.push({ vertex: current, proxy: next.proxy })
      seen.add(current)
      current = next.target
    }
    // Keep the depth of each valid suffix, even if a predecessor is too deep.
    // Collapsing single-member selectors never introduces mutable core state.
    for (let i = path.length - 1; i >= 0; i--) {
      const { vertex, proxy } = path[i]
      if ('status' in result) {
        // A caller reports a dependency failure while a direct lookup of the
        // rejected node retains its own issue and the original compile status.
        if (result.issue.code !== 'dependency') result = { status: result.status, issue: dependencyFailure.issue }
      } else {
        const depth: number = result.depth + 1
        result = depth > maxDepth ? dependencyFailure : {
          depth,
          proxy: proxy ? { ...proxy, dialer: result.proxy } : result.proxy,
        }
      }
      memo.set(vertex, result)
    }
    return result
  }
  return (nodeId: string): Resolution => {
    const root = nodes.get(nodeId)
    return root ? memo.get(root) ?? resolve(root) : dependencyFailure
  }
}

export function createFixedChains(state: AppState): (nodeId: string) => Resolved | Failure['status'] {
  const resolve = createFixedChainResolver(state)
  return nodeId => {
    const result = resolve(nodeId)
    return 'status' in result ? result.status : result
  }
}
