import type { LookupAddress } from 'node:dns'
import { once } from 'node:events'
import { request as httpRequest } from 'node:http'
import { createConnection as connectTcp, type Socket } from 'node:net'
import { connect as connectTls, type ConnectionOptions, type TLSSocket } from 'node:tls'
import { z } from 'zod'
import { PortSchema } from '../../shared/contracts.js'
import { SubscriptionFailure } from './failure.js'

const LOOPBACK = '127.0.0.1'
const MAX_CONNECT_HEADER_BYTES = 8 * 1024
const ProxySchema = z.strictObject({ protocol: z.enum(['http', 'socks5']), port: PortSchema })
export type SubscriptionProxy = z.infer<typeof ProxySchema>

type Origin = {
  pinned: LookupAddress
  port: number
  tls: Required<Pick<ConnectionOptions, 'servername' | 'checkServerIdentity'>> & { rejectUnauthorized: true }
}

const proxyFailure = () => new SubscriptionFailure('SUBSCRIPTION_PROXY')

export function parseSubscriptionProxy(input: SubscriptionProxy): SubscriptionProxy {
  const result = ProxySchema.safeParse(input)
  if (!result.success) throw proxyFailure()
  return result.data
}

function httpConnect(socket: Socket, proxyPort: number, { pinned, port }: Origin, signal: AbortSignal): Promise<void> {
  const authority = `${pinned.family === 6 ? `[${pinned.address}]` : pinned.address}:${port}`
  return new Promise((resolve, reject) => {
    const fail = () => reject(proxyFailure())
    const request = httpRequest({
      hostname: LOOPBACK, port: proxyPort, method: 'CONNECT', path: authority, signal,
      // Bypass all agents, including any global environment-proxy agent.
      createConnection: () => socket,
      headers: { Host: authority, Connection: 'keep-alive' },
      maxHeaderSize: MAX_CONNECT_HEADER_BYTES, insecureHTTPParser: false,
    })
    request.on('error', fail)
    request.once('close', fail)
    request.once('response', response => { response.destroy(); request.destroy(); fail() })
    request.once('connect', (response, assigned, head) => {
      if (assigned !== socket) { assigned.destroy(); fail(); return }
      const status = response.statusCode ?? 0
      // The origin cannot send TLS bytes before our ClientHello.
      if (status < 200 || status >= 300 || head.length !== 0) fail()
      else resolve()
    })
    request.end()
  })
}

function readExact(socket: Socket, size: number, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    function cleanup() {
      socket.off('readable', read)
      socket.off('end', fail)
      signal.removeEventListener('abort', fail)
    }
    function fail() { cleanup(); reject(proxyFailure()) }
    function read() {
      const bytes: Buffer | null = socket.read(size)
      if (!bytes) return
      cleanup()
      if (bytes.length === size) resolve(bytes)
      else reject(proxyFailure())
    }
    socket.on('readable', read)
    socket.once('end', fail)
    signal.addEventListener('abort', fail, { once: true })
    if (socket.destroyed || socket.readableEnded || signal.aborted) fail()
    else read()
  })
}

function socksAddress({ address, family }: LookupAddress): Buffer {
  if (family === 4) return Buffer.from([1, ...address.split('.').map(Number)])
  // The public address gate already vetted the IP. URL gives compressed hex
  // groups even when a valid IPv6 answer uses a dotted-decimal suffix.
  const [left, right] = new URL(`https://[${address}]`).hostname.slice(1, -1).split('::')
  const before = left ? left.split(':') : []
  const after = right ? right.split(':') : []
  const words = right === undefined ? before : [...before, ...Array<string>(8 - before.length - after.length).fill('0'), ...after]
  const bytes = Buffer.alloc(17)
  bytes[0] = 4
  words.forEach((word, index) => bytes.writeUInt16BE(Number.parseInt(word, 16), 1 + index * 2))
  return bytes
}

async function socksConnect(socket: Socket, { pinned, port }: Origin, signal: AbortSignal, checkpoint: () => void) {
  socket.write(Buffer.of(5, 1, 0)) // SOCKS5, one method offered: no authentication.
  const method = await readExact(socket, 2, signal)
  if (method[0] !== 5 || method[1] !== 0 || socket.readableLength !== 0) throw proxyFailure()

  const destinationPort = Buffer.alloc(2)
  destinationPort.writeUInt16BE(port)
  checkpoint()
  socket.write(Buffer.concat([Buffer.of(5, 1, 0), socksAddress(pinned), destinationPort]))
  const [version, reply, reserved, boundType] = await readExact(socket, 4, signal)
  if (version !== 5 || reply !== 0 || reserved !== 0) throw proxyFailure()
  // BND.ADDR is reply metadata, never the destination of another connection.
  let boundLength: number
  if (boundType === 1) boundLength = 4
  else if (boundType === 4) boundLength = 16
  else if (boundType === 3) [boundLength] = await readExact(socket, 1, signal)
  else throw proxyFailure()
  if (!boundLength) throw proxyFailure()
  await readExact(socket, boundLength + 2, signal)
}

function watchSocket(socket: Socket, lost: AbortController) {
  const fail = () => lost.abort()
  socket.on('error', fail)
  socket.once('close', () => { socket.off('error', fail); fail() })
}

export async function openSubscriptionProxy(proxy: SubscriptionProxy, origin: Origin, signal: AbortSignal, checkpoint: () => void) {
  let raw: Socket | undefined
  let encrypted: TLSSocket | undefined
  const close = () => { encrypted?.destroy(); raw?.destroy() }
  const lost = new AbortController()
  const active = AbortSignal.any([signal, lost.signal])
  const check = () => { checkpoint(); active.throwIfAborted() }
  try {
    check()
    raw = connectTcp({ host: LOOPBACK, family: 4, port: proxy.port })
    watchSocket(raw, lost)
    await once(raw, 'connect', { signal: active })
    check()
    if (proxy.protocol === 'http') await httpConnect(raw, proxy.port, origin, active)
    else await socksConnect(raw, origin, active, check)

    check()
    if (raw.readableLength !== 0 || raw.readableEnded || raw.destroyed) throw proxyFailure()
    encrypted = connectTls({ ...origin.tls, socket: raw, ALPNProtocols: ['http/1.1'], minVersion: 'TLSv1.2' })
    watchSocket(encrypted, lost)
    await once(encrypted, 'secureConnect', { signal: active })
    check()
    if (!encrypted.authorized || (encrypted.alpnProtocol && encrypted.alpnProtocol !== 'http/1.1')) throw proxyFailure()
    return { socket: encrypted, close }
  } catch {
    close()
    throw proxyFailure()
  }
}
