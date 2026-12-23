import { describe, expect, it } from 'vitest'
import { reconcileSubscription, type SubscriptionSnapshot } from '../../../src/main/catalog/reconcile.js'
import { MAX_NODES_PER_SOURCE } from '../../../src/shared/contracts.js'
import { node, proxy, source } from './fixture.js'

function snapshot(result: ReturnType<typeof reconcileSubscription>): SubscriptionSnapshot {
  if (typeof result === 'string') throw new Error(result)
  return result
}

describe('exact node reconciliation', () => {
  it('retains existing IDs and distinguishes case, whitespace, and sources', () => {
    const a = source(1)
    const b = source(2)
    const old = node(3, a, 'Edge')
    const result = snapshot(reconcileSubscription(a, [proxy('Edge', { port: 444 }), proxy('edge'), proxy('Edge ')], [old], new Set()))
    expect(result.nodes.map(({ name }) => name)).toEqual(['Edge', 'edge', 'Edge '])
    expect(result.nodes[0]).toMatchObject({ id: old.id, rawMapping: { port: 444 }, sourceStatus: 'present' })
    const peer = snapshot(reconcileSubscription(b, [proxy('edge')], [], new Set())).nodes[0]
    expect(new Set([...result.nodes.map(({ id }) => id), peer.id]).size).toBe(4)
    expect(snapshot(reconcileSubscription(a, [proxy('edge')], [], new Set())).nodes[0].id).toBe(result.nodes[1].id)
    expect(old.rawMapping.port).toBe(443)
  })

  it('folds duplicates without a chosen config and recovers the same identity from missing or ambiguous', () => {
    const origin = source(1)
    const old = node(2, origin, 'Stable')
    const bound = new Set([old.id])
    const ambiguous = snapshot(reconcileSubscription(origin, [proxy('Stable'), proxy('Stable', { port: 444 })], [old], bound))
    expect(ambiguous.nodes).toEqual([{ id: old.id, sourceId: origin.id, name: 'Stable', sourceStatus: 'ambiguous', rawMapping: {} }])
    const missing = snapshot(reconcileSubscription(origin, [proxy('Stable ')], ambiguous.nodes, bound))
    expect(missing.nodes.map(({ id, name, sourceStatus }) => ({ id, name, sourceStatus }))).toEqual([
      { id: expect.not.stringMatching(old.id), name: 'Stable ', sourceStatus: 'present' },
      { id: old.id, name: 'Stable', sourceStatus: 'missing' },
    ])
    for (const previous of [ambiguous.nodes, missing.nodes]) {
      const restored = snapshot(reconcileSubscription(origin, [proxy('Stable', { port: 445 })], previous, bound))
      expect(restored.nodes).toEqual([{ ...old, rawMapping: proxy('Stable', { port: 445 }) }])
    }
  })

  it('does not silently trim a bound missing identity to fit an incoming source at capacity', () => {
    const origin = source(1)
    const old = node(2, origin, 'Unavailable')
    const full = Array.from({ length: MAX_NODES_PER_SOURCE }, (_, i) => proxy(`Active ${i}`))
    expect(reconcileSubscription(origin, full, [old], new Set([old.id]))).toBe('SUBSCRIPTION_LIMIT')
    const freed = snapshot(reconcileSubscription(origin, full, [old], new Set()))
    expect(freed.nodes).toHaveLength(MAX_NODES_PER_SOURCE)
    expect(freed.nodes.some(({ id }) => id === old.id)).toBe(false)
    expect(reconcileSubscription(origin, [...full, full[0]], [], new Set())).toBe('SUBSCRIPTION_LIMIT')
    expect(reconcileSubscription({ ...origin, skippedCount: 1 }, full, [], new Set())).toBe('SUBSCRIPTION_LIMIT')
    expect(snapshot(reconcileSubscription({ ...origin, skippedCount: 1 }, full.slice(1), [], new Set())).nodes).toHaveLength(MAX_NODES_PER_SOURCE - 1)
    expect(old.sourceStatus).toBe('present')
  })

  it.each([
    { problem: 'empty payload', proxies: [] },
    { problem: 'blank name', proxies: [proxy(' ')] },
    { problem: 'blank protocol', proxies: [proxy('Normal', { type: ' ' })] },
    { problem: 'non-finite field', proxies: [proxy('Normal', { port: Infinity })] },
  ])('rejects $problem as source failure', ({ proxies }) => {
    expect(reconcileSubscription(source(1), proxies, [], new Set())).toBe('SUBSCRIPTION_FORMAT')
  })
})
