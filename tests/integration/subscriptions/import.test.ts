import { EventEmitter } from 'node:events'
import { Agent, globalAgent } from 'node:https'
import { PassThrough, Readable } from 'node:stream'
import type { DetailedPeerCertificate } from 'node:tls'
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSubscriptionLoader } from '../../../src/main/subscriptions/import.js'
import { safeError } from '../../../src/shared/contracts.js'

const URL = 'https://subscriptions.example.net:9443/fixture?key=synthetic-only'
const PUBLIC = { address: '1.1.1.1', family: 4 }
const PUBLIC_V6 = { address: '2606:4700:4700::1111', family: 6 }
const PROXY = { name: '合成节点', type: 'ss', server: 'node.example.test', port: 443, cipher: 'aes-128-gcm', password: 'fictional' }
const YAML = `proxies: [${JSON.stringify(PROXY)}]\nproxy-groups: [{name: Fixed, type: select, proxies: [合成节点]}]\n`
const MAX_BYTES = 4 * 1024 * 1024
const PROVIDER = 'https://nodes.example.net/provider?key=child-fixture'
const OTHER_PROVIDER = 'https://more.example.net/provider'
const PROVIDER_YAML = 'proxies: [{name: 远程节点, type: socks5, server: node.example.net, port: 1080}]\nproxy-groups: [{name: Remote, type: select, proxies: [远程节点]}]\n'

function providers(...urls: string[]): string {
  return 'proxy-providers:\n' + urls.map((url, index) =>
    `  remote-${index}: {type: http, url: ${JSON.stringify(url)}, path: ./fixture-${index}.yaml}\n`,
  ).join('')
}

type Transport = Parameters<typeof createSubscriptionLoader>[0]
type Response = Parameters<Parameters<Transport['request']>[1]>[0]

function certificateWithSan(subjectaltname: string): DetailedPeerCertificate {
  const name = { C: 'ZZ', ST: '', L: '', O: '', OU: '', CN: 'fixture.example.net' }
  const certificate: DetailedPeerCertificate = {
    ca: false,
    raw: Buffer.alloc(0),
    subject: name,
    issuer: name,
    subjectaltname,
    valid_from: 'Jan  1 00:00:00 2026 GMT',
    valid_to: 'Jan  1 00:00:00 2027 GMT',
    serialNumber: '01',
    fingerprint: '00',
    fingerprint256: '00',
    fingerprint512: '00',
    get issuerCertificate() { return certificate },
  }
  return certificate
}

function response(chunks = [Buffer.from(YAML)], fields?: Partial<Pick<Response, 'statusCode' | 'headers' | 'complete'>>): Response {
  const headers = { ...fields?.headers }
  if (headers['content-length'] === undefined && headers['transfer-encoding'] === undefined) {
    headers['transfer-encoding'] = 'chunked'
  }
  return Object.assign(Readable.from(chunks), { statusCode: 200, complete: true, ...fields, headers })
}

class Request extends EventEmitter {
  end: () => void
  destroy = vi.fn(() => {})
  constructor(end: () => void) {
    super()
    this.end = end
  }
}

function harness(getResponse: () => Response | undefined = response) {
  const requests: Request[] = []
  const resolve = vi.fn<Transport['resolve']>().mockResolvedValue([PUBLIC, PUBLIC_V6])
  const request = vi.fn<Transport['request']>((_options, respond) => {
    const req = new Request(() => {
      const incoming = getResponse()
      if (incoming) respond(incoming)
    })
    requests.push(req)
    return req
  })
  return { resolve, request, requests, load: createSubscriptionLoader({ resolve, request }) }
}

function failure(code: Parameters<typeof safeError>[0]) {
  return { ok: false, error: safeError(code, 'subscription', '', code === 'SUBSCRIPTION_FETCH') }
}

const signal = () => new AbortController().signal

afterEach(() => vi.useRealTimers())

describe('subscription loader with injected DNS and HTTPS only', () => {
  it('pins the connection to a vetted address with original authority and certificate identity', async () => {
    const h = harness()
    expect(await h.load(URL, signal())).toEqual({ ok: true, value: {
      proxies: [PROXY], groups: [{ name: 'Fixed', type: 'select', proxies: ['合成节点'] }],
    } })
    expect(h.resolve).toHaveBeenCalledExactlyOnceWith('subscriptions.example.net', expect.any(AbortSignal))
    expect(h.request).toHaveBeenCalledTimes(1)
    const options = h.request.mock.calls[0][0]
    expect(options).toMatchObject({
      protocol: 'https:', hostname: PUBLIC.address, family: 4, port: '9443', method: 'GET',
      path: '/fixture?key=synthetic-only', servername: 'subscriptions.example.net', rejectUnauthorized: true,
    })
    expect(options.headers).toEqual({
      Host: 'subscriptions.example.net:9443', 'User-Agent': 'mihomo/1.19.35', 'Accept-Encoding': 'gzip, deflate, br, identity',
    })
    expect(options.agent).toBeInstanceOf(Agent)
    expect(options.agent).not.toBe(globalAgent)
    const matching = certificateWithSan('DNS:subscriptions.example.net')
    const mismatching = certificateWithSan('DNS:elsewhere.example.net, IP Address:1.1.1.1')
    expect(options.checkServerIdentity?.(PUBLIC.address, matching)).toBeUndefined()
    expect(options.checkServerIdentity?.(PUBLIC.address, mismatching)).toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' })
    expect(h.requests[0].destroy).toHaveBeenCalledOnce()
    expect((await h.load(URL, signal())).ok).toBe(true)
    expect(h.request.mock.calls[1][0].agent).not.toBe(options.agent)
  })

  it.each([PUBLIC, PUBLIC_V6])('pins a literal of family $family without requesting DNS', async ({ address, family }) => {
    const h = harness()
    const host = family === 6 ? `[${address}]` : address
    expect((await h.load(`https://${host}/fixture`, signal())).ok).toBe(true)
    expect(h.resolve).not.toHaveBeenCalled()
    const options = h.request.mock.calls[0][0]
    expect(options).toMatchObject({ hostname: address, family, servername: '', headers: { Host: host } })
    expect(options.checkServerIdentity?.('ignored', certificateWithSan(`IP Address:${address}`))).toBeUndefined()
    expect(options.checkServerIdentity?.('ignored', certificateWithSan('DNS:localhost'))).toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' })
  })

  it('makes no request after malformed URL, empty DNS or a mixed public/private DNS answer', async () => {
    const h = harness()
    expect(await h.load('https://@subscriptions.example.net/', signal())).toEqual(failure('SUBSCRIPTION_URL'))
    expect(h.resolve).not.toHaveBeenCalled()
    h.resolve.mockResolvedValueOnce([])
    expect(await h.load(URL, signal())).toEqual(failure('SUBSCRIPTION_FETCH'))
    h.resolve.mockResolvedValueOnce([PUBLIC, { address: '::ffff:7f00:1', family: 6 }])
    expect(await h.load(URL, signal())).toEqual(failure('SUBSCRIPTION_URL'))
    expect(h.request).not.toHaveBeenCalled()
  })

  it('returns only fixed error details for DNS and request failures and permits a fresh retry', async () => {
    const h = harness()
    h.resolve.mockRejectedValueOnce(new Error(`simulated DNS failure for ${URL}`))
    expect(await h.load(URL, signal())).toEqual(failure('SUBSCRIPTION_FETCH'))
    h.request.mockImplementationOnce(() => { throw new Error(`simulated TLS error for ${URL}`) })
    expect(await h.load(URL, signal())).toEqual(failure('SUBSCRIPTION_FETCH'))
    expect((await h.load(URL, signal())).ok).toBe(true)
  })

  it.each([206, 301, 302, 307, 400, 503])('rejects HTTP %i with no redirect or fallback', async (statusCode) => {
    const body = response(undefined, { statusCode, headers: { location: URL } })
    const h = harness(() => body)
    expect(await h.load(URL, signal())).toEqual(failure('SUBSCRIPTION_FETCH'))
    expect(h.request).toHaveBeenCalledOnce()
    expect(body.destroyed).toBe(true)
  })

  it('returns only valid numeric fields from Subscription-Userinfo', async () => {
    const h = harness(() => response(undefined, { headers: {
      'subscription-userinfo': 'Subscription-Userinfo: upload=0; download=4096; total=9007199254740992; expire=1780000000; url=synthetic-only',
      'x-fixture': 'synthetic-only',
    } }))
    expect(await h.load(URL, signal())).toEqual({ ok: true, value: {
      proxies: [PROXY], groups: [{ name: 'Fixed', type: 'select', proxies: ['合成节点'] }],
      usage: { upload: 0, download: 4096, expire: 1780000000 },
    } })
  })

  it('ignores invalid or repeated usage fields and accepts the prefixed header name', async () => {
    const bodies = [
      response(undefined, { headers: {
        'subscription-userinfo': 'upload=-1; DOWNLOAD=1; download=2; total=2e9; expire=1.5',
        'x-subscription-userinfo': 'upload=42',
      } }),
      response(undefined, { headers: { 'x-subscription-userinfo': 'Userinfo: TOTAL=9007199254740991; expire=0' } }),
    ]
    const h = harness(() => bodies.shift())
    const value = {
      proxies: [PROXY], groups: [{ name: 'Fixed', type: 'select', proxies: ['合成节点'] }],
    }
    expect(await h.load(URL, signal())).toEqual({ ok: true, value })
    expect(await h.load(URL, signal())).toEqual({ ok: true, value: { ...value, usage: { total: 9007199254740991, expire: 0 } } })
  })

  it('handles chunked gzip and fragmented UTF-8 bytes', async () => {
    const compressed = gzipSync(YAML)
    const h = harness(() => response([compressed.subarray(0, 6), compressed.subarray(6)], {
      headers: { 'content-encoding': 'gzip', 'transfer-encoding': 'chunked' },
    }))
    expect((await h.load(URL, signal())).ok).toBe(true)
    const bytes = Buffer.from(YAML)
    const middle = bytes.indexOf(Buffer.from('合')) + 1
    const plain = harness(() => response([bytes.subarray(0, middle), bytes.subarray(middle)], { headers: { 'content-length': String(bytes.length) } }))
    expect((await plain.load(URL, signal())).ok).toBe(true)
  })

  it.each([
    { encoding: 'br', compress: brotliCompressSync }, { encoding: 'deflate', compress: deflateSync },
  ])('reads $encoding with a complete Content-Length', async ({ encoding, compress }) => {
    const bytes = compress(YAML)
    const h = harness(() => response([bytes], {
      headers: { 'content-encoding': encoding, 'content-length': String(bytes.length) },
    }))
    expect((await h.load(URL, signal())).ok).toBe(true)
  })

  it.each([401, 403])('classifies HTTP %i as auth failure and discards the body', async statusCode => {
    const body = response(undefined, { statusCode, headers: { 'www-authenticate': 'Basic realm="synthetic-only"' } })
    const h = harness(() => body)
    expect(await h.load(URL, signal())).toEqual(failure('SUBSCRIPTION_AUTH'))
    expect(h.request).toHaveBeenCalledOnce()
    expect(body.destroyed).toBe(true)
  })

  it.each([
    { 'content-encoding': 'br' }, { 'content-encoding': 'compress' }, { 'content-encoding': 'gzip, identity' },
    { 'transfer-encoding': 'gzip, chunked' }, { 'content-length': 'invalid' }, { 'content-length': '1' },
    { 'content-length': '300' }, { 'transfer-encoding': 'chunked', 'content-length': '1' },
  ])('rejects invalid encoding or mismatched HTTP framing (%j)', async (headers) => {
    const h = harness(() => response(undefined, { headers }))
    expect(await h.load(URL, signal())).toEqual(failure('SUBSCRIPTION_FETCH'))
  })

  it('rejects an EOF-only response whose complete-looking prefix could be truncated', async () => {
    const body = response()
    body.headers = {}
    const h = harness(() => body)
    expect(await h.load(URL, signal())).toEqual(failure('SUBSCRIPTION_FETCH'))
    expect(body.destroyed).toBe(true)
  })

  it('rejects a premature response even if the received prefix is complete YAML', async () => {
    const h = harness(() => response(undefined, { complete: false }))
    expect(await h.load(URL, signal())).toEqual(failure('SUBSCRIPTION_FETCH'))
    const compressed = gzipSync(YAML)
    const truncated = harness(() => response([compressed.subarray(0, -4)], { headers: { 'content-encoding': 'gzip' } }))
    expect(await truncated.load(URL, signal())).toEqual(failure('SUBSCRIPTION_FETCH'))
  })

  it('rejects invalid UTF-8 and YAML with no source body in either error', async () => {
    const charError = harness(() => response([Buffer.from(YAML), Buffer.from([0xc3, 0x28])]))
    expect(await charError.load(URL, signal())).toEqual(failure('SUBSCRIPTION_FORMAT'))
    const yamlError = harness(() => response([Buffer.from(`proxies:\ninvalid: [${URL}`)]))
    expect(await yamlError.load(URL, signal())).toEqual(failure('SUBSCRIPTION_FORMAT'))
  })

  it('enforces declared wire bytes, streamed wire bytes, and decoded bytes independently', async () => {
    const declared = harness(() => response(undefined, { headers: { 'content-length': String(MAX_BYTES + 1) } }))
    expect(await declared.load(URL, signal())).toEqual(failure('SUBSCRIPTION_LIMIT'))
    const streamed = harness(() => response([Buffer.alloc(MAX_BYTES), Buffer.from('x')]))
    expect(await streamed.load(URL, signal())).toEqual(failure('SUBSCRIPTION_LIMIT'))
    const compressed = gzipSync(Buffer.alloc(MAX_BYTES + 1, 0x20))
    expect(compressed.length).toBeLessThan(MAX_BYTES)
    const decoded = harness(() => response([compressed], { headers: { 'content-encoding': 'gzip' } }))
    expect(await decoded.load(URL, signal())).toEqual(failure('SUBSCRIPTION_LIMIT'))
  })

  it('starts the deadline before DNS, ignores late DNS and never opens a request for it', async () => {
    vi.useFakeTimers()
    const h = harness()
    let answer!: (value: readonly typeof PUBLIC[]) => void
    h.resolve.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    const pending = h.load(URL, signal())
    await vi.advanceTimersByTimeAsync(20_000)
    expect(await pending).toEqual(failure('SUBSCRIPTION_FETCH'))
    expect(h.resolve.mock.calls[0][1].aborted).toBe(true)
    answer([PUBLIC])
    await vi.advanceTimersByTimeAsync(0)
    expect(h.request).not.toHaveBeenCalled()
    expect((await h.load(URL, signal())).ok).toBe(true)
  })

  it('shares one deadline across slow DNS, headers and stalled body, then destroys the request', async () => {
    vi.useFakeTimers()
    const body = Object.assign(new PassThrough(), { statusCode: 200, headers: { 'transfer-encoding': 'chunked' }, complete: false })
    const h = harness(() => body)
    h.resolve.mockImplementationOnce(() => new Promise((resolve) => { setTimeout(() => resolve([PUBLIC]), 14_000) }))
    let result: Awaited<ReturnType<typeof h.load>> | undefined
    const pending = h.load(URL, signal()).then((value) => { result = value })
    await vi.advanceTimersByTimeAsync(19_999)
    expect(h.request).toHaveBeenCalledOnce()
    body.write(YAML)
    expect(result).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    await pending
    expect(result).toEqual(failure('SUBSCRIPTION_FETCH'))
    expect(body.destroyed).toBe(true)
    expect(h.requests[0].destroy).toHaveBeenCalledOnce()
  })

  it('cancels before starting and while awaiting HTTPS, and discards a late response', async () => {
    const h = harness()
    expect(await h.load(URL, AbortSignal.abort(new Error(URL)))).toEqual(failure('CANCELLED'))
    expect(h.resolve).not.toHaveBeenCalled()
    const controller = new AbortController()
    let respond!: Parameters<Transport['request']>[1]
    h.request.mockImplementationOnce((_options, onResponse) => {
      respond = onResponse
      const req = new Request(() => controller.abort(new Error(URL)))
      h.requests.push(req)
      return req
    })
    expect(await h.load(URL, controller.signal)).toEqual(failure('CANCELLED'))
    expect(h.requests[0].destroy).toHaveBeenCalledOnce()
    const body = response()
    respond(body)
    expect(body.destroyed).toBe(true)
    expect((await h.load(URL, signal())).ok).toBe(true)
  })
})

describe('one-level subscription providers with injected DNS and HTTPS only', () => {
  it('pins each provider, merges nodes and groups in order, and keeps only source usage', async () => {
    const source = response([Buffer.from(YAML + providers(PROVIDER, OTHER_PROVIDER))], { headers: {
      'subscription-userinfo': 'upload=1; total=100', 'set-cookie': ['fixture=source-only'],
    } })
    const first = response([Buffer.from(PROVIDER_YAML)], { headers: { 'subscription-userinfo': 'download=50; expire=1800000000' } })
    const last = response([Buffer.from('proxies: [{name: Extra, type: http, server: extra.example.net, port: 8080}]')])
    const responses = [source, first, last]
    const h = harness(() => responses.shift())
    h.resolve.mockResolvedValueOnce([PUBLIC]).mockResolvedValueOnce([PUBLIC_V6])

    expect(await h.load(URL, signal())).toEqual({ ok: true, value: {
      proxies: [
        PROXY,
        { name: '远程节点', type: 'socks5', server: 'node.example.net', port: 1080 },
        { name: 'Extra', type: 'http', server: 'extra.example.net', port: 8080 },
      ],
      groups: [
        { name: 'Fixed', type: 'select', proxies: ['合成节点'] },
        { name: 'Remote', type: 'select', proxies: ['远程节点'] },
      ],
      usage: { upload: 1, total: 100 },
    } })
    expect(h.resolve.mock.calls.map(([hostname]) => hostname)).toEqual([
      'subscriptions.example.net', 'nodes.example.net', 'more.example.net',
    ])
    const [, [options], [lastOptions]] = h.request.mock.calls
    expect(options).toMatchObject({ hostname: PUBLIC_V6.address, family: 6, servername: 'nodes.example.net',
      rejectUnauthorized: true, path: '/provider?key=child-fixture' })
    expect(options.headers).toEqual({
      Host: 'nodes.example.net', 'User-Agent': 'mihomo/1.19.35', 'Accept-Encoding': 'gzip, deflate, br, identity',
    })
    expect(options.checkServerIdentity?.(PUBLIC_V6.address, certificateWithSan('DNS:nodes.example.net'))).toBeUndefined()
    expect(lastOptions.signal).toBe(options.signal)
    expect([source, first, last].every(body => body.destroyed)).toBe(true)
  })

  it('accepts a provider-only source', async () => {
    const bodies = [response([Buffer.from(providers(PROVIDER))]), response([Buffer.from(PROVIDER_YAML)])]
    const h = harness(() => bodies.shift())
    expect(await h.load(URL, signal())).toEqual({ ok: true, value: {
      proxies: [{ name: '远程节点', type: 'socks5', server: 'node.example.net', port: 1080 }],
      groups: [{ name: 'Remote', type: 'select', proxies: ['远程节点'] }],
    } })
  })

  it.each([
    { kind: 'self', urls: ['https://subscriptions.example.net.:9443/fixture?key=synthetic-only'], code: 'SUBSCRIPTION_PROVIDER' },
    { kind: 'duplicate', urls: [PROVIDER, PROVIDER.replace('example.net', 'example.net.')], code: 'SUBSCRIPTION_PROVIDER' },
    { kind: 'source count', urls: Array.from({ length: 9 }, (_, i) => `${OTHER_PROVIDER}/${i}`), code: 'SUBSCRIPTION_LIMIT' },
  ] as const)('rejects $kind before opening any provider request', async ({ urls, code }) => {
    const h = harness(() => response([Buffer.from(YAML + providers(...urls))]))
    expect(await h.load(URL, signal())).toEqual(failure(code))
    expect(h.resolve).toHaveBeenCalledOnce()
    expect(h.request).toHaveBeenCalledOnce()
  })

  it('applies the same public address policy to provider DNS before sending a request', async () => {
    const h = harness(() => response([Buffer.from(YAML + providers(PROVIDER, OTHER_PROVIDER))]))
    h.resolve.mockResolvedValueOnce([PUBLIC]).mockResolvedValueOnce([PUBLIC, { address: '192.168.10.1', family: 4 }])
    expect(await h.load(URL, signal())).toEqual(failure('SUBSCRIPTION_PROVIDER'))
    expect(h.resolve.mock.calls.map(([hostname]) => hostname)).toEqual(['subscriptions.example.net', 'nodes.example.net'])
    expect(h.request).toHaveBeenCalledOnce()
  })

  it.each([
    { kind: 'nested provider', text: PROVIDER_YAML + providers('https://nested.example.net/fixture'), statusCode: 200, code: 'SUBSCRIPTION_PROVIDER' },
    { kind: 'redirect', text: PROVIDER_YAML, statusCode: 302, code: 'SUBSCRIPTION_FETCH' },
    { kind: 'auth', text: PROVIDER_YAML, statusCode: 403, code: 'SUBSCRIPTION_AUTH' },
    { kind: 'broken format', text: 'proxies: [', statusCode: 200, code: 'SUBSCRIPTION_FORMAT' },
    { kind: 'empty list', text: 'proxies: []', statusCode: 200, code: 'SUBSCRIPTION_EMPTY' },
    { kind: 'only malformed nodes', text: 'proxies: [{name: Incomplete, type: trojan, server: node.example.net, port: 443}]', statusCode: 200, code: 'SUBSCRIPTION_EMPTY' },
  ] as const)('rejects the whole source on provider $kind, with no third request', async ({ text, statusCode, code }) => {
    const root = response([Buffer.from(YAML + providers(PROVIDER, OTHER_PROVIDER))])
    const child = response([Buffer.from(text)], { statusCode, headers: { location: OTHER_PROVIDER } })
    const bodies = [root, child, response()]
    const h = harness(() => bodies.shift())
    expect(await h.load(URL, signal())).toEqual(failure(code))
    expect(h.request).toHaveBeenCalledTimes(2)
    expect(root.destroyed && child.destroyed).toBe(true)
    expect((await h.load(URL, signal())).ok).toBe(true)
    expect(h.request).toHaveBeenCalledTimes(3)
  })

  it.each(['declared', 'streamed', 'decoded'] as const)('rejects a provider exceeding the remaining %s byte budget', async kind => {
    const root = response([Buffer.from(YAML + providers(PROVIDER))])
    const bytes = Buffer.alloc(MAX_BYTES, 0x20)
    const child = kind === 'declared'
      ? response(undefined, { headers: { 'content-length': String(MAX_BYTES) } })
      : kind === 'streamed' ? response([bytes]) : response([gzipSync(bytes)], { headers: { 'content-encoding': 'gzip' } })
    const bodies = [root, child, response()]
    const h = harness(() => bodies.shift())
    expect(await h.load(URL, signal())).toEqual(failure('SUBSCRIPTION_LIMIT'))
    expect(h.request).toHaveBeenCalledTimes(2)
    expect(child.destroyed).toBe(true)
    expect((await h.load(URL, signal())).ok).toBe(true)
  })

  it('counts skipped entries across the source and provider in the aggregate node limit', async () => {
    const source = (count: number) => response([Buffer.from(JSON.stringify({
      proxies: [...Array.from({ length: count }, (_, i) => ({ ...PROXY, name: `Main-${i}` })), null],
      'proxy-providers': { remote: { type: 'http', url: PROVIDER } },
    }))])
    const provider = () => response([Buffer.from(`proxies: [${JSON.stringify({ ...PROXY, name: 'Remote' })}, null]`)])
    const bodies = [source(4997), provider(), source(4998), provider()]
    const h = harness(() => bodies.shift())
    const atLimit = await h.load(URL, signal())
    expect(atLimit).toMatchObject({ ok: true, value: { skippedCount: 2 } })
    if (atLimit.ok) expect(atLimit.value.proxies).toHaveLength(4998)
    expect(await h.load(URL, signal())).toEqual(failure('SUBSCRIPTION_LIMIT'))
    expect(h.request).toHaveBeenCalledTimes(4)
  })

  it('uses the remainder of the source deadline for a stalled provider body', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const root = response([Buffer.from(YAML + providers(PROVIDER, OTHER_PROVIDER))])
    const child = Object.assign(new PassThrough(), { statusCode: 200, headers: { 'transfer-encoding': 'chunked' }, complete: false })
    const bodies = [root, child]
    const h = harness(() => bodies.shift())
    h.resolve.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve([PUBLIC]), 14_000)))
    const pending = h.load(URL, signal())
    await vi.advanceTimersByTimeAsync(19_999)
    expect(h.request).toHaveBeenCalledTimes(2)
    expect(child.destroyed).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await pending).toEqual(failure('SUBSCRIPTION_FETCH'))
    expect(child.destroyed).toBe(true)
    expect(h.requests[1].destroy).toHaveBeenCalledOnce()
    expect(h.resolve).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels during provider DNS and ignores the late answer and remaining providers', async () => {
    let lateAnswer!: (ips: readonly typeof PUBLIC[]) => void
    let reportStart!: () => void
    const entered = new Promise<void>(resolve => { reportStart = resolve })
    const h = harness(() => response([Buffer.from(YAML + providers(PROVIDER, OTHER_PROVIDER))]))
    h.resolve.mockResolvedValueOnce([PUBLIC]).mockImplementationOnce(() => new Promise(resolve => {
      lateAnswer = resolve
      reportStart()
    }))
    const controller = new AbortController()
    const pending = h.load(URL, controller.signal)
    // If the loader never visits the provider, fail at the result instead of a test timeout.
    await Promise.race([entered, pending.then(() => { throw new Error('Provider DNS was not reached') })])
    controller.abort(new Error('synthetic-only'))
    expect(await pending).toEqual(failure('CANCELLED'))
    lateAnswer([PUBLIC])
    await Promise.resolve()
    expect(h.resolve).toHaveBeenCalledTimes(2)
    expect(h.resolve.mock.calls[1][1].aborted).toBe(true)
    expect(h.request).toHaveBeenCalledOnce()
  })
})
