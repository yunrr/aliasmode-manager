import { getEventListeners } from 'node:events'
import type { IncomingMessage, RequestOptions as HttpOptions } from 'node:http'
import type { RequestOptions as HttpsOptions } from 'node:https'
import type { Socket, TcpNetConnectOpts } from 'node:net'
import { Duplex } from 'node:stream'
import type { ConnectionOptions, PeerCertificate, TLSSocket } from 'node:tls'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadSubscription, type SubscriptionProxy } from '../../../src/main/subscriptions/import.js'
import { safeError } from '../../../src/shared/contracts.js'

const io = vi.hoisted(() => ({
  resolve4: vi.fn<(hostname: string) => Promise<string[]>>(),
  resolve6: vi.fn<(hostname: string) => Promise<string[]>>(),
  cancelDns: vi.fn(),
  dial: vi.fn<(options: TcpNetConnectOpts) => Socket>(),
  secure: vi.fn<(options: ConnectionOptions) => TLSSocket>(),
  connectRequest: vi.fn<(options: HttpOptions) => void>(),
  originRequest: vi.fn<(options: HttpsOptions) => void>(),
}))
vi.mock('node:dns/promises', () => ({
  Resolver: class {
    resolve4 = io.resolve4
    resolve6 = io.resolve6
    cancel = io.cancelDns
  },
}))
vi.mock('node:net', async importOriginal => ({ ...await importOriginal<typeof import('node:net')>(), createConnection: io.dial }))
vi.mock('node:tls', async importOriginal => ({ ...await importOriginal<typeof import('node:tls')>(), connect: io.secure }))
// Use the production HTTP serializers/parsers, but never let them use a real socket,
// even if a regression omits the connection factory or selects an agent.
vi.mock('node:http', async importOriginal => {
  const actual = await importOriginal<typeof import('node:http')>()
  return { ...actual, request: (options: HttpOptions) => {
    io.connectRequest(options)
    if (!options.createConnection || options.agent !== undefined) throw new Error('Unexpected HTTP dial')
    return actual.request(options)
  } }
})
vi.mock('node:https', async importOriginal => {
  const actual = await importOriginal<typeof import('node:https')>()
  return { ...actual, request: (options: HttpsOptions, onResponse: (response: IncomingMessage) => void) => {
    io.originRequest(options)
    if (!options.createConnection || options.agent !== undefined) throw new Error('Unexpected HTTPS dial')
    return actual.request(options, onResponse)
  } }
})

const HOST = 'subscriptions.example.net'
const PATH = '/fixture?key=synthetic-only'
const URL = `https://${HOST}:9443${PATH}`
const V4 = '1.1.1.1'
const V6 = '2606:4700:4700::1111'
const HTTP = { protocol: 'http', port: 58_001 } as const
const SOCKS = { protocol: 'socks5', port: 58_002 } as const
const PROXY = { name: '合成节点', type: 'ss', server: 'node.example.test', port: 443, cipher: 'aes-128-gcm', password: 'fictional' }
const BODY = Buffer.from(`proxies: [${JSON.stringify(PROXY)}]\n`)
const CONNECTED = 'HTTP/1.1 200 Connection Established\r\n\r\n'
const OK = { ok: true, value: { proxies: [PROXY], groups: [] } }
const SUCCESS_V4 = [5, 0, 0, 1, 0, 0, 0, 0, 0, 0]

class MemorySocket extends Duplex {
  readonly writes: Buffer[] = []
  authorized = true
  alpnProtocol: string | false = 'http/1.1'
  _read() {}
  _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error) => void) {
    this.writes.push(Buffer.from(chunk))
    done()
  }
  setTimeout() { return this }
  setNoDelay() { return this }
  setKeepAlive() { return this }
  receive(chunk: Buffer | string | number[] | null) { this.push(Array.isArray(chunk) ? Buffer.from(chunk) : chunk) }
  get text() { return Buffer.concat(this.writes).toString() }
}

const allocated: MemorySocket[] = []
function fixture() {
  const tcp = new MemorySocket(), tls = new MemorySocket()
  allocated.push(tcp, tls)
  io.dial.mockReturnValueOnce(tcp as unknown as Socket)
  io.secure.mockReturnValueOnce(tls as unknown as TLSSocket)
  return { tcp, tls }
}

const turn = () => new Promise<void>(resolve => setImmediate(resolve))
const signal = () => new AbortController().signal
const failed = (code: Parameters<typeof safeError>[0]) => ({
  ok: false, error: safeError(code, 'subscription', '', code === 'SUBSCRIPTION_FETCH'),
})

async function tcpConnected(tcp: MemorySocket) {
  await turn()
  tcp.emit('connect')
  await turn()
}

async function readyForTls(tcp: MemorySocket) {
  await tcpConnected(tcp)
  tcp.receive(CONNECTED)
  await turn()
}

async function secureConnected(tls: MemorySocket) {
  tls.emit('secureConnect')
  await turn()
}

function response(tls: MemorySocket, body = BODY, status = '200 OK', extraHeaders = '') {
  tls.receive(Buffer.concat([
    Buffer.from(`HTTP/1.1 ${status}\r\nContent-Length: ${body.length}\r\n${extraHeaders}\r\n`), body,
  ]))
}

function certificate(subjectaltname: string): PeerCertificate {
  const name = { C: 'ZZ', ST: '', L: '', O: '', OU: '', CN: 'other.example.net' }
  return {
    ca: false, raw: Buffer.alloc(0), subject: name, issuer: name, subjectaltname,
    valid_from: 'Jan  1 00:00:00 2026 GMT', valid_to: 'Jan  1 00:00:00 2027 GMT',
    serialNumber: '01', fingerprint: '00', fingerprint256: '00', fingerprint512: '00',
  }
}

beforeEach(() => {
  vi.resetAllMocks()
  io.resolve4.mockResolvedValue([V4])
  io.resolve6.mockResolvedValue([V6])
})
afterEach(async () => {
  for (const socket of allocated.splice(0)) socket.destroy()
  await turn()
  vi.useRealTimers()
})

describe('production subscription loader, in-memory proxy and TLS sockets', () => {
  it('CONNECTs once to the pinned IPv4 and sends the original Host and query only after authenticated TLS', async () => {
    const { tcp, tls } = fixture()
    const lifetime = signal()
    const pending = loadSubscription(URL, lifetime, HTTP)
    await tcpConnected(tcp)
    expect(io.resolve4).toHaveBeenCalledExactlyOnceWith(`${HOST}.`)
    expect(io.resolve6).toHaveBeenCalledExactlyOnceWith(`${HOST}.`)
    expect(io.dial).toHaveBeenCalledExactlyOnceWith({ host: '127.0.0.1', family: 4, port: HTTP.port })
    expect(tcp.text).toBe(`CONNECT ${V4}:9443 HTTP/1.1\r\nHost: ${V4}:9443\r\nConnection: keep-alive\r\n\r\n`)
    tcp.receive(CONNECTED.slice(0, -3))
    await turn()
    expect(io.secure).not.toHaveBeenCalled()
    tcp.receive(CONNECTED.slice(-3))
    await turn()
    expect(io.secure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      socket: tcp, servername: HOST, rejectUnauthorized: true, minVersion: 'TLSv1.2', ALPNProtocols: ['http/1.1'],
    }))
    expect(io.originRequest).not.toHaveBeenCalled()
    expect(tls.writes).toHaveLength(0)
    expect(io.secure.mock.calls[0][0].checkServerIdentity?.(V4, certificate(`DNS:${HOST}`))).toBeUndefined()
    await secureConnected(tls)
    expect(tls.text).toContain(`GET ${PATH} HTTP/1.1\r\nHost: ${HOST}:9443\r\n`)
    expect(tcp.text).not.toContain(HOST)
    expect(tcp.text).not.toContain('synthetic-only')
    response(tls, gzipSync(BODY), '200 OK', 'Content-Encoding: gzip\r\n')
    expect(await pending).toEqual(OK)
    expect(tcp.destroyed).toBe(true)
    expect(tls.destroyed).toBe(true)
    expect(io.originRequest).toHaveBeenCalledOnce()
    expect(getEventListeners(lifetime, 'abort')).toHaveLength(0)
  })

  it('brackets a pinned IPv6 DNS answer only in CONNECT and uses the default HTTPS port', async () => {
    io.resolve4.mockResolvedValueOnce([])
    const { tcp, tls } = fixture()
    const pending = loadSubscription(`https://${HOST}${PATH}`, signal(), HTTP)
    await readyForTls(tcp)
    expect(tcp.text).toContain(`CONNECT [${V6}]:443 HTTP/1.1\r\nHost: [${V6}]:443\r\n`)
    await secureConnected(tls)
    expect(tls.text).toContain(`\r\nHost: ${HOST}\r\n`)
    response(tls)
    expect(await pending).toEqual(OK)
  })

  it.each([
    {
      url: URL, port: [0x24, 0xe3], out: [1, 1, 1, 1, 1], host: `${HOST}:9443`, sni: HOST, san: `DNS:${HOST}`,
      bound: SUCCESS_V4,
    },
    {
      url: `https://${V4}${PATH}`, port: [1, 0xbb], out: [1, 1, 1, 1, 1], host: V4, sni: '', san: `IP Address:${V4}`,
      bound: [5, 0, 0, 3, 3, 0x61, 0x62, 0x63, 0, 0],
    },
    {
      url: `https://[${V6}]${PATH}`, port: [1, 0xbb], host: `[${V6}]`, sni: '', san: `IP Address:${V6}`,
      out: [4, 0x26, 0x06, 0x47, 0, 0x47, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x11, 0x11],
      bound: [5, 0, 0, 4, ...Array<number>(18).fill(0)],
    },
  ])('SOCKS5 uses a numeric destination for $host and waits for fragmented replies', async ({ url, port, out, host, sni, san, bound }) => {
    const { tcp, tls } = fixture()
    const pending = loadSubscription(url, signal(), SOCKS)
    await tcpConnected(tcp)
    expect(io.dial).toHaveBeenCalledExactlyOnceWith({ host: '127.0.0.1', family: 4, port: SOCKS.port })
    expect(tcp.writes).toEqual([Buffer.of(5, 1, 0)])
    tcp.receive([5])
    await turn()
    expect(tcp.writes).toHaveLength(1)
    tcp.receive([0])
    await turn()
    expect(tcp.writes).toEqual([Buffer.of(5, 1, 0), Buffer.from([5, 1, 0, ...out, ...port])])
    tcp.receive(bound.slice(0, -1)) // BND.ADDR is metadata, not a target lookup.
    await turn()
    expect(io.secure).not.toHaveBeenCalled()
    tcp.receive(bound.slice(-1))
    await turn()
    expect(io.secure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ socket: tcp, servername: sni }))
    expect(io.secure.mock.calls[0][0].checkServerIdentity?.('127.0.0.1', certificate(san))).toBeUndefined()
    expect(io.secure.mock.calls[0][0].checkServerIdentity?.('127.0.0.1', certificate('DNS:other.example.net')))
      .toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' })
    expect(io.resolve4).toHaveBeenCalledTimes(sni ? 1 : 0)
    expect(io.resolve6).toHaveBeenCalledTimes(sni ? 1 : 0)
    expect(io.connectRequest).not.toHaveBeenCalled()
    await secureConnected(tls)
    expect(tls.text).toContain(`GET ${PATH} HTTP/1.1\r\nHost: ${host}\r\n`)
    response(tls)
    expect(await pending).toEqual(OK)
    expect(tcp.destroyed && tls.destroyed).toBe(true)
  })

  it.each([null, {}, 0, { ...HTTP, host: 'elsewhere' }, { ...HTTP, port: 0 }, { ...SOCKS, port: 65_536 },
    { ...SOCKS, port: 1.5 }, { ...HTTP, port: '58001' }, { ...HTTP, protocol: 'socks5h' }, { ...SOCKS, username: 'synthetic-only' },
  ])('rejects an invalid explicit proxy before DNS or a request (%j)', async proxy => {
    expect(await loadSubscription(URL, signal(), proxy as SubscriptionProxy)).toEqual(failed('SUBSCRIPTION_PROXY'))
    expect(io.resolve4).not.toHaveBeenCalled()
    expect(io.dial).not.toHaveBeenCalled()
    expect(io.originRequest).not.toHaveBeenCalled()
  })

  it('still refuses a local literal, a mixed public/private answer, and empty DNS before dialing the proxy', async () => {
    expect(await loadSubscription('https://127.0.0.1/', signal(), HTTP)).toEqual(failed('SUBSCRIPTION_URL'))
    io.resolve6.mockResolvedValueOnce(['::ffff:7f00:1'])
    expect(await loadSubscription(URL, signal(), SOCKS)).toEqual(failed('SUBSCRIPTION_URL'))
    io.resolve4.mockResolvedValueOnce([])
    io.resolve6.mockResolvedValueOnce([])
    expect(await loadSubscription(URL, signal(), SOCKS)).toEqual(failed('SUBSCRIPTION_FETCH'))
    expect(io.dial).not.toHaveBeenCalled()
    expect(io.originRequest).not.toHaveBeenCalled()
  })

  it.each([
    'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="synthetic-only"\r\n\r\n',
    'HTTP/1.1 302 Found\r\nLocation: https://other.example.net/\r\n\r\n',
    'HTTP/1.1 invalid status\r\n\r\n',
    `${CONNECTED}unexpected payload`,
    `HTTP/1.1 200 OK\r\nX-Fixture: ${'x'.repeat(8 * 1024)}\r\n\r\n`,
  ])('rejects unsuccessful/malformed or unbounded CONNECT responses without TLS or fallback (%#)', async reply => {
    const { tcp } = fixture()
    const pending = loadSubscription(URL, signal(), HTTP)
    await tcpConnected(tcp)
    tcp.receive(reply)
    expect(await pending).toEqual(failed('SUBSCRIPTION_PROXY'))
    expect(tcp.destroyed).toBe(true)
    expect(io.dial).toHaveBeenCalledOnce()
    expect(io.secure).not.toHaveBeenCalled()
    expect(io.originRequest).not.toHaveBeenCalled()
  })

  it.each([
    { method: [4, 0] }, { method: [5, 2] }, { method: [5, 255] }, { method: [5, 0, 0] },
    { reply: [5, 2, 0, 1] }, { reply: [4, 0, 0, 1] }, { reply: [5, 0, 1, 1] }, { reply: [5, 0, 0, 2] },
    { reply: [5, 0, 0, 3, 0] }, { reply: [...SUCCESS_V4, 42] }, { reply: SUCCESS_V4.slice(0, -1), eof: true },
  ])('fails closed on a bad, unsolicited or truncated SOCKS5 reply (%j)', async ({ method, reply, eof }) => {
    const { tcp } = fixture()
    const pending = loadSubscription(URL, signal(), SOCKS)
    await tcpConnected(tcp)
    tcp.receive(method ?? [5, 0])
    if (reply) { await turn(); tcp.receive(reply) }
    if (eof) tcp.receive(null)
    expect(await pending).toEqual(failed('SUBSCRIPTION_PROXY'))
    expect(tcp.destroyed).toBe(true)
    expect(io.dial).toHaveBeenCalledOnce()
    expect(io.secure).not.toHaveBeenCalled()
    expect(io.originRequest).not.toHaveBeenCalled()
  })

  it('redacts TCP failure and allows a fresh successful attempt without trying another address', async () => {
    const broken = fixture()
    // Leave no unused TLS result in the queue for a dial that never got that far.
    io.secure.mockReset()
    const attempt = loadSubscription(URL, signal(), HTTP)
    await turn()
    broken.tcp.destroy(new Error(`synthetic socket detail ${URL}`))
    expect(await attempt).toEqual(failed('SUBSCRIPTION_PROXY'))
    expect(io.dial).toHaveBeenCalledOnce()
    expect(io.originRequest).not.toHaveBeenCalled()
    const healthy = fixture()
    const retry = loadSubscription(URL, signal(), HTTP)
    await readyForTls(healthy.tcp)
    await secureConnected(healthy.tls)
    response(healthy.tls)
    expect(await retry).toEqual(OK)
    expect(io.dial).toHaveBeenCalledTimes(2)
  })

  it.each(['wrong identity', 'unauthorized', 'wrong ALPN'] as const)('never sends the GET for %s at the TLS boundary', async mode => {
    const { tcp, tls } = fixture()
    const pending = loadSubscription(URL, signal(), HTTP)
    await readyForTls(tcp)
    if (mode === 'wrong identity') {
      const error = io.secure.mock.calls[0][0].checkServerIdentity?.(V4, certificate(`DNS:other.example.net, IP Address:${V4}`))
      expect(error).toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' })
      tls.destroy(error)
    } else {
      if (mode === 'unauthorized') tls.authorized = false
      else tls.alpnProtocol = 'h2'
      await secureConnected(tls)
    }
    expect(await pending).toEqual(failed('SUBSCRIPTION_PROXY'))
    expect(tcp.destroyed && tls.destroyed).toBe(true)
    expect(io.originRequest).not.toHaveBeenCalled()
    expect(io.dial).toHaveBeenCalledOnce()
  })

  it.each(['TCP', 'CONNECT', 'SOCKS5', 'TLS', 'headers', 'body'] as const)('cancels in %s and closes the owned sockets with no fallback', async phase => {
    const { tcp, tls } = fixture()
    const lifetime = new AbortController()
    const pending = loadSubscription(URL, lifetime.signal, phase === 'SOCKS5' ? SOCKS : HTTP)
    if (phase === 'TCP') await turn()
    else if (phase === 'CONNECT' || phase === 'SOCKS5') {
      await tcpConnected(tcp)
      tcp.receive(phase === 'SOCKS5' ? [5] : CONNECTED.slice(0, -3))
      await turn()
    } else {
      await readyForTls(tcp)
      if (phase !== 'TLS') await secureConnected(tls)
      if (phase === 'body') {
        tls.receive('HTTP/1.1 200 OK\r\nContent-Length: 500\r\n\r\npartial')
        await turn()
      }
    }
    lifetime.abort(new Error(URL))
    expect(await pending).toEqual(failed('CANCELLED'))
    expect(tcp.destroyed).toBe(true)
    if (phase === 'TLS' || phase === 'headers' || phase === 'body') expect(tls.destroyed).toBe(true)
    tcp.emit('connect')
    tls.emit('secureConnect')
    await turn()
    expect(io.originRequest).toHaveBeenCalledTimes(phase === 'headers' || phase === 'body' ? 1 : 0)
    expect(io.dial).toHaveBeenCalledOnce()
    expect(getEventListeners(lifetime.signal, 'abort')).toHaveLength(0)
    expect(tcp.listenerCount('readable')).toBe(0)
  })

  it('spends one deadline across DNS, CONNECT, TLS and the body, then releases all sockets and timers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    io.resolve4.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve([V4]), 14_000)))
    const { tcp, tls } = fixture()
    const pending = loadSubscription(URL, signal(), HTTP)
    await vi.advanceTimersByTimeAsync(14_000)
    await tcpConnected(tcp)
    await vi.advanceTimersByTimeAsync(2_000)
    tcp.receive(CONNECTED)
    await turn()
    await vi.advanceTimersByTimeAsync(3_999)
    await secureConnected(tls)
    tls.receive('HTTP/1.1 200 OK\r\nContent-Length: 500\r\n\r\npartial')
    await turn()
    expect(io.originRequest).toHaveBeenCalledOnce()
    expect(tls.destroyed).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toEqual(failed('SUBSCRIPTION_FETCH'))
    expect(tcp.destroyed && tls.destroyed).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([HTTP, SOCKS])('uses the selected $protocol tunnel again for a provider with fresh pinned DNS and TLS', async proxy => {
    const main = fixture(), child = fixture()
    const providerHost = 'provider.example.net'
    const providerIp = '8.8.8.8'
    io.resolve4.mockResolvedValueOnce([V4]).mockResolvedValueOnce([providerIp])
    const pending = loadSubscription(URL, signal(), proxy)
    const establish = async ({ tcp, tls }: ReturnType<typeof fixture>) => {
      if (proxy.protocol === 'http') await readyForTls(tcp)
      else {
        await tcpConnected(tcp)
        tcp.receive([5, 0])
        await turn()
        tcp.receive(SUCCESS_V4)
        await turn()
      }
      await secureConnected(tls)
    }
    await establish(main)
    response(main.tls, Buffer.from(`proxy-providers:\n  remote: {type: http, url: 'https://${providerHost}/nested-nodes'}\n`))
    await turn()
    expect(io.dial.mock.calls.map(([options]) => options)).toEqual([
      { host: '127.0.0.1', family: 4, port: proxy.port }, { host: '127.0.0.1', family: 4, port: proxy.port },
    ])
    expect(main.tcp.destroyed && main.tls.destroyed).toBe(true)
    expect(io.originRequest).toHaveBeenCalledOnce()
    await establish(child)
    expect(io.resolve4.mock.calls.map(([host]) => host)).toEqual([`${HOST}.`, `${providerHost}.`])
    expect(io.resolve6.mock.calls.map(([host]) => host)).toEqual([`${HOST}.`, `${providerHost}.`])
    expect(io.secure).toHaveBeenLastCalledWith(expect.objectContaining({ servername: providerHost, rejectUnauthorized: true }))
    if (proxy.protocol === 'http') expect(child.tcp.text).toContain(`CONNECT ${providerIp}:443 HTTP/1.1\r\n`)
    else expect(child.tcp.writes).toEqual([Buffer.of(5, 1, 0), Buffer.of(5, 1, 0, 1, 8, 8, 8, 8, 1, 0xbb)])
    expect(child.tls.text).toContain(`GET /nested-nodes HTTP/1.1\r\nHost: ${providerHost}\r\n`)
    expect(child.tls.text).not.toContain('synthetic-only')
    response(child.tls)
    expect(await pending).toEqual(OK)
    expect(io.originRequest).toHaveBeenCalledTimes(2)
    expect(child.tcp.destroyed && child.tls.destroyed).toBe(true)
  })

  it.each(['redirect', 'limit'] as const)('preserves the same origin rejection for %s, with no new request', async mode => {
    const { tcp, tls } = fixture()
    const pending = loadSubscription(URL, signal(), HTTP)
    await readyForTls(tcp)
    await secureConnected(tls)
    if (mode === 'redirect') response(tls, Buffer.alloc(0), '302 Found', `Location: ${URL}\r\n`)
    else tls.receive(`HTTP/1.1 200 OK\r\nContent-Length: ${4 * 1024 * 1024 + 1}\r\n\r\n`)
    expect(await pending).toEqual(failed(mode === 'redirect' ? 'SUBSCRIPTION_FETCH' : 'SUBSCRIPTION_LIMIT'))
    expect(io.dial).toHaveBeenCalledOnce()
    expect(io.originRequest).toHaveBeenCalledOnce()
    expect(tcp.destroyed && tls.destroyed).toBe(true)
  })
})
