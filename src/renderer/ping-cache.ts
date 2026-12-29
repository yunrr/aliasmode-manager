import { MAX_NODES, NodePingResultDtoSchema, type ManagerStateDto, type NodePingResultDto } from '../shared/contracts'

export type PingStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
type Success = Extract<NodePingResultDto, { status: 'ok' }>
export type CachedPing = {
  result: Success
  sourceId: string
  lastReadAt: string
  pingTargetId: string | null
  measuredAt: number
}

export const pingCacheTtl = 30 * 60_000
const storageKey = 'aliasmode:node-ping:v1'

export function desktopPingStorage(): PingStorage | undefined {
  try { return window.localStorage } catch { return undefined }
}

export function readPingCache(storage?: PingStorage): CachedPing[] {
  try {
    const entries: unknown = JSON.parse(storage?.getItem(storageKey) ?? '[]')
    if (!Array.isArray(entries) || entries.length > MAX_NODES) return []
    return entries.flatMap((entry: unknown) => {
      if (!entry || typeof entry !== 'object') return []
      const { result: rawResult, sourceId, lastReadAt, pingTargetId, measuredAt } = entry as Partial<CachedPing>
      const result = NodePingResultDtoSchema.safeParse(rawResult)
      if (!result.success || result.data.status !== 'ok' || typeof sourceId !== 'string' || typeof lastReadAt !== 'string'
        || (pingTargetId !== null && typeof pingTargetId !== 'string') || typeof measuredAt !== 'number' || !Number.isFinite(measuredAt)) return []
      return [{ result: result.data, sourceId, lastReadAt, pingTargetId, measuredAt }]
    })
  } catch { return [] }
}

export function writePingCache(entries: CachedPing[], storage?: PingStorage) {
  if (!storage) return
  // Leave headroom within Chromium's per-origin localStorage quota, even for large catalogs.
  const newest: string[] = []
  let characters = 2
  for (let index = entries.length - 1; index >= 0; index--) {
    const serialized = JSON.stringify(entries[index])
    characters += serialized.length + 1
    if (characters > 2_000_000) break
    newest.push(serialized)
  }
  try {
    storage.setItem(storageKey, `[${newest.reverse().join(',')}]`)
  } catch {
    // A failed update must not resurrect an older result on the next launch.
    try { storage.removeItem(storageKey) } catch { /* Storage is unavailable. */ }
  }
}

export function pingCacheIdentity(state: ManagerStateDto, eligible: ReadonlySet<string>) {
  const sources = new Map(state.sources.map(source => [source.id, source.lastReadAt]))
  const identity = new Map<string, Pick<CachedPing, 'sourceId' | 'lastReadAt' | 'pingTargetId'>>()
  for (const node of state.nodes) {
    const lastReadAt = sources.get(node.sourceId)
    if (lastReadAt !== undefined && eligible.has(node.id)) {
      identity.set(node.id, { sourceId: node.sourceId, lastReadAt, pingTargetId: state.pingTargetId ?? null })
    }
  }
  return identity
}

export function validPingCache(entries: CachedPing[], identity: ReturnType<typeof pingCacheIdentity>, now: number) {
  return entries.filter(entry => {
    const current = identity.get(entry.result.nodeId)
    return !!current && current.sourceId === entry.sourceId && current.lastReadAt === entry.lastReadAt
      && current.pingTargetId === entry.pingTargetId && entry.measuredAt <= now && now - entry.measuredAt < pingCacheTtl
  })
}
