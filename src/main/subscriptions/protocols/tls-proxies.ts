import { firstHysteriaPort } from '../../standalone/hysteria-ports.js'
import {
  addressParts, credentialPair, endpoint, invalidLink, linkBoolean, linkInteger, nonEmpty,
  readSecurity, singleCredential, splitEndpoint, tlsOptions, udpOption, uuidValue, type ConvertedLink, type LinkOptions,
} from '../share-link-options.js'

function fixedTls(options: LinkOptions, clientFingerprint = false): Record<string, unknown> {
  if (readSecurity(options, 'tls') !== 'tls') return invalidLink()
  return tlsOptions(options, 'tls', 'sni', clientFingerprint)
}

function fixedTransport(options: LinkOptions, ...allowed: string[]): void {
  const transport = options.take('type', 'network', 'transport', 'protocol')?.toLowerCase()
  if (transport && !allowed.includes(transport)) invalidLink()
}

function bandwidth(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const speed = /^([0-9]{1,9}(?:\.[0-9]{1,3})?)(?: ?([kmgt]?bps))?$/i.exec(value)
  if (!speed || Number(speed[1]) <= 0) return invalidLink()
  return `${speed[1]} ${speed[2] ?? 'Mbps'}`
}

function bandwidthOptions(options: LinkOptions) {
  const up = bandwidth(options.take('up', 'upmbps', 'up-mbps', 'up_mbps'))
  const down = bandwidth(options.take('down', 'downmbps', 'down-mbps', 'down_mbps'))
  return { up, down }
}

export function hysteria2(body: string, options: LinkOptions): ConvertedLink {
  const { address, user } = addressParts(body)
  const { server, portText } = splitEndpoint(address)
  const authorityList = portText && /[-,]/.test(portText) ? portText : undefined
  const explicitList = options.take('mport', 'ports')
  if (authorityList && explicitList && authorityList !== explicitList) return invalidLink()
  const ports = authorityList ?? explicitList
  const firstPort = ports === undefined ? undefined : firstHysteriaPort(ports)
  if (ports !== undefined && firstPort === undefined) return invalidLink()
  // In the standard Hysteria2 URI the authority may itself be the hopping
  // list. A client-specific mport does not override an explicit base port.
  const port = authorityList ? firstPort ?? invalidLink() : portText ? linkInteger(portText, 1, 65_535) : 443
  const auth = user === undefined ? undefined : singleCredential(user)
  const queryAuth = options.take('auth', 'password')
  if (auth && queryAuth && auth !== queryAuth) return invalidLink()
  const password = nonEmpty(auth ?? queryAuth)
  const obfs = options.take('obfs')?.toLowerCase()
  const obfsPassword = options.take('obfs-password', 'obfs_password', 'obfspassword')
  if (obfs === 'salamander' ? !obfsPassword?.trim() : (obfs !== undefined && obfs !== 'none') || obfsPassword !== undefined) return invalidLink()
  fixedTransport(options, 'udp', 'quic')
  const { up, down } = bandwidthOptions(options)
  return { proxy: {
    type: 'hysteria2', server, port, password, ...fixedTls(options), ...udpOption(options),
    ...(ports ? { ports } : {}), ...(obfs === 'salamander' ? { obfs, 'obfs-password': obfsPassword } : {}),
    ...(up ? { up } : {}), ...(down ? { down } : {}),
  } }
}

export function hysteria(body: string, options: LinkOptions): ConvertedLink {
  const { address, user } = addressParts(body)
  const auth = user === undefined ? undefined : singleCredential(user)
  const queryAuth = options.take('auth', 'auth-str')
  if (auth && queryAuth && auth !== queryAuth) return invalidLink()
  const authString = auth ?? queryAuth
  const protocol = options.take('protocol')?.toLowerCase() ?? 'udp'
  if (!['udp', 'wechat-video', 'faketcp'].includes(protocol)) return invalidLink()
  const { up, down } = bandwidthOptions(options)
  if (!up || !down) return invalidLink()
  const obfs = options.take('obfs')
  return { proxy: {
    type: 'hysteria', ...endpoint(address, 443), protocol, up, down, ...fixedTls(options), ...udpOption(options),
    ...(authString ? { 'auth-str': authString } : {}), ...(obfs ? { obfs } : {}),
  } }
}

export function tuic(body: string, options: LinkOptions): ConvertedLink {
  const { address, user } = addressParts(body)
  const { username, password } = credentialPair(user)
  const version = options.take('version')
  if (version && version !== '5') return invalidLink()
  fixedTransport(options, 'udp', 'quic')
  const congestion = options.take('congestion-control', 'congestion_control', 'congestion-controller', 'congestion_controller', 'congestioncontroller')?.toLowerCase()
  const relay = options.take('udp-relay-mode', 'udp_relay_mode', 'udprelaymode')?.toLowerCase()
  if ((congestion && !['cubic', 'new_reno', 'bbr'].includes(congestion)) || (relay && !['native', 'quic'].includes(relay))) return invalidLink()
  const disableSni = linkBoolean(options.take('disable-sni', 'disable_sni', 'disablesni'))
  const reduceRtt = linkBoolean(options.take('reduce-rtt', 'reduce_rtt', 'reducertt', 'zero-rtt-handshake', 'zero_rtt_handshake'))
  const heartbeat = options.take('heartbeat-interval', 'heartbeat_interval', 'heartbeatinterval', 'heartbeat')
  return { proxy: {
    type: 'tuic', ...endpoint(address, 443), uuid: uuidValue(username), password, ...fixedTls(options), ...udpOption(options),
    ...(congestion ? { 'congestion-controller': congestion } : {}), ...(relay ? { 'udp-relay-mode': relay } : {}),
    ...(disableSni === undefined ? {} : { 'disable-sni': disableSni }), ...(reduceRtt === undefined ? {} : { 'reduce-rtt': reduceRtt }),
    ...(heartbeat === undefined ? {} : { 'heartbeat-interval': linkInteger(heartbeat, 1, 2_147_483_647) }),
  } }
}

export function anytls(body: string, options: LinkOptions): ConvertedLink {
  const { address, user } = addressParts(body)
  fixedTransport(options, 'tcp', 'raw')
  const check = options.take('idle-session-check-interval', 'idlesessioncheckinterval', 'idle_session_check_interval')
  const timeout = options.take('idle-session-timeout', 'idlesessiontimeout', 'idle_session_timeout')
  const idle = options.take('min-idle-session', 'minidlesession', 'min_idle_session')
  return { proxy: {
    type: 'anytls', ...endpoint(address, 443), password: singleCredential(user), ...fixedTls(options, true), ...udpOption(options),
    ...(check === undefined ? {} : { 'idle-session-check-interval': linkInteger(check, 1, 2_147_483_647) }),
    ...(timeout === undefined ? {} : { 'idle-session-timeout': linkInteger(timeout, 1, 2_147_483_647) }),
    ...(idle === undefined ? {} : { 'min-idle-session': linkInteger(idle, 0, 65_535) }),
  } }
}

export function conventionalProxy(body: string, options: LinkOptions, scheme: string): ConvertedLink {
  const { address, user } = addressParts(body)
  const socks = scheme === 'socks5' || scheme === 'socks5h'
  const https = scheme === 'https' || scheme === 'https-proxy'
  const ordinaryScheme = scheme === 'http' || scheme === 'https'
  // A web URL must never become an outbound by virtue of a port or fragment.
  // Standard schemes require explicit proxy credentials AND a port; the
  // -proxy schemes are unambiguous and also allow unauthenticated proxies.
  if (ordinaryScheme && user === undefined) return invalidLink()
  const host = endpoint(address, ordinaryScheme ? undefined : socks ? 1080 : https ? 443 : 80)
  const security = readSecurity(options, https ? 'tls' : 'none')
  if (security === 'reality' || (!socks && security !== (https ? 'tls' : 'none'))) return invalidLink()
  fixedTransport(options, 'tcp', 'raw')
  return { proxy: {
    type: socks ? 'socks5' : 'http', ...host, ...(user === undefined ? {} : credentialPair(user)),
    ...(security === 'tls' ? { tls: true } : {}), ...tlsOptions(options, security, 'sni', false),
    ...(socks ? udpOption(options) : {}),
  } }
}
