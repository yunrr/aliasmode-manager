import type { SourceRecord } from '../../shared/state.js'

const MINUTE_MS = 60_000
const RETRY_DELAY_MS = 5 * MINUTE_MS

export function createSubscriptionScheduler() {
  const retries = new Map<string, { lastReadAt: string; retryAt: number }>()
  let timer: ReturnType<typeof setInterval> | undefined

  return {
    start(check: () => void) {
      timer ??= setInterval(check, MINUTE_MS).unref()
    },
    stop() {
      clearInterval(timer)
      timer = undefined
      retries.clear()
    },
    nextDue(sources: readonly SourceRecord[], now = Date.now()): SourceRecord | undefined {
      const disabledOrRemoved = new Set(retries.keys())
      let next: SourceRecord | undefined
      let earliest = Infinity
      for (const source of sources) {
        const { id, autoUpdateMinutes, lastReadAt } = source
        if (!autoUpdateMinutes) continue
        disabledOrRemoved.delete(id)
        let eligibleAt = Date.parse(lastReadAt) + autoUpdateMinutes * MINUTE_MS
        const retry = retries.get(id)
        if (retry?.lastReadAt === lastReadAt) {
          // Keep the new due time even after backoff expires so old, repeatedly
          // failing sources cannot jump ahead of other already-due sources.
          eligibleAt = Math.max(eligibleAt, retry.retryAt)
        } else if (retry) retries.delete(id) // A manual read may have recovered the source.
        if (eligibleAt <= now && eligibleAt < earliest) {
          earliest = eligibleAt
          next = source
        }
      }
      for (const id of disabledOrRemoved) retries.delete(id)
      return next
    },
    defer({ id, lastReadAt }: SourceRecord, now = Date.now()) {
      retries.set(id, { lastReadAt, retryAt: now + RETRY_DELAY_MS })
    },
  }
}
