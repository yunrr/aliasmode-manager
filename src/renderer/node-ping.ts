import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { NodePingBatchDtoSchema, NodePingResultDtoSchema, type ManagerStateDto, type NodePingBatchDto, type NodePingResultDto, type SafeError } from '../shared/contracts'
import type { RendererAdapter, RunAction } from './adapter'
import { assignmentBlocker } from './model'
import { pingCacheIdentity, pingCacheTtl, readPingCache, validPingCache, writePingCache, type PingStorage } from './ping-cache'

export const pingAction = 'Ping'
const batchLimit = 50_000
const emptyResults: ReadonlyMap<string, PingRow> = new Map()
const statusLabels = { ok: '成功', timeout: '超时', failed: '失败', unverified: '未确认', unavailable: '不可用' } satisfies Record<NodePingResultDto['status'], string>

export type PingRow = NodePingResultDto | { status: 'pending' }
type PingKind = 'port' | 'node' | 'batch' | 'catalogBatch'
export interface NodePing {
  eligible: ReadonlySet<string>
  rows: ReadonlyMap<string, PingRow>
  pending: boolean
  summary: string
  catalogBatch: boolean
  blockReason: string | null
  start: (ids: string[], kind: PingKind) => void
}

export function pingRowLabel(result: PingRow) {
  if (result.status === 'ok') return `${result.delayMs} ms`
  return result.status === 'pending' ? '测量中' : statusLabels[result.status]
}

export function pingTotalLabel(result: PingRow) {
  return result.status === 'ok' && result.totalMs !== undefined ? `全程 ${result.totalMs} ms` : ''
}

function pingError(error: SafeError | null) {
  switch (error?.code) {
    case 'CANCELLED': return '已取消 Ping，未采用测量结果。'
    case 'REVISION_CONFLICT': return '工作空间已变化，未采用 Ping 结果。请重新载入后再测。'
    case 'BUSY': return 'Manager 正在处理另一项操作，请稍后再测。'
    case 'PORT_CONFLICT': return 'Ping 无法使用自动分配的临时端口。请检查本机临时端口是否可用后重试。'
    default: return error?.safeMessage ?? '未取得 Ping 结果，请检查独立内核状态后重试。'
  }
}

function summarize({ results }: NodePingBatchDto, ids: string[], batchMode: boolean) {
  const returned = new Set(results.map(row => row.nodeId))
  if (results.length !== ids.length || returned.size !== ids.length || ids.some(id => !returned.has(id))) return null
  if (!batchMode) {
    const total = pingTotalLabel(results[0])
    return `Ping 结果：${pingRowLabel(results[0])}${total ? ` · ${total}` : ''}。`
  }
  const counts = { ok: 0, timeout: 0, failed: 0, unverified: 0, unavailable: 0 }
  for (const result of results) counts[result.status]++
  return `批量 Ping · 本次筛选 ${ids.length} 个：${Object.entries(counts).map(([status, count]) => `${statusLabels[status as keyof typeof statusLabels]} ${count}`).join(' · ')}。`
}

export function useNodePing(adapter: RendererAdapter, state: ManagerStateDto | null, run: RunAction, blockReason: string | null, stale: boolean, synthetic: boolean, storage?: PingStorage): NodePing {
  const currentScope = useRef<{ state: ManagerStateDto; stopProgress?: () => void } | null>(null)
  useLayoutEffect(() => {
    currentScope.current = !stale && state ? { state } : null
    return () => {
      currentScope.current?.stopProgress?.()
      currentScope.current = null
    }
  }, [adapter, state, stale])
  const [session, setSession] = useState<{ state: ManagerStateDto; rows: ReadonlyMap<string, PingRow>; pending: boolean; summary: string; conflict: boolean; kind: PingKind }>()
  const eligible = useMemo(() => new Set(state?.nodes.filter(node => !assignmentBlocker(node)).map(node => node.id)), [state])
  const current = session?.state === state ? session : undefined
  const [cache, setCache] = useState(() => synthetic ? [] : readPingCache(storage))
  const identity = useMemo(() => state && !synthetic ? pingCacheIdentity(state, eligible) : new Map<string, never>(), [state, eligible, synthetic])
  const cachedRows = useMemo(() => new Map(validPingCache(cache, identity, Date.now()).map(entry => [entry.result.nodeId, entry.result])), [cache, identity])
  useLayoutEffect(() => {
    if (!state || stale || synthetic || !cache.length) return
    const prune = () => {
      const valid = validPingCache(cache, identity, Date.now())
      if (valid.length === cache.length) return
      setCache(valid)
      writePingCache(valid, storage)
    }
    prune()
    const expiry = cache.reduce((first, entry) => Math.min(first, entry.measuredAt + pingCacheTtl), Infinity)
    const timer = setTimeout(prune, Math.max(1, expiry - Date.now()))
    return () => clearTimeout(timer)
  }, [cache, identity, state, stale, storage, synthetic])
  const visible = useMemo(() => new Map<string, PingRow>([...cachedRows, ...(current?.rows ?? [])]), [cachedRows, current])

  function start(ids: string[], kind: PingKind) {
    const nodeIds = [...new Set(ids)]
    if (!state || blockReason || !nodeIds.length || nodeIds.length > batchLimit || nodeIds.some(id => !eligible.has(id))) return
    const active = currentScope.current
    if (!active || active.state !== state) return
    const scope = active
    const { state: expectedState } = scope
    const isCurrent = () => currentScope.current === scope
    const batchMode = kind === 'batch' || kind === 'catalogBatch'
    const label = batchMode ? `本次筛选 ${nodeIds.length} 个候选节点` : kind === 'port' ? '1 个草稿目标' : '1 个选定节点'
    const pendingSummary = `Ping · ${label}：${synthetic ? '正在生成模拟结果' : '正在测量'}…`
    const requested = new Set(nodeIds)
    const cached = batchMode ? validPingCache(cache, identity, Date.now()).map(entry => entry.result).filter(result => requested.has(result.nodeId)) : []
    const hits = new Set(cached.map(result => result.nodeId))
    const missing = nodeIds.filter(id => !hits.has(id))
    const remaining = batchMode ? new Set(missing) : undefined
    function finish(results: NodePingResultDto[]) {
      const summary = summarize({ results: [...cached, ...results] }, nodeIds, batchMode)
      if (!summary) { failed('Ping 返回与本次请求不符，未采用结果。'); return }
      const measuredAt = Date.now()
      if (!synthetic && results.length) {
        const measured = new Set(results.map(result => result.nodeId))
        const updated = validPingCache(cache, identity, measuredAt).filter(entry => !measured.has(entry.result.nodeId))
        for (const result of results) {
          const key = identity.get(result.nodeId)
          if (result.status === 'ok' && key) updated.push({ ...key, result, measuredAt })
        }
        setCache(updated)
        writePingCache(updated, storage)
      }
      update(hits.size ? `${summary}复用 ${hits.size} 个近期成功结果。` : summary, false, rows => {
        for (const id of hits) rows.delete(id)
        for (const result of results) {
          if (result.status === 'ok' && identity.has(result.nodeId)) rows.delete(result.nodeId)
          else rows.set(result.nodeId, result)
        }
      })
    }
    let queued: NodePingResultDto[] = []
    let frame: number | null = null
    function stopProgress() {
      if (scope.stopProgress !== stopProgress) return
      scope.stopProgress = undefined
      if (frame !== null) window.cancelAnimationFrame(frame)
      frame = null
      queued = []
    }
    function onResult(value: NodePingResultDto) {
      if (!isCurrent() || scope.stopProgress !== stopProgress) return
      const parsed = NodePingResultDtoSchema.safeParse(value)
      if (!parsed.success || !remaining?.delete(parsed.data.nodeId)) return
      queued.push(parsed.data)
      if (frame === null) frame = window.requestAnimationFrame(() => {
        frame = null
        if (!isCurrent() || scope.stopProgress !== stopProgress) return
        const results = queued
        queued = []
        update(pendingSummary, true, rows => { for (const result of results) rows.set(result.nodeId, result) })
      })
    }
    function update(summary: string, pending: boolean, apply: (rows: Map<string, PingRow>) => void, conflict = false) {
      setSession(previous => {
        const rows = new Map(previous?.state === expectedState && !conflict ? previous.rows : emptyResults)
        apply(rows)
        return { state: expectedState, rows, pending, summary: `${synthetic ? '模拟 · ' : ''}${summary}`, conflict, kind }
      })
    }
    function failed(message: string, conflict = false) {
      update(message, false, rows => { for (const id of missing) rows.delete(id) }, conflict)
    }
    if (!missing.length) { finish([]); return }
    void run(pingAction, () => {
      update(pendingSummary, true, rows => {
        for (const id of missing) rows.set(id, { status: 'pending' })
      })
      const request = { expectedRevision: expectedState.revision, nodeIds: missing }
      if (!batchMode) return adapter.pingNodes(request)
      scope.stopProgress = stopProgress
      return adapter.pingNodes(request, onResult)
    }, {
      isCurrent,
      after: batch => {
        stopProgress()
        const parsed = NodePingBatchDtoSchema.safeParse(batch)
        if (!parsed.success) { failed('Ping 返回与本次请求不符，未采用结果。'); return }
        finish(parsed.data.results)
      },
      onError: error => {
        stopProgress()
        const restored = error?.code === 'CANCELLED' && !batchMode
          && validPingCache(cache, identity, Date.now()).some(entry => requested.has(entry.result.nodeId))
        const message = pingError(error)
        failed(restored ? `${message}已恢复上次成功的缓存结果。` : message, error?.code === 'REVISION_CONFLICT')
      },
    })
  }
  return { eligible, rows: stale ? emptyResults : visible, pending: !stale && !!current?.pending,
    summary: !stale || current?.conflict ? current?.summary ?? '' : '', catalogBatch: current?.kind === 'catalogBatch', blockReason, start }
}
