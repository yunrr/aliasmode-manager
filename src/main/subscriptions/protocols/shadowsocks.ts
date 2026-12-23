import { isIP } from 'node:net'
import {
  addressParts, decodeLinkBase64, decodeLinkComponent, endpoint, hostHeader, invalidLink, LinkOptions,
  linkBoolean, linkInteger, nonEmpty, safeText, transportPath, udpOption, type ConvertedLink,
} from '../share-link-options.js'

function methodAndPassword(text: string): { cipher: string; password: string } {
  const colon = text.indexOf(':')
  const cipher = text.slice(0, colon).toLowerCase()
  if (colon < 1 || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(cipher)) return invalidLink()
  return { cipher, password: nonEmpty(text.slice(colon + 1)) }
}

// SIP002 names installed executables; translate only known built-in Mihomo
// aliases and literal options. Never forward a plugin command or file locator.
function inlinePlugin(value: string | undefined): Record<string, unknown> {
  if (!value) return {}
  const [name, ...pairs] = value.split(';')
  const options = new LinkOptions(pairs.filter(Boolean).map((pair): [string, string] => {
    const equals = pair.indexOf('=')
    return equals < 0 ? [pair, 'true'] : [pair.slice(0, equals), pair.slice(equals + 1)]
  }))
  if (name === 'obfs-local' || name === 'simple-obfs' || name === 'obfs') {
    const mode = options.take('obfs', 'mode')
    const host = options.take('obfs-host', 'host')
    if (mode !== 'http' && mode !== 'tls') return invalidLink()
    options.finish(true)
    return { plugin: 'obfs', 'plugin-opts': { mode, ...(host ? { host: hostHeader(host) } : {}) } }
  }
  if (name !== 'v2ray-plugin') return invalidLink()
  const mode = options.take('mode') ?? 'websocket'
  if (mode !== 'websocket') return invalidLink()
  const host = options.take('host')
  const path = options.take('path')
  const tls = linkBoolean(options.take('tls'))
  const mux = linkBoolean(options.take('mux'))
  options.finish(true)
  return { plugin: 'v2ray-plugin', 'plugin-opts': {
    mode, ...(host ? { host: hostHeader(host) } : {}), ...(path ? { path: transportPath(path) } : {}),
    ...(tls === undefined ? {} : { tls }), ...(mux === undefined ? {} : { mux }),
  } }
}

export function shadowsocks(body: string, options: LinkOptions): ConvertedLink {
  let address: string
  let credentials: string
  let encoded: string | undefined
  if (body.includes('@')) {
    const parts = addressParts(body)
    address = parts.address
    const user = decodeLinkComponent(parts.user ?? '')
    if (user.includes(':')) credentials = user
    else { encoded = user; credentials = decodeLinkBase64(user) }
  } else {
    encoded = decodeLinkComponent(body)
    const text = safeText(decodeLinkBase64(encoded))
    const at = text.lastIndexOf('@')
    if (at < 1) return invalidLink()
    credentials = text.slice(0, at)
    address = text.slice(at + 1)
  }
  const uot = linkBoolean(options.take('udp-over-tcp', 'udp_over_tcp', 'udpovertcp', 'uot'))
  const uotVersion = options.take('udp-over-tcp-version', 'udp_over_tcp_version', 'udpovertcpversion')
  if (uotVersion !== undefined && uot !== true) return invalidLink()
  return {
    proxy: {
      type: 'ss', ...endpoint(address), ...methodAndPassword(credentials), ...udpOption(options),
      ...inlinePlugin(options.take('plugin')),
      ...(uot === undefined ? {} : { 'udp-over-tcp': uot }),
      ...(uotVersion === undefined ? {} : { 'udp-over-tcp-version': linkInteger(uotVersion, 1, 2) }),
    },
    ...(encoded ? { encodedCredentials: [encoded.replace(/=+$/, '')] } : {}),
  }
}

export function shadowsocksr(body: string, outer: LinkOptions): ConvertedLink {
  const encoded = decodeLinkComponent(body)
  const text = safeText(decodeLinkBase64(encoded))
  const separator = text.indexOf('/?')
  const address = separator === -1 ? text : text.slice(0, separator)
  const options = LinkOptions.query(separator === -1 ? '' : text.slice(separator + 2))
  const parts = address.split(':')
  if (parts.length < 6) return invalidLink()
  const [port, protocol, cipher, obfs, password] = parts.splice(-5)
  const server = parts.join(':')
  if (![protocol, cipher, obfs].every(value => /^[a-z0-9][a-z0-9_.-]{0,63}$/i.test(value))) return invalidLink()
  const decode = (value: string | undefined) => value === undefined ? undefined : safeText(decodeLinkBase64(value))
  const remark = decode(options.take('remarks'))
  const obfsParam = decode(options.take('obfsparam', 'obfs-param'))
  const protocolParam = decode(options.take('protoparam', 'protocol-param'))
  const udp = linkBoolean(options.take('udp'))
  const outerUdp = linkBoolean(outer.take('udp'))
  const udpPort = options.take('udpport', 'udp-port')
  if ((udp !== undefined && outerUdp !== undefined && udp !== outerUdp) || (udpPort && udpPort !== '0') || linkBoolean(options.take('uot'))) return invalidLink()
  options.finish()
  return {
    proxy: {
      type: 'ssr', ...endpoint(`${isIP(server) === 6 ? `[${server}]` : server}:${port}`),
      protocol, cipher, obfs, password: nonEmpty(decode(password)),
      ...(udp === undefined && outerUdp === undefined ? {} : { udp: udp ?? outerUdp }),
      ...(obfsParam === undefined ? {} : { 'obfs-param': obfsParam }),
      ...(protocolParam === undefined ? {} : { 'protocol-param': protocolParam }),
    },
    remark, encodedCredentials: [encoded.replace(/=+$/, ''), password.replace(/=+$/, '')],
  }
}
