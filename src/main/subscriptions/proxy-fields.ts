import { firstHysteriaPort } from '../standalone/hysteria-ports.js'

type ProxyFields = Record<string, unknown>

export function portNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65_535
}

function isServer(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && !/[\p{Cc}\s\\/]/u.test(value)
}

export function hasBaseProxyEndpoint(proxy: ProxyFields): boolean {
  return isServer(proxy.server) && portNumber(proxy.port)
}

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function hasRangeEndpoint(proxy: ProxyFields, field: 'ports' | 'port-range'): boolean {
  return hasBaseProxyEndpoint(proxy) ||
    (proxy.port === undefined && isServer(proxy.server) && firstHysteriaPort(proxy[field]) !== undefined)
}

function hasWireGuardPeer(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const peer = value as ProxyFields
  return hasBaseProxyEndpoint(peer) && hasText(peer['public-key'])
}

/** Minimum fields for recognizable YAML nodes, not a claim of fixed-chain support. */
export function hasRequiredProxyFields(proxy: ProxyFields): boolean {
  const { type, password } = proxy
  switch (type) {
    case 'http': case 'socks5':
      return hasBaseProxyEndpoint(proxy) // authentication is optional
    case 'ss': case 'ssr': {
      const { cipher } = proxy
      return hasBaseProxyEndpoint(proxy) && hasText(cipher) &&
        (hasText(password) || (password === '' && ['none', 'dummy'].includes(cipher.toLowerCase())))
    }
    case 'vmess': case 'vless':
      return hasBaseProxyEndpoint(proxy) && hasText(proxy.uuid)
    case 'trojan': case 'anytls':
      return hasBaseProxyEndpoint(proxy) && hasText(password)
    case 'snell':
      return hasBaseProxyEndpoint(proxy) && hasText(proxy.psk)
    case 'ssh':
      return hasBaseProxyEndpoint(proxy) && hasText(proxy.username) && (hasText(password) || hasText(proxy['private-key']))
    case 'hysteria':
      return hasRangeEndpoint(proxy, 'ports') // auth/auth-str are optional
    case 'hysteria2':
      if (!hasText(password)) return false
      if (!('ports' in proxy)) return hasBaseProxyEndpoint(proxy)
      return isServer(proxy.server) && (proxy.port === undefined || portNumber(proxy.port)) &&
        firstHysteriaPort(proxy.ports) !== undefined
    case 'tuic':
      return hasBaseProxyEndpoint(proxy) && (hasText(proxy.token) || (hasText(proxy.uuid) && hasText(password)))
    case 'wireguard':
      return hasText(proxy['private-key']) && ((hasBaseProxyEndpoint(proxy) && hasText(proxy['public-key'])) ||
        (Array.isArray(proxy.peers) && proxy.peers.some(hasWireGuardPeer)))
    case 'mieru':
      return hasRangeEndpoint(proxy, 'port-range') && hasText(proxy.username) && hasText(password)
    default:
      return true // preserve unknown types for the catalog's unsupported classification
  }
}
