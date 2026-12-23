import { describe, expect, it, vi } from 'vitest'
import { createSubscriptionScheduler } from '../../../src/main/bindings/subscription-scheduler.js'
import type { SourceRecord } from '../../../src/shared/state.js'

const minute = 60_000
const now = Date.parse('2026-12-22T00:00:00.000Z')

function source(id: string, age: number, autoUpdateMinutes?: number): SourceRecord {
  return {
    id, subscriptionName: '合成源', url: 'https://fixture.example.invalid/subscription',
    groups: [], lastReadAt: new Date(now - age * minute).toISOString(),
    ...(autoUpdateMinutes === undefined ? {} : { autoUpdateMinutes }),
  }
}

describe('subscription scheduler clock', () => {
  it('only considers an explicitly enabled source at its last successful read plus interval', () => {
    const scheduler = createSubscriptionScheduler()
    const enabled = source('enabled', 14, 15)
    const sources = [source('legacy', 120), source('disabled', 120, 0), enabled]
    expect(scheduler.nextDue(sources, now)).toBeUndefined()
    expect(scheduler.nextDue(sources, now + minute)).toBe(enabled)
  })

  it('delays only the failed source and does not let it jump the queue when it becomes eligible', () => {
    const scheduler = createSubscriptionScheduler()
    const oldest = source('oldest', 120, 15)
    const waiting = source('waiting', 16, 15)
    const sources = [waiting, oldest]
    expect(scheduler.nextDue(sources, now)).toBe(oldest)
    scheduler.defer(oldest, now)
    expect(scheduler.nextDue([oldest], now + 5 * minute - 1)).toBeUndefined()
    expect(scheduler.nextDue(sources, now + minute)).toBe(waiting)
    expect(scheduler.nextDue(sources, now + 5 * minute)).toBe(waiting)
    expect(scheduler.nextDue([oldest], now + 5 * minute)).toBe(oldest)
  })

  it('discards retry history once a source is disabled or removed', () => {
    const scheduler = createSubscriptionScheduler()
    const enabled = source('enabled', 16, 15)
    scheduler.defer(enabled, now)
    expect(scheduler.nextDue([{ ...enabled, autoUpdateMinutes: 0 }], now + minute)).toBeUndefined()
    expect(scheduler.nextDue([enabled], now + minute)).toBe(enabled)
    scheduler.defer(enabled, now + minute)
    expect(scheduler.nextDue([], now + 2 * minute)).toBeUndefined()
    expect(scheduler.nextDue([enabled], now + 2 * minute)).toBe(enabled)
  })

  it('polls once per minute between start and stop even if started twice', () => {
    vi.useFakeTimers()
    try {
      const scheduler = createSubscriptionScheduler()
      const tick = vi.fn()
      scheduler.start(tick)
      scheduler.start(tick)
      vi.advanceTimersByTime(minute - 1)
      expect(tick).not.toHaveBeenCalled()
      vi.advanceTimersByTime(minute + 1)
      expect(tick).toHaveBeenCalledTimes(2)
      scheduler.stop()
      vi.advanceTimersByTime(3 * minute)
      expect(tick).toHaveBeenCalledTimes(2)
    } finally { vi.useRealTimers() }
  })
})
