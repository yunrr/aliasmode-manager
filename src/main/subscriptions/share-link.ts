import { createHash } from 'node:crypto'
import { shadowsocks, shadowsocksr } from './protocols/shadowsocks.js'
import { streamUri, vmess } from './protocols/stream.js'
import { anytls, conventionalProxy, hysteria, hysteria2, tuic } from './protocols/tls-proxies.js'
import {
  decodeLinkComponent, invalidLink, LinkOptions, linkLimit, nameContainsCredential, safeText,
  type ConvertedLink, type InlineProxy,
} from './share-link-options.js'

const MAX_LINK_LENGTH = 8_192
const MAX_NAME_LENGTH = 1_024

function convert(scheme: string, address: string, options: LinkOptions): ConvertedLink {
  switch (scheme) {
    case 'ss': return shadowsocks(address, options)
    case 'ssr': return shadowsocksr(address, options)
    case 'vmess': return vmess(address)
    case 'vless': case 'trojan': return streamUri(address, options, scheme)
    case 'hy2': case 'hysteria2': return hysteria2(address, options)
    case 'hysteria': return hysteria(address, options)
    case 'tuic': return tuic(address, options)
    case 'anytls': return anytls(address, options)
    case 'http': case 'https': case 'http-proxy': case 'https-proxy': case 'socks5': case 'socks5h':
      return conventionalProxy(address, options, scheme)
    default: return invalidLink()
  }
}

function anonymousName(proxy: InlineProxy): string {
  // Credential rotation must not change this identity, and a displayed name
  // must not serve as a verifier for a guessed password. Same-endpoint unnamed
  // nodes may collide and are handled by the existing ambiguity rules.
  const endpoint = JSON.stringify([proxy.type, proxy.server.toLowerCase(), proxy.port, proxy.network ?? null])
  return `${proxy.type}-${createHash('sha256').update(endpoint).digest('hex').slice(0, 16)}`
}

function displayName({ proxy, remark, encodedCredentials = [] }: ConvertedLink, fragment?: string): string {
  const name = fragment?.trim() ? fragment : remark
  if (!name?.trim()) return anonymousName(proxy)
  if (name.length > MAX_NAME_LENGTH) return linkLimit()
  const encoded = encodedCredentials.flatMap(secret => [secret, secret.replaceAll('-', '+').replaceAll('_', '/'),
    secret.replaceAll('+', '-').replaceAll('/', '_')])
  const secrets: unknown[] = [proxy.username, proxy.password, proxy['auth-str'], proxy['obfs-password'], ...encoded]
  if (proxy.type === 'hysteria') secrets.push(proxy.obfs)
  // Protect the password part of compound credentials without changing outbound auth.
  const compoundCredential = proxy.type === 'hysteria2' ? proxy.password : proxy['protocol-param']
  if (typeof compoundCredential === 'string') {
    const colon = compoundCredential.indexOf(':')
    if (colon >= 0) secrets.push(compoundCredential.slice(colon + 1))
  }
  if (secrets.some(secret => typeof secret === 'string' && secret.length > 0 && nameContainsCredential(name, secret, false)) ||
    (typeof proxy.uuid === 'string' && nameContainsCredential(name, proxy.uuid, true))) return invalidLink()
  return safeText(name)
}

/** Parse one share URI into literal main-process Mihomo outbound data. */
export function parseShareLink(line: string): Record<string, unknown> {
  if (line.length > MAX_LINK_LENGTH) return linkLimit()
  const uri = safeText(line.replace(/^[ \t]+|[ \t]+$/g, ''))
  const match = /^([a-z][a-z0-9+.-]*):\/\//i.exec(uri)
  if (!match) return invalidLink()
  const hash = uri.indexOf('#', match[0].length)
  const body = uri.slice(match[0].length, hash === -1 ? undefined : hash)
  if (/[\s\\]/u.test(body)) return invalidLink()
  const question = body.indexOf('?')
  const address = question === -1 ? body : body.slice(0, question)
  const options = LinkOptions.query(question === -1 ? '' : body.slice(question + 1))
  const link = convert(match[1].toLowerCase(), address, options)
  options.finish()
  const fragment = hash === -1 ? undefined : decodeLinkComponent(uri.slice(hash + 1))
  return { ...link.proxy, name: displayName(link, fragment) }
}
