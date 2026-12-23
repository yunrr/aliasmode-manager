import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react'
import type { ManagerStateDto } from '../shared/contracts'
import type { RendererAdapter } from './adapter'

const REFRESH_INTERVAL = 60_000

// The main process owns scheduling. The renderer only refreshes committed snapshots.
export function useSubscriptionSync(adapter: RendererAdapter, enabled: boolean, running: RefObject<boolean>, publish: (state: ManagerStateDto) => void) {
  const generation = useRef(0)
  const pending = useRef(false)
  const invalidate = useCallback(() => { generation.current++ }, [])
  useLayoutEffect(() => {
    if (!enabled) return
    async function refresh() {
      if (pending.current || running.current || document.hidden) return
      const requestGeneration = generation.current
      pending.current = true
      try {
        const result = await adapter.getState()
        if (result.ok && !running.current && generation.current === requestGeneration) publish(result.value)
      } catch {
        // A best-effort read failure must not hide the last good state or block edits.
      } finally {
        pending.current = false
      }
    }
    window.addEventListener('focus', refresh)
    const interval = window.setInterval(refresh, REFRESH_INTERVAL)
    return () => {
      invalidate()
      window.removeEventListener('focus', refresh)
      window.clearInterval(interval)
    }
  }, [adapter, enabled, invalidate, publish, running])
  return invalidate
}
