import { MAX_NODES_PER_SOURCE } from '../../shared/contracts.js'
import { SubscriptionFailure } from './failure.js'
import type { ParsedSubscription } from './parse-subscription.js'
import { hasRequiredProxyFields } from './proxy-fields.js'
import { parsePublicTarget } from './public-target.js'
import { isYamlMapping, parseYamlMapping, type YamlMapping } from './yaml-document.js'

const MAX_REMOTE_PROVIDERS = 8
const commonProviderKeys = ['type', 'interval', 'health-check']
const remoteKeys = new Set([...commonProviderKeys, 'url', 'path'])
const inlineKeys = new Set([...commonProviderKeys, 'payload'])
const healthKeys = new Set(['enable', 'interval', 'timeout', 'lazy', 'url', 'expected-status'])

function invalidProvider(): never {
  throw new SubscriptionFailure('SUBSCRIPTION_PROVIDER')
}

function nonBlank(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && value.trim().length > 0
}

function hasNodeIdentity(node: unknown): node is YamlMapping {
  return isYamlMapping(node) && nonBlank(node.name, 1024) && nonBlank(node.type, 128)
}

function optionalInteger(value: unknown): boolean {
  return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
}

function validateMetadata(provider: YamlMapping): void {
  if (!optionalInteger(provider.interval)) invalidProvider()
  const health = provider['health-check']
  if (health === undefined) return
  // These common scheduling/probe settings do not affect the node mappings.
  // Accept their shape as inert metadata; never feed them to a downloader or core.
  if (!isYamlMapping(health) || Object.keys(health).some(key => !healthKeys.has(key)) ||
    (health.enable !== undefined && typeof health.enable !== 'boolean') ||
    (health.lazy !== undefined && typeof health.lazy !== 'boolean') ||
    !optionalInteger(health.interval) || !optionalInteger(health.timeout) ||
    (health.url !== undefined && !nonBlank(health.url, 8192)) ||
    (!optionalInteger(health['expected-status']) && !nonBlank(health['expected-status'], 256))) invalidProvider()
}

function isCachePath(value: unknown): boolean {
  if (!nonBlank(value, 1024)) return false
  const parts = value.replace(/^\.[\\/]/, '').split(/[\\/]/)
  return parts.every(part => part.length > 0 && part === part.trim() && !part.endsWith('.') && !/[<>:"|?*#%\p{Cc}\p{Cf}]/u.test(part))
}

function providerUrlKey(raw: string): string {
  // Reuse the loader's synchronous URL/literal checks before deduplication so an
  // invalid spelling cannot hide behind its normalized equivalent. DNS is C's job.
  try { return parsePublicTarget(raw).url.href } catch (error) {
    if (error instanceof SubscriptionFailure && error.code === 'SUBSCRIPTION_URL') invalidProvider()
    throw error
  }
}

export function parseSubscriptionYaml(text: string, checkpoint: () => void = () => {}): ParsedSubscription {
  const root = parseYamlMapping(text, checkpoint)
  // Blank YAML list fields are null. Only the two list fields allow that spelling.
  const direct = root.proxies ?? undefined
  const providers = root['proxy-providers']
  if ((direct === undefined && providers === undefined) || (direct !== undefined && !Array.isArray(direct))) {
    throw new SubscriptionFailure('SUBSCRIPTION_FORMAT')
  }

  const proxies: ParsedSubscription['proxies'] = []
  let candidates = 0
  function collect(items: unknown[]): void {
    if (candidates + items.length > MAX_NODES_PER_SOURCE) throw new SubscriptionFailure('SUBSCRIPTION_LIMIT')
    candidates += items.length
    for (let i = 0; i < items.length; i++) {
      if (i % 64 === 0) checkpoint()
      const item = items[i]
      if (hasNodeIdentity(item) && hasRequiredProxyFields(item)) proxies.push(item)
    }
  }
  if (direct !== undefined) collect(direct)

  const providerUrls = new Map<string, string>()
  if (providers !== undefined) {
    if (!isYamlMapping(providers)) invalidProvider()
    for (const [name, provider] of Object.entries(providers)) {
      checkpoint()
      if (!nonBlank(name, 1024) || !isYamlMapping(provider)) invalidProvider()
      validateMetadata(provider)
      if (provider.type === 'http') {
        const url = provider.url
        if (Object.keys(provider).some(key => !remoteKeys.has(key)) || typeof url !== 'string' ||
          (provider.path !== undefined && !isCachePath(provider.path))) invalidProvider()
        const key = providerUrlKey(url)
        if (!providerUrls.has(key)) {
          if (providerUrls.size === MAX_REMOTE_PROVIDERS) throw new SubscriptionFailure('SUBSCRIPTION_LIMIT')
          providerUrls.set(key, url)
        }
      } else if (provider.type === 'inline') {
        if (Object.keys(provider).some(key => !inlineKeys.has(key)) || !Array.isArray(provider.payload)) invalidProvider()
        collect(provider.payload)
      } else invalidProvider()
    }
  }

  const groups: ParsedSubscription['groups'] = []
  const rawGroups = root['proxy-groups'] ?? undefined
  if (rawGroups !== undefined) {
    if (!Array.isArray(rawGroups)) throw new SubscriptionFailure('SUBSCRIPTION_FORMAT')
    if (rawGroups.length > MAX_NODES_PER_SOURCE) throw new SubscriptionFailure('SUBSCRIPTION_LIMIT')
    for (const group of rawGroups) {
      if (!hasNodeIdentity(group)) throw new SubscriptionFailure('SUBSCRIPTION_FORMAT')
      // Keep fields intact so a non-equivalent/dynamic group is still rejected by fixed-chain.
      groups.push(group)
    }
  }

  checkpoint()
  if (!proxies.length && !providerUrls.size) throw new SubscriptionFailure('SUBSCRIPTION_EMPTY')
  const skippedCount = candidates - proxies.length
  return {
    proxies, groups, ...(skippedCount ? { skippedCount } : {}),
    ...(providerUrls.size ? { providerUrls: [...providerUrls.values()] } : {}),
  }
}
