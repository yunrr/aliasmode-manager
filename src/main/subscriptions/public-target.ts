import { BlockList, isIP } from 'node:net'
import { Resolver } from 'node:dns/promises'
import type { LookupAddress } from 'node:dns'
import { SubscriptionUrlSchema } from '../../shared/contracts.js'
import { SubscriptionFailure } from './failure.js'

// Special-purpose, non-unicast and private blocks. IPv6 is additionally limited
// to the global-unicast allocation, excluding mapped, NAT64 and scoped addresses.
const special = new BlockList()
for (const [prefix, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.31.196.0', 24], ['192.52.193.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['192.175.48.0', 24], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) special.addSubnet(prefix, bits, 'ipv4')
for (const [prefix, bits] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['2620:4f:8000::', 48], ['3fff::', 20],
] as const) special.addSubnet(prefix, bits, 'ipv6')
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')

function isPublic({ address, family }: LookupAddress): boolean {
  if (address.includes('%') || isIP(address) !== family) return false
  if (family === 4) return !special.check(address, 'ipv4')
  return family === 6 && globalV6.check(address, 'ipv6') && !special.check(address, 'ipv6')
}

export function selectPublicAddress(addresses: readonly LookupAddress[]): LookupAddress {
  const first = addresses[0]
  if (!first) throw new SubscriptionFailure('SUBSCRIPTION_FETCH')
  if (addresses.some((address) => !isPublic(address))) throw new SubscriptionFailure('SUBSCRIPTION_URL')
  return first
}

export function parsePublicTarget(input: string): { url: URL; hostname: string; literal: LookupAddress | null } {
  if (!SubscriptionUrlSchema.safeParse(input).success) throw new SubscriptionFailure('SUBSCRIPTION_URL')
  const rawHost = /^https:\/\/(\[[^\]]+\]|[^:/?#]+)(?::\d+)?(?:[/?]|$)/i.exec(input)?.[1]
  if (!rawHost || rawHost.includes('%') || /%(?:0[\da-f]|1[\da-f]|7f)/i.test(input)) {
    throw new SubscriptionFailure('SUBSCRIPTION_URL')
  }
  const url = new URL(input)
  if (url.port === '0') throw new SubscriptionFailure('SUBSCRIPTION_URL')
  const host = url.hostname
  const hostname = host.startsWith('[') ? host.slice(1, -1) : host.replace(/\.$/, '')
  const family = isIP(hostname)
  if (family) {
    // WHATWG URL normalizes non-canonical IPv4 spellings. Do not send those.
    if (family === 4 && rawHost !== hostname) throw new SubscriptionFailure('SUBSCRIPTION_URL')
    const literal = selectPublicAddress([{ address: hostname, family }])
    return { url, hostname, literal }
  }
  if (hostname.length > 253 || !hostname.includes('.') ||
    /(?:^|\.)(?:localhost|local|localdomain|internal|onion|test|invalid|example|home\.arpa)$/i.test(hostname) ||
    hostname.split('.').some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
    throw new SubscriptionFailure('SUBSCRIPTION_URL')
  }
  return { url, hostname, literal: null }
}

async function allowNoRecords(query: Promise<string[]>): Promise<string[]> {
  try {
    return await query
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENODATA') return []
    throw error
  }
}

export async function resolveAddresses(hostname: string, signal: AbortSignal): Promise<LookupAddress[]> {
  const resolver = new Resolver()
  const cancel = () => resolver.cancel()
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    // Query both families as absolute DNS names; a family error is not proof of no records.
    const [v4, v6] = await Promise.all([
      allowNoRecords(resolver.resolve4(`${hostname}.`)),
      allowNoRecords(resolver.resolve6(`${hostname}.`)),
    ])
    return [
      ...v4.map((address) => ({ address, family: 4 })),
      ...v6.map((address) => ({ address, family: 6 })),
    ]
  } finally {
    signal.removeEventListener('abort', cancel)
    resolver.cancel()
  }
}
