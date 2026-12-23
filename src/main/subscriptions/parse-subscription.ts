import { MAX_NODES_PER_SOURCE } from '../../shared/contracts.js'
import { SubscriptionFailure } from './failure.js'
import { parseSubscriptionYaml } from './parse-yaml.js'
import { parseShareLink } from './share-link.js'
import { checkedSubscriptionText } from './subscription-document.js'

export type ParsedSubscription = {
  proxies: Record<string, unknown>[]
  groups: Record<string, unknown>[]
  skippedCount?: number
  providerUrls?: string[]
}

const MAX_LINK_LENGTH = 8_192
const base64Envelope = /^[A-Za-z0-9+/_= \t\r\n-]+$/
const uriStart = /^[a-z][a-z0-9+.-]*:\/\//i
const htmlMarkup = /<(?:[!?]|\/?[a-z][\w:.-]*(?:[ \t/>]|$))/i
const authStatus = /^(?:HTTP\/\d(?:\.\d)?[ \t]+(?:401|403)\b|(?:(?:401|403)[ \t]+)?(?:unauthorized|forbidden|(?:authentication|login|sign in) required)\b)/i
const yamlStart = /^(?:[[{"'!?&*%]|(?:---|\.\.\.|-)(?:[ \t]|$))/
const yamlMappingStart = /^[^<]*?:(?:[ \t]+|$)/
const yamlStructuredValue = /^[{[|>!&*]/
const yamlBoundary = /^(?:[{?&!%]|(?:---|\.\.\.)(?:[ \t]|$)|(?:proxies|proxy-providers|proxy-groups|<<|".*"|'.*')[ \t]*:)/

function unwrapBase64(text: string, checkpoint: () => void): string {
  const compact = text.replace(/[ \t\r\n]+/g, '')
  const padAt = compact.indexOf('=')
  const data = padAt < 0 ? compact : compact.slice(0, padAt)
  const padding = compact.length - data.length
  const requiredPadding = (4 - data.length % 4) % 4
  const urlSafe = /[-_]/.test(data)
  if (!data || requiredPadding === 3 || (padding && (padding !== requiredPadding || !/^=+$/.test(compact.slice(padAt)))) ||
    (urlSafe && /[+/]/.test(data))) throw new SubscriptionFailure('SUBSCRIPTION_FORMAT')
  checkpoint()
  const alphabet = urlSafe ? 'base64url' : 'base64'
  const bytes = Buffer.from(data, alphabet)
  // Buffer accepts both alphabets and silently ignores non-canonical tail bits.
  if (bytes.toString(alphabet).slice(0, data.length) !== data) throw new SubscriptionFailure('SUBSCRIPTION_FORMAT')
  checkpoint()
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new SubscriptionFailure('SUBSCRIPTION_FORMAT')
  }
}

function* candidateLines(text: string, checkpoint: () => void): Generator<{ line: string; indent: number }> {
  const breaks = /\r\n?|\n/g
  for (let start = 0, lines = 0; start < text.length; lines++) {
    if (lines % 64 === 0) checkpoint()
    const eol = breaks.exec(text)
    const row = text.slice(start, eol?.index ?? text.length)
    const content = row.trimStart()
    start = eol ? breaks.lastIndex : text.length
    if (content && !content.startsWith('#')) yield { line: content.trimEnd(), indent: row.length - content.length }
  }
}

function classify(text: string, checkpoint: () => void): 'yaml' | 'uris' | undefined {
  let first = true
  let yamlIndent: number | undefined
  let hasUri = false
  let hasYamlBoundary = false
  let listFailure: 'SUBSCRIPTION_HTML' | 'SUBSCRIPTION_FORMAT' | undefined
  for (const { line, indent } of candidateLines(text, checkpoint)) {
    if (uriStart.test(line)) {
      // An indented URI can be content of the leading YAML scalar, not a row.
      if (yamlIndent === undefined || indent <= yamlIndent) hasUri = true
    } else {
      const boundary = yamlBoundary.test(line)
      if (first) {
        if (yamlStart.test(line) || boundary) return 'yaml'
        const mapping = yamlMappingStart.exec(line)
        if (mapping) {
          if (yamlStructuredValue.test(line.slice(mapping[0].length))) return 'yaml'
          // A plain key/value can also be prose; do not commit to YAML yet.
          yamlIndent = indent
        }
      }
      if (boundary) {
        if (yamlIndent !== undefined) return 'yaml'
        hasYamlBoundary = true
      }
      // Check non-URI rows without treating YAML scalars or URI fragments as HTML.
      if (htmlMarkup.test(line)) listFailure ??= 'SUBSCRIPTION_HTML'
      else if (authStatus.test(line)) listFailure ??= 'SUBSCRIPTION_FORMAT'
      if (listFailure && yamlIndent === undefined) throw new SubscriptionFailure(listFailure)
    }
    first = false
  }
  if (yamlIndent !== undefined && !hasUri) return 'yaml'
  if (listFailure) throw new SubscriptionFailure(listFailure)
  // A line list must not swallow part of a second document as just another bad row.
  if (hasUri && hasYamlBoundary) throw new SubscriptionFailure('SUBSCRIPTION_FORMAT')
  return hasUri ? 'uris' : undefined
}

function parseUriList(text: string, checkpoint: () => void): ParsedSubscription {
  const proxies: ParsedSubscription['proxies'] = []
  let candidates = 0
  let skippedCount = 0
  for (const { line } of candidateLines(text, checkpoint)) {
    if (++candidates > MAX_NODES_PER_SOURCE || line.length > MAX_LINK_LENGTH) {
      throw new SubscriptionFailure('SUBSCRIPTION_LIMIT')
    }
    try {
      proxies.push(parseShareLink(line))
    } catch (error) {
      if (!(error instanceof SubscriptionFailure) || error.code !== 'SUBSCRIPTION_FORMAT') throw error
      skippedCount++
    }
  }
  checkpoint()
  if (!proxies.length) throw new SubscriptionFailure('SUBSCRIPTION_EMPTY')
  return { proxies, groups: [], ...(skippedCount ? { skippedCount } : {}) }
}

export function parseSubscription(text: string, checkpoint: () => void = () => {}): ParsedSubscription {
  let input = checkedSubscriptionText(text, checkpoint)
  let kind = classify(input, checkpoint)
  if (!kind && base64Envelope.test(input)) {
    // Decode at most one envelope. A recognizable decoded document or URI list
    // uses the same parser as plaintext; no parse error triggers a fallback.
    input = checkedSubscriptionText(unwrapBase64(input, checkpoint), checkpoint)
    kind = classify(input, checkpoint)
  }
  if (kind === 'yaml') return parseSubscriptionYaml(input, checkpoint)
  if (kind === 'uris') return parseUriList(input, checkpoint)
  throw new SubscriptionFailure('SUBSCRIPTION_FORMAT')
}
