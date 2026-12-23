import { Agent, request as httpsRequest, type RequestOptions } from 'node:https'
import type { IncomingMessage } from 'node:http'
import type { LookupAddress } from 'node:dns'
import { Transform, Writable, type Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { checkServerIdentity, type PeerCertificate } from 'node:tls'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import { MAX_NODES_PER_SOURCE, safeError, type ApiResult } from '../../shared/contracts.js'
import { SubscriptionFailure } from './failure.js'
import { parsePublicTarget, resolveAddresses, selectPublicAddress } from './public-target.js'
import { parseSubscription, type ParsedSubscription } from './parse-subscription.js'
import { openSubscriptionProxy, parseSubscriptionProxy, type SubscriptionProxy } from './proxy-transport.js'

export type { SubscriptionProxy } from './proxy-transport.js'
export type SubscriptionPayload = {
  proxies: Record<string, unknown>[]
  groups: Record<string, unknown>[]
  skippedCount?: number
  usage?: { upload?: number; download?: number; total?: number; expire?: number }
}
export type SubscriptionLoader = (url: string, signal: AbortSignal, proxy?: SubscriptionProxy) => Promise<ApiResult<SubscriptionPayload>>

const TIMEOUT_MS = 20_000
const MAX_BODY_BYTES = 4 * 1024 * 1024
const MAX_PROVIDER_URLS = 8
const USER_AGENT = 'mihomo/1.19.35'

type Target = ReturnType<typeof parsePublicTarget>
type Response = Readable & Pick<IncomingMessage, 'statusCode' | 'headers' | 'complete'>
type OutgoingRequest = {
  on(event: 'error', handler: (error: Error) => void): void
  end(): void
  destroy(): void
}
type Transport = {
  resolve: (hostname: string, signal: AbortSignal) => Promise<readonly LookupAddress[]>
  request: (options: RequestOptions, onResponse: (response: Response) => void) => OutgoingRequest
}

async function untilAborted<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  let abort!: () => void
  const stopped = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason)
  })
  signal.addEventListener('abort', abort, { once: true })
  try {
    return await Promise.race([stopped, Promise.resolve().then(() => {
      signal.throwIfAborted()
      return work()
    })])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

// These two counters are shared by the source and every remote provider.
type BodyBudget = { wire: number; decoded: number }

function bodyDecoder(encoding: string) {
  switch (encoding) {
    case 'identity': return undefined
    case 'gzip': case 'x-gzip': return createGunzip()
    case 'deflate': return createInflate()
    case 'br': return createBrotliDecompress()
    default: throw new SubscriptionFailure('SUBSCRIPTION_FETCH')
  }
}

async function readBody(response: Response, signal: AbortSignal, budget: BodyBudget, checkpoint: () => void): Promise<string> {
  checkpoint()
  const fail = () => new SubscriptionFailure('SUBSCRIPTION_FETCH')
  if (response.statusCode === 401 || response.statusCode === 403) throw new SubscriptionFailure('SUBSCRIPTION_AUTH')
  if (response.statusCode !== 200) throw fail() // No redirects, including same-origin redirects.
  const transfer = response.headers['transfer-encoding']?.trim().toLowerCase()
  const length = response.headers['content-length']
  // EOF alone cannot distinguish a complete response from a truncated valid YAML prefix.
  if (transfer === undefined && length === undefined) throw fail()
  if (transfer !== undefined && (transfer !== 'chunked' || length !== undefined)) throw fail()
  if (length !== undefined && !/^\d+$/.test(length)) throw fail()
  const declaredBytes = length === undefined ? undefined : Number(length)
  if (declaredBytes !== undefined && declaredBytes > budget.wire) throw new SubscriptionFailure('SUBSCRIPTION_LIMIT')

  const decoder = bodyDecoder(response.headers['content-encoding']?.trim().toLowerCase() ?? 'identity')
  const chunks: Buffer[] = []
  let wireBytes = 0
  let decodedBytes = 0
  const wireLimit = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      try {
        checkpoint()
        budget.wire -= chunk.length
        if (budget.wire < 0) throw new SubscriptionFailure('SUBSCRIPTION_LIMIT')
        wireBytes += chunk.length
      } catch (error) { done(error as Error); return }
      done(null, chunk)
    },
  })
  const output = new Writable({
    write(chunk: Buffer, _encoding, done) {
      try {
        checkpoint()
        budget.decoded -= chunk.length
        if (budget.decoded < 0) throw new SubscriptionFailure('SUBSCRIPTION_LIMIT')
        decodedBytes += chunk.length
        chunks.push(chunk)
      } catch (error) { done(error as Error); return }
      done()
    },
  })
  const stages = decoder ? [response, wireLimit, decoder, output] : [response, wireLimit, output]
  await pipeline(stages, { signal })
  checkpoint()
  if (!response.complete || (declaredBytes !== undefined && declaredBytes !== wireBytes)) throw fail()
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, decodedBytes))
  } catch {
    throw new SubscriptionFailure('SUBSCRIPTION_FORMAT')
  }
}

function readUsage(headers: IncomingMessage['headers']): SubscriptionPayload['usage'] {
  const raw = headers['subscription-userinfo'] ?? headers['x-subscription-userinfo']
  if (typeof raw !== 'string') return undefined
  const usage: NonNullable<SubscriptionPayload['usage']> = {}
  const seen = new Set<keyof typeof usage>()
  const fields = raw.trim().replace(/^(?:(?:x-)?subscription-userinfo|userinfo)\s*:\s*/i, '')
  for (const part of fields.split(';')) {
    const match = /^(upload|download|total|expire)\s*=\s*(.*)$/i.exec(part.trim())
    if (!match) continue
    const key = match[1].toLowerCase() as keyof typeof usage
    if (seen.has(key)) {
      delete usage[key]
      continue
    }
    seen.add(key)
    if (!/^\d+$/.test(match[2])) continue
    const value = Number(match[2])
    if (Number.isSafeInteger(value)) usage[key] = value
  }
  return Object.keys(usage).length ? usage : undefined
}

async function download(
  transport: Transport, target: Target, signal: AbortSignal,
  proxy: SubscriptionProxy | undefined, budget: BodyBudget, checkpoint: () => void,
) {
  checkpoint()
  const { url, hostname, literal } = target
  const pinned = literal ?? selectPublicAddress(await untilAborted(signal, () => transport.resolve(hostname, signal)))
  checkpoint()
  const identity = {
    servername: literal ? '' : hostname,
    rejectUnauthorized: true as const,
    checkServerIdentity: (_server: string, certificate: PeerCertificate) => checkServerIdentity(hostname, certificate),
  }
  const tunnel = proxy && await openSubscriptionProxy(proxy, { pinned, port: Number(url.port || 443), tls: identity }, signal, checkpoint)
  // A fresh direct agent does not inherit the global agent's proxy configuration or sockets.
  const agent = tunnel ? undefined : new Agent({ keepAlive: false, maxCachedSessions: 0 })
  let outgoing: OutgoingRequest | undefined
  let incoming: Response | undefined
  try {
    const response = await untilAborted(signal, () => new Promise<Response>((resolve, reject) => {
      checkpoint()
      outgoing = transport.request({
        protocol: 'https:', hostname: pinned.address, family: pinned.family, port: url.port || 443,
        method: 'GET', path: `${url.pathname}${url.search}`, signal,
        headers: { Host: url.host, 'User-Agent': USER_AGENT, 'Accept-Encoding': 'gzip, deflate, br, identity' },
        // With no agent and a supplied socket, HTTPS cannot make a second connection.
        ...(tunnel ? { createConnection: () => tunnel.socket } : { agent }),
        ...identity,
      }, (response) => {
        response.on('error', reject)
        if (signal.aborted) response.destroy()
        else {
          incoming = response
          resolve(response)
        }
      })
      outgoing.on('error', reject)
      outgoing.end()
    }))
    const text = await readBody(response, signal, budget, checkpoint)
    return { text, usage: readUsage(response.headers) }
  } finally {
    incoming?.destroy()
    outgoing?.destroy()
    agent?.destroy()
    tunnel?.close()
  }
}

function providerTargets(source: Target, urls: readonly string[], checkpoint: () => void): Target[] {
  if (urls.length > MAX_PROVIDER_URLS) throw new SubscriptionFailure('SUBSCRIPTION_LIMIT')
  if (!urls.length) return []
  const key = ({ hostname, url }: Target) => JSON.stringify([hostname, url.port, url.pathname, url.search])
  const seen = new Set([key(source)])
  return urls.map(input => {
    checkpoint()
    const target = parsePublicTarget(input)
    const identity = key(target)
    if (seen.has(identity)) throw new SubscriptionFailure('SUBSCRIPTION_PROVIDER')
    seen.add(identity)
    return target
  })
}

export function createSubscriptionLoader(transport: Transport): SubscriptionLoader {
  return async (input, signal, requestedProxy) => {
    const failed = (code: SubscriptionFailure['code'] | 'CANCELLED'): ApiResult<never> => ({
      ok: false, error: safeError(code, 'subscription', '', code === 'SUBSCRIPTION_FETCH'),
    })
    if (signal.aborted) return failed('CANCELLED')
    const controller = new AbortController()
    const { signal: active } = controller
    const stop = () => controller.abort()
    const deadline = performance.now() + TIMEOUT_MS
    const timer = setTimeout(stop, TIMEOUT_MS)
    signal.addEventListener('abort', stop, { once: true })
    const checkpoint = () => {
      if (performance.now() >= deadline) stop()
      active.throwIfAborted()
    }
    try {
      const proxy = requestedProxy === undefined ? undefined : parseSubscriptionProxy(requestedProxy)
      const source = parsePublicTarget(input)
      const budget: BodyBudget = { wire: MAX_BODY_BYTES, decoded: MAX_BODY_BYTES }
      const read = async (target: Target) => {
        const { text, usage } = await download(transport, target, active, proxy, budget, checkpoint)
        checkpoint()
        const parsed = parseSubscription(text, checkpoint)
        checkpoint()
        return { parsed, usage }
      }
      const { parsed, usage } = await read(source)
      const value: SubscriptionPayload = { proxies: [], groups: [] }
      let skippedCount = 0
      const append = (doc: ParsedSubscription) => {
        skippedCount += doc.skippedCount ?? 0
        if (value.proxies.length + doc.proxies.length + skippedCount > MAX_NODES_PER_SOURCE ||
            value.groups.length + doc.groups.length > MAX_NODES_PER_SOURCE) {
          throw new SubscriptionFailure('SUBSCRIPTION_LIMIT')
        }
        value.proxies.push(...doc.proxies)
        value.groups.push(...doc.groups)
      }
      append(parsed)
      try {
        for (const target of providerTargets(source, parsed.providerUrls ?? [], checkpoint)) {
          const { parsed: provider } = await read(target)
          if (provider.providerUrls?.length) throw new SubscriptionFailure('SUBSCRIPTION_PROVIDER')
          if (!provider.proxies.length) throw new SubscriptionFailure('SUBSCRIPTION_EMPTY')
          append(provider)
        }
      } catch (error) {
        if (error instanceof SubscriptionFailure && error.code === 'SUBSCRIPTION_URL') {
          throw new SubscriptionFailure('SUBSCRIPTION_PROVIDER')
        }
        throw error
      }
      if (!value.proxies.length) throw new SubscriptionFailure('SUBSCRIPTION_EMPTY')
      if (skippedCount) value.skippedCount = skippedCount
      if (usage) value.usage = usage
      checkpoint()
      return { ok: true, value }
    } catch (error) {
      if (signal.aborted) return failed('CANCELLED')
      if (active.aborted || performance.now() >= deadline) return failed('SUBSCRIPTION_FETCH')
      return failed(error instanceof SubscriptionFailure ? error.code : 'SUBSCRIPTION_FETCH')
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
    }
  }
}

export const loadSubscription: SubscriptionLoader = createSubscriptionLoader({ resolve: resolveAddresses, request: httpsRequest })
