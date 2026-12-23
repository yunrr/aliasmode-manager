import { createHash } from 'node:crypto'

/** Canonical JSON for validated main-process data, independent of mapping key order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`
}
/** Configuration version only, never a source/node identity. Main process only. */
export function fingerprint(value: unknown): string { return createHash('sha256').update(canonicalJson(value)).digest('hex') }
function stableUuid(parts: string[]): string {
  const bytes = createHash('sha256').update(JSON.stringify(parts)).digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
export function nodeIdentity(sourceId: string, exactName: string): string { return stableUuid(['aliasmode-node-v1', sourceId, exactName]) }
