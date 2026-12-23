import { isIP } from 'node:net'
import {
  addressParts, decodeLinkBase64, decodeLinkComponent, endpoint, hostHeader, invalidLink, LinkOptions,
  linkInteger, nonEmpty, readSecurity, singleCredential, tlsOptions, transportPath,
  udpOption, uuidValue, type ConvertedLink, type Security,
} from '../share-link-options.js'

type Transport = { network: string } & Record<string, unknown>

function webSocket(options: LinkOptions, upgrade: boolean): Transport {
  const host = options.take('host')
  const rawPath = options.take('path')
  let path = rawPath && transportPath(rawPath)
  const explicit = options.take('ed', 'earlydata', 'max-early-data', 'maxearlydata')
  let embedded: string | undefined
  if (path?.includes('?')) {
    const queryAt = path.indexOf('?')
    const parts = path.slice(queryAt + 1).split('&')
    const parameter = parts.filter(part => part.startsWith('ed='))
    if (parameter.length > 1) return invalidLink()
    if (parameter.length === 1) {
      embedded = parameter[0].slice(3)
      const remaining = parts.filter(part => !part.startsWith('ed='))
      path = path.slice(0, queryAt) + (remaining.length ? `?${remaining.join('&')}` : '')
    }
  }
  if (embedded !== undefined && explicit !== undefined && embedded !== explicit) return invalidLink()
  const early = explicit ?? embedded
  const header = options.take('eh', 'early-data-header-name', 'earlydataheadername')
  const size = early === undefined ? undefined : linkInteger(early, 0, 65_535)
  if (header && (!size || !/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(header))) return invalidLink()
  if (upgrade && size) return invalidLink()
  return { network: 'ws', 'ws-opts': {
    ...(host ? { headers: { Host: hostHeader(host) } } : {}), ...(path ? { path } : {}),
    ...(size === undefined ? {} : { 'max-early-data': size }),
    ...(header ? { 'early-data-header-name': header } : {}), ...(upgrade ? { 'v2ray-http-upgrade': true } : {}),
  } }
}

function streamTransport(options: LinkOptions, network: string, headerType?: string): Transport {
  const header = headerType?.toLowerCase()
  if (header && header !== 'none' && (network !== 'grpc' || header !== 'gun')) return invalidLink()
  switch (network) {
    case 'raw': case 'tcp': return { network: 'tcp' }
    case 'ws': case 'websocket': return webSocket(options, false)
    case 'httpupgrade': return webSocket(options, true)
    case 'grpc': {
      const mode = options.take('mode')?.toLowerCase()
      const service = options.take('servicename', 'service-name', 'grpc-service-name', 'path')?.replace(/^\//, '')
      if ((mode && mode !== 'gun') || (service !== undefined && !/^[a-z0-9_.-]*$/i.test(service))) return invalidLink()
      return { network: 'grpc', 'grpc-opts': service ? { 'grpc-service-name': service } : {} }
    }
    case 'h2': {
      const hosts = options.take('host')?.split(',').map(host => hostHeader(host.trim()))
      const path = options.take('path')
      return { network: 'h2', 'h2-opts': { ...(hosts ? { host: hosts } : {}), ...(path ? { path: transportPath(path) } : {}) } }
    }
    default: return invalidLink()
  }
}

function reality(options: LinkOptions): Record<string, unknown> {
  const pbk = options.take('pbk', 'publickey', 'public-key')?.replace(/=$/, '')
  const sid = options.take('sid', 'shortid', 'short-id') ?? ''
  const spider = options.take('spx', 'spiderx', 'spider-x')
  if (!pbk || !/^[a-z0-9_-]{43}$/i.test(pbk) || Buffer.from(pbk, 'base64url').toString('base64url') !== pbk ||
    !/^(?:[0-9a-f]{2}){0,8}$/i.test(sid) || (spider && spider !== '/')) return invalidLink()
  return { 'reality-opts': { 'public-key': pbk, 'short-id': sid } }
}

function streamSettings(options: LinkOptions, type: 'vless' | 'vmess' | 'trojan', fallback: Security, network: string, header?: string) {
  const security = readSecurity(options, fallback)
  const transport = streamTransport(options, network, header)
  if ((type === 'trojan' && (security === 'none' || transport.network === 'h2')) ||
    (security === 'reality' && transport.network !== 'tcp' && transport.network !== 'grpc')) return invalidLink()
  const tls = tlsOptions(options, security, type === 'trojan' ? 'sni' : 'servername')
  return {
    ...transport, ...tls, tls: security !== 'none',
    ...(security === 'reality' ? reality(options) : {}),
  }
}

function packetEncoding(options: LinkOptions): Record<string, unknown> {
  const encoding = options.take('packetencoding', 'packet-encoding', 'packet_encoding')?.toLowerCase()
  if (encoding === undefined || encoding === 'none') return {}
  if (encoding !== 'packetaddr' && encoding !== 'xudp') return invalidLink()
  return { 'packet-encoding': encoding }
}

export function streamUri(body: string, options: LinkOptions, type: 'vless' | 'trojan'): ConvertedLink {
  const { address, user } = addressParts(body)
  const credential = singleCredential(user)
  const network = options.take('type', 'network', 'transport')?.toLowerCase() ?? 'tcp'
  const settings = streamSettings(options, type, type === 'trojan' ? 'tls' : 'none', network, options.take('headertype', 'header-type'))
  const base = { type, ...endpoint(address, 443), ...settings, ...udpOption(options, true) }
  if (type === 'trojan') return { proxy: { ...base, password: credential } }
  const encryption = options.take('encryption')?.toLowerCase() ?? 'none'
  const flow = options.take('flow')
  if (encryption !== 'none' || (flow && (flow !== 'xtls-rprx-vision' || settings.network !== 'tcp' || !settings.tls))) return invalidLink()
  return { proxy: {
    ...base, uuid: uuidValue(credential), encryption, ...packetEncoding(options), ...(flow ? { flow } : {}),
  } }
}

function vmessDocument(text: string): LinkOptions {
  let json: unknown
  try { json = JSON.parse(text) } catch { return invalidLink() }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) return invalidLink()
  const entries = Object.entries(json) as [string, unknown][]
  // JSON.parse has checked the grammar, but would silently keep the last of
  // duplicate keys. Count only top-level property tokens, not text in values.
  let depth = 0
  let keys = 0
  for (const token of text.matchAll(/"(?:\\.|[^"\\])*"(\s*:)?|\{|\}|\[|\]/gs)) {
    if (token[0] === '{' || token[0] === '[') depth++
    else if (token[0] === '}' || token[0] === ']') depth--
    else if (depth === 1 && token[1]) keys++
  }
  if (keys !== entries.length) return invalidLink()
  return new LinkOptions(entries.map(([name, value]): [string, unknown] => {
    if (name.toLowerCase() === 'alpn' && Array.isArray(value) && value.every(item => typeof item === 'string')) return [name, value.join(',')]
    return [name, value]
  }))
}

export function vmess(body: string): ConvertedLink {
  const encoded = decodeLinkComponent(body)
  const options = vmessDocument(decodeLinkBase64(encoded))
  const version = options.take('v')
  if (version && version !== '2') return invalidLink()
  const server = nonEmpty(options.take('add', 'server'))
  const port = options.take('port')
  const address = isIP(server) === 6 ? `[${server}]` : server
  const uuid = uuidValue(nonEmpty(options.take('id', 'uuid')))
  const alterId = linkInteger(options.take('aid', 'alterid') ?? '0', 0, 65_535)
  const cipher = options.take('scy', 'cipher')?.toLowerCase() ?? 'auto'
  if (!['auto', 'aes-128-gcm', 'chacha20-poly1305', 'none', 'zero'].includes(cipher)) return invalidLink()
  const network = options.take('net', 'network', 'transport')?.toLowerCase() ?? 'tcp'
  const settings = streamSettings(options, 'vmess', 'none', network, options.take('type', 'headertype', 'header-type'))
  const remark = options.take('ps', 'name', 'remarks')
  const authenticatedLength = options.boolean(['authenticated-length', 'authenticatedlength', 'authenticated_length'])
  const globalPadding = options.boolean(['global-padding', 'globalpadding', 'global_padding'])
  const proxy = {
    type: 'vmess', ...endpoint(port === undefined ? address : `${address}:${port}`, 443), uuid, alterId, cipher,
    ...settings, ...packetEncoding(options), ...udpOption(options, true),
    ...(authenticatedLength === undefined ? {} : { 'authenticated-length': authenticatedLength }),
    ...(globalPadding === undefined ? {} : { 'global-padding': globalPadding }),
  }
  options.finish()
  return { proxy, remark, encodedCredentials: [encoded.replace(/=+$/, '')] }
}
