import { SubscriptionFailure } from './failure.js'

const MAX_OPTION_FIELDS = 64
const dangerousKeys = new Set(['__proto__', 'constructor', 'prototype'])
// These VMess options must be consumed as explicit booleans, even when empty.
const explicitBooleanKeys = new Set(['authenticatedlength', 'globalpadding'])
// Unconsumed connection settings are not metadata. Normalize separators for
// classification only; each conversion must explicitly understand its aliases.
const connectionKeys = new Set(`
  sni servername peer disablesni insecure allowinsecure allowinsecureciphers skipcertverify skipverify verifycert verifycertificate namecertverify
  security securitymode securitysettings tls tlsmode tlsversion tlsminversion tlsmaxversion tlsservername tlssettings alpn fp fingerprint clientfingerprint pin pinsha256 pinsha256sum
  pinnedpeercertificatechainsha256 pinnedpeercertificatepublickeysha256 verifypeercertinnames
  publickey privatekey cert certificate certfile cafile capath ca clientcert clientkey ech echconfig echforcequery
  reality realityopts realitysettings pbk sid shortid spx spiderx pqv mldsa65verify supportx25519mlkem768
  type net network transport transportmode transportsettings protocol encryption cipher flow host path authority servicename grpcservicename grpcmode headertype mode extra
  quicsecurity key quickey seed plugin pluginopts
  wsopts grpcopts httpopts h2opts headers wsheaders httpheaders method httpmethod grpcuseragent mux smux ed eh earlydata maxearlydata earlydataheadername
  v2rayhttpupgrade v2rayhttpupgradefastopen packetencoding packetaddr xudp
  auth authstr username password authpassword token uuid alterid mport ports porthop portrange hopinterval
  obfs obfsparam obfspassword protoparam protocolparam up down upmbps downmbps bandwidth congestioncontrol congestioncontroller
  detour dialerproxy proxy proxygroup outbound route routing rules interface interfacename routingmark
  ipversion udp udpport uot udprelaymode udpovertcp udpovertcpversion tfo tcpfastopen mptcp
  reducertt fastopen zerortthandshake heartbeat heartbeatinterval requesttimeout
  idlesessioncheckinterval idlesessiontimeout minidlesession paddingscheme maxudprelaypacketsize
`.trim().split(/\s+/))

export type InlineProxy = { type: string; server: string; port: number } & Record<string, unknown>
export type ConvertedLink = { proxy: InlineProxy; remark?: string; encodedCredentials?: string[] }
export type Security = 'none' | 'tls' | 'reality'

export function invalidLink(): never {
  throw new SubscriptionFailure('SUBSCRIPTION_FORMAT')
}

export function linkLimit(): never {
  throw new SubscriptionFailure('SUBSCRIPTION_LIMIT')
}

export function safeText(value: string): string {
  if (/[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value)) invalidLink()
  return value
}

export function decodeLinkComponent(raw: string): string {
  let value: string
  try {
    // These are URI components, not form data: a literal '+' is not a space.
    value = decodeURIComponent(raw)
  } catch {
    return invalidLink()
  }
  return safeText(value)
}

export function decodeLinkBase64(encoded: string): string {
  const match = /^([a-z0-9+/_-]+)(={0,2})$/i.exec(encoded)
  if (!match) return invalidLink()
  const [, data, padding] = match
  const alphabet = /[-_]/.test(data) ? 'base64url' : 'base64'
  if (data.length % 4 === 1 || (padding && encoded.length % 4 !== 0)) return invalidLink()
  const bytes = Buffer.from(data, alphabet)
  if (bytes.toString(alphabet).replace(/=+$/, '') !== data) return invalidLink()
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return invalidLink()
  }
}

function hexNibble(byte: number): number {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30
  const lower = byte | 0x20
  return lower >= 0x61 && lower <= 0x66 ? lower - 0x61 + 10 : -1
}

export function nameContainsCredential(name: string, credential: string, ignoreCase: boolean): boolean {
  const rawName = ignoreCase ? name.toLowerCase() : name
  const rawCredential = ignoreCase ? credential.toLowerCase() : credential
  if (rawName.includes(rawCredential)) return true
  if (!rawName.includes('%')) return false
  const label = Buffer.from(rawName, 'utf8')
  const target = Buffer.from(rawCredential, 'utf8')
  if (target.length > label.length) return false

  // Record escapes at independent offsets, never consuming a neighbor's bytes
  // or reinterpreting a '%' produced by an escape.
  const escapes = new Int16Array(label.length).fill(-1)
  let hasEscapes = false
  for (let offset = 0; offset + 2 < label.length; offset++) {
    if (label[offset] !== 0x25) continue
    const high = hexNibble(label[offset + 1])
    const low = hexNibble(label[offset + 2])
    if (high < 0 || low < 0) continue
    const byte = (high << 4) | low
    escapes[offset] = ignoreCase && byte >= 0x41 && byte <= 0x5a ? byte + 0x20 : byte
    hasEscapes = true
  }
  if (!hasEscapes) return false

  // Every offset matches the empty suffix. Extend that suffix backwards,
  // keeping both literal and %HH transitions; ascending offsets leave their
  // successor states untouched. O(label * target) time, O(label) space.
  const matchedSuffix = new Uint32Array(label.length + 1)
  let first = 0
  let last = label.length
  for (let length = 0; length < target.length; length++) {
    const byte = target[target.length - length - 1]
    let nextFirst = 0
    let nextLast = -1
    for (let offset = Math.max(0, first - 3); offset < last; offset++) {
      if ((label[offset] === byte && matchedSuffix[offset + 1] === length) ||
        (escapes[offset] === byte && matchedSuffix[offset + 3] === length)) {
        matchedSuffix[offset] = length + 1
        if (nextLast === -1) nextFirst = offset
        nextLast = offset
      }
    }
    if (nextLast === -1) return false
    first = nextFirst
    last = nextLast
  }
  return true
}

export class LinkOptions {
  private readonly fields = new Map<string, unknown>()

  constructor(entries: Iterable<readonly [string, unknown]>) {
    for (const [spelling, value] of entries) {
      if (this.fields.size === MAX_OPTION_FIELDS) linkLimit()
      const key = spelling.toLowerCase()
      if (!/^[a-z0-9._-]{1,64}$/i.test(spelling) || key.split('.').some(part => dangerousKeys.has(part)) || this.fields.has(key)) invalidLink()
      this.fields.set(key, value)
    }
  }

  static query(query: string): LinkOptions {
    if (!query) return new LinkOptions([])
    const pairs = query.split('&', MAX_OPTION_FIELDS + 1)
    if (pairs.length > MAX_OPTION_FIELDS) linkLimit()
    return new LinkOptions(pairs.filter(Boolean).map((pair): [string, string] => {
      const equals = pair.indexOf('=')
      // Some producers use bare metadata flags: treat them as present/true,
      // so an unrecognized connection flag (e.g. "tls-version") still fails.
      return equals < 0 ? [decodeLinkComponent(pair), 'true'] : [decodeLinkComponent(pair.slice(0, equals)), decodeLinkComponent(pair.slice(equals + 1))]
    }))
  }

  take(...aliases: string[]): string | undefined {
    let chosen: string | undefined
    for (const name of aliases) {
      if (!this.fields.has(name)) continue
      const raw = this.fields.get(name)
      this.fields.delete(name)
      if (raw === '') continue // Empty template placeholders do not set an option.
      if (typeof raw !== 'string' && typeof raw !== 'boolean' && !(typeof raw === 'number' && Number.isFinite(raw))) return invalidLink()
      const text = safeText(String(raw))
      if (chosen !== undefined && chosen !== text) invalidLink()
      chosen = text
    }
    return chosen
  }

  boolean(aliases: readonly string[], { allowEmpty = false } = {}): boolean | undefined {
    let chosen: boolean | undefined
    for (const alias of aliases) {
      if (!allowEmpty && this.fields.get(alias) === '') invalidLink()
      const next = linkBoolean(this.take(alias))
      if (next === undefined) continue
      if (chosen !== undefined && chosen !== next) invalidLink()
      chosen = next
    }
    return chosen
  }

  finish(strict = false): void {
    for (const [key, value] of this.fields) {
      const normalized = key.replace(/[._-]/g, '')
      if (strict || explicitBooleanKeys.has(normalized)) invalidLink()
      if (value === '' || (value === 'none' && (key === 'headertype' || key === 'quicsecurity'))) continue
      if (connectionKeys.has(normalized) ||
        /^(?:tls|reality|security|transport|grpc|quic|ws|ech|cert|certificate|auth)[._-]/.test(key)) invalidLink()
    }
  }
}

export function linkBoolean(value: string | undefined): boolean | undefined {
  switch (value?.toLowerCase()) {
    case 'true': case '1': return true
    case 'false': case '0': return false
    case undefined: return undefined
    default: return invalidLink()
  }
}

export function linkInteger(value: string, min: number, max: number): number {
  const number = Number(value)
  if (!/^(?:0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max) return invalidLink()
  return number
}

export function nonEmpty(value: string | undefined): string {
  if (!value?.trim()) return invalidLink()
  return safeText(value)
}

export function uuidValue(value: string): string {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)) return invalidLink()
  return value.toLowerCase()
}

export function addressParts(body: string): { user?: string; address: string } {
  const authority = body.endsWith('/') ? body.slice(0, -1) : body
  const at = authority.indexOf('@')
  if (at === -1) return { address: authority }
  if (at === 0 || at !== authority.lastIndexOf('@')) return invalidLink()
  return { user: authority.slice(0, at), address: authority.slice(at + 1) }
}

export function singleCredential(user: string | undefined): string {
  if (!user || user.includes('/')) return invalidLink()
  return nonEmpty(decodeLinkComponent(user))
}

export function credentialPair(user: string | undefined): { username: string; password: string } {
  const colon = user?.indexOf(':') ?? -1
  if (!user || colon < 1 || user.includes('/')) return invalidLink()
  return { username: nonEmpty(decodeLinkComponent(user.slice(0, colon))), password: nonEmpty(decodeLinkComponent(user.slice(colon + 1))) }
}

export function splitEndpoint(value: string): { server: string; portText?: string } {
  const parts = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([^:\s/?#]+))?$/i.exec(value)
  if (!parts) return invalidLink()
  const [, host, portText] = parts
  const literalV6 = host.startsWith('[')
  const bareHost = host.replace(/\.$/, '')
  if (!literalV6 && (bareHost.length > 253 || !bareHost.split('.').every(
    label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label),
  ))) invalidLink()
  let normalized: string
  try {
    // Do not accept WHATWG URL's repairs of malformed/ambiguous IPv4 spellings.
    normalized = new URL(`http://${host}`).hostname
  } catch {
    return invalidLink()
  }
  if (!literalV6 && normalized !== host.toLowerCase()) invalidLink()
  return { server: literalV6 ? normalized.slice(1, -1) : host, portText }
}

export function endpoint(value: string, defaultPort?: number): { server: string; port: number } {
  const { server, portText } = splitEndpoint(value)
  if (portText !== undefined) return { server, port: linkInteger(portText, 1, 65_535) }
  if (defaultPort === undefined) return invalidLink()
  return { server, port: defaultPort }
}

export function hostHeader(value: string): string {
  const { portText } = splitEndpoint(value)
  if (portText !== undefined) linkInteger(portText, 1, 65_535)
  return value
}

export function transportPath(value: string): string {
  if (!value.startsWith('/') || value.startsWith('//') || /[\s\\#]|%(?![\da-f]{2})/iu.test(value)) return invalidLink()
  return value
}

export function readSecurity(options: LinkOptions, fallback: Security): Security {
  const security = options.take('security')?.toLowerCase()
  const tls = options.take('tls')?.toLowerCase()
  const tlsMode: Security | undefined = tls === undefined ? undefined
    : tls === 'tls' || tls === 'reality' || tls === 'none' ? tls : linkBoolean(tls) ? 'tls' : 'none'
  if (security !== undefined && security !== 'none' && security !== 'tls' && security !== 'reality') return invalidLink()
  if (security !== undefined && tlsMode !== undefined && security !== tlsMode) return invalidLink()
  return security ?? tlsMode ?? fallback
}

const clientFingerprints = new Set('chrome firefox safari ios android edge 360 qq random randomized'.split(' '))

export function tlsOptions(options: LinkOptions, security: Security, nameKey: 'sni' | 'servername', supportsClientFingerprint = true): Record<string, unknown> {
  const name = options.take('sni', 'servername', 'server-name', 'server_name', 'peer')
  const pin = options.take('pinsha256', 'pin-sha256', 'pin_sha256', 'fingerprint')
  const alpnText = options.take('alpn')
  const fp = supportsClientFingerprint ? options.take('fp', 'client-fingerprint', 'client_fingerprint', 'clientfingerprint')?.toLowerCase() : undefined
  const insecure = options.boolean([
    'insecure', 'allowinsecure', 'allow-insecure', 'allow_insecure', 'skipcertverify', 'skip-cert-verify', 'skip_cert_verify',
  ], { allowEmpty: true }) ?? false
  if (security === 'none') {
    if (name || pin || fp || alpnText || insecure) invalidLink()
    return {}
  }
  const { server, portText } = name === undefined ? {} : splitEndpoint(name)
  if (portText !== undefined || (fp && !clientFingerprints.has(fp)) ||
    (pin && (security === 'reality' || !/^(?:[0-9a-f]{64}|[0-9a-f]{2}(?::[0-9a-f]{2}){31})$/i.test(pin)))) invalidLink()
  const alpn = alpnText?.split(',').map(item => item.trim())
  if (alpn && !alpn.every(item => /^[\x21-\x2b\x2d-\x7e]{1,255}$/.test(item))) invalidLink()
  return {
    'skip-cert-verify': insecure,
    ...(server ? { [nameKey]: server } : {}),
    ...(pin ? { fingerprint: pin.replaceAll(':', '').toLowerCase() } : {}),
    ...(fp ? { 'client-fingerprint': fp } : {}),
    ...(alpn ? { alpn } : {}),
  }
}

export function udpOption(options: LinkOptions, defaultValue?: boolean): Record<string, boolean> {
  const udp = linkBoolean(options.take('udp')) ?? defaultValue
  return udp === undefined ? {} : { udp }
}
