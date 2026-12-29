import { expect, it, vi } from 'vitest'
import { createDemoState } from '../../../src/renderer/demo'
import { pingCacheIdentity, pingCacheTtl, readPingCache, validPingCache, writePingCache, type CachedPing } from '../../../src/renderer/ping-cache'

function fixture() {
  const state = createDemoState()
  const node = state.nodes[0]
  const eligible = new Set([node.id])
  const identity = pingCacheIdentity(state, eligible).get(node.id)!
  const measuredAt = Date.parse('2026-12-29T00:00:00Z')
  const cached: CachedPing = { ...identity, measuredAt, result: { nodeId: node.id, status: 'ok', delayMs: 25, totalMs: 97 } }
  return { state, node, eligible, cached, measuredAt }
}

it('preserves results through port updates and rejects future, expired, source-refresh and target-change entries', () => {
  const { state, node, eligible, cached, measuredAt } = fixture()
  const current = () => pingCacheIdentity(state, eligible)
  state.revision++
  state.portBindings = []
  expect(validPingCache([cached], current(), measuredAt + pingCacheTtl - 1)).toEqual([cached])
  expect(validPingCache([cached], current(), measuredAt + pingCacheTtl)).toEqual([])
  expect(validPingCache([cached], current(), measuredAt - 1)).toEqual([])
  state.pingTargetId = '00000000-0000-4000-8000-000000000543'
  expect(validPingCache([cached], current(), measuredAt)).toEqual([])
  delete state.pingTargetId
  state.sources.find(source => source.id === node.sourceId)!.lastReadAt = '2026-12-29T00:02:00.000Z'
  expect(validPingCache([cached], current(), measuredAt)).toEqual([])
})

it('bounds persistent snapshots and clears an older snapshot on quota failure', () => {
  const { cached } = fixture()
  const data = new Map<string, string>()
  const setItem = vi.fn((key: string, value: string) => { data.set(key, value) })
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem,
    removeItem: (key: string) => { data.delete(key) },
  }
  const manyEntries = Array.from({ length: 20_000 }, (_, index) => ({
    ...cached, result: { ...cached.result, nodeId: `00000000-0000-4000-8000-${index.toString().padStart(12, '0')}` },
  }))
  writePingCache(manyEntries, storage)
  expect(setItem.mock.calls[0][1].length).toBeLessThanOrEqual(2_000_000)
  expect(readPingCache(storage).at(-1)).toEqual(manyEntries.at(-1))
  setItem.mockImplementationOnce(() => { throw new DOMException('Storage full', 'QuotaExceededError') })
  expect(() => writePingCache([cached], storage)).not.toThrow()
  expect(readPingCache(storage)).toEqual([])
})
