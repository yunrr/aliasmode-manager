import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ManagerStateDto, NodePingBatchDto, NodePingResultDto, SafeError } from '../shared/contracts'
import type { RendererAdapter, RunAction } from './adapter'
import { assignmentBlocker } from './model'

export const pingAction = 'Ping'
const batchLimit = 50_000
const emptyResults: ReadonlyMap<string, PingRow> = new Map()
const statusLabels = { ok: '成功', timeout: '超时', failed: '失败', unverified: '未确认', unavailable: '不可用' } satisfies Record<NodePingResultDto['status'], string>

type PingRow = NodePingResultDto | { status: 'pending' }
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

function pingError(error: SafeError | null) {
  switch (error?.code) {
    case 'CANCELLED': return '已取消 Ping，未采用测量结果。'
    case 'APPROVAL_UNAVAILABLE': return '无法显示本机确认，请从已打开的窗口重试。'
    case 'REVISION_CONFLICT': return '工作空间已变化，未采用 Ping 结果。请重新载入后再测。'
    case 'BUSY': return 'Manager 正在处理另一项操作，请稍后再测。'
    case 'PORT_CONFLICT': return 'Ping 无法使用自动分配的临时端口。请检查本机临时端口是否可用后重试。'
    default: return error?.safeMessage ?? '未取得 Ping 结果，请检查独立内核状态后重试。'
  }
}

function summarize({ results }: NodePingBatchDto, ids: string[], batchMode: boolean) {
  const returned = new Set(results.map(row => row.nodeId))
  if (results.length !== ids.length || returned.size !== ids.length || ids.some(id => !returned.has(id))) return null
  if (!batchMode) return `Ping 结果：${pingRowLabel(results[0])}。`
  const counts = { ok: 0, timeout: 0, failed: 0, unverified: 0, unavailable: 0 }
  for (const result of results) counts[result.status]++
  return `批量 Ping · 本次筛选 ${ids.length} 个：${Object.entries(counts).map(([status, count]) => `${statusLabels[status as keyof typeof statusLabels]} ${count}`).join(' · ')}。`
}

export function useNodePing(adapter: RendererAdapter, state: ManagerStateDto | null, run: RunAction, blockReason: string | null, stale: boolean, synthetic: boolean): NodePing {
  const currentState = useRef<ManagerStateDto | null>(null)
  useLayoutEffect(() => {
    currentState.current = stale ? null : state
    return () => { currentState.current = null }
  }, [state, stale])
  const [session, setSession] = useState<{ state: ManagerStateDto; rows: ReadonlyMap<string, PingRow>; pending: boolean; summary: string; conflict: boolean; kind: PingKind }>()
  const eligible = useMemo(() => new Set(state?.nodes.filter(node => !assignmentBlocker(node)).map(node => node.id)), [state])
  const current = session?.state === state ? session : undefined

  function start(ids: string[], kind: PingKind) {
    const nodeIds = [...new Set(ids)]
    if (!state || blockReason || !nodeIds.length || nodeIds.length > batchLimit || nodeIds.some(id => !eligible.has(id))) return
    const scope = state
    const isCurrent = () => currentState.current === scope
    if (!isCurrent()) return
    const batchMode = kind === 'batch' || kind === 'catalogBatch'
    const label = batchMode ? `本次筛选 ${nodeIds.length} 个候选节点` : kind === 'port' ? '1 个草稿目标' : '1 个选定节点'
    function update(summary: string, pending: boolean, apply: (rows: Map<string, PingRow>) => void, conflict = false) {
      setSession(previous => {
        const rows = new Map(previous?.state === scope && !conflict ? previous.rows : emptyResults)
        apply(rows)
        return { state: scope, rows, pending, summary: `${synthetic ? '模拟 · ' : ''}${summary}`, conflict, kind }
      })
    }
    function failed(message: string, conflict = false) {
      update(message, false, rows => { for (const id of nodeIds) rows.delete(id) }, conflict)
    }
    void run(pingAction, () => {
      update(`Ping · ${label}：${synthetic ? '正在生成模拟结果' : '等待本机确认或测量完成'}…`, true, rows => {
        for (const id of nodeIds) rows.set(id, { status: 'pending' })
      })
      return adapter.pingNodes({ expectedRevision: scope.revision, nodeIds })
    }, {
      isCurrent,
      after: batch => {
        const summary = summarize(batch, nodeIds, batchMode)
        if (!summary) { failed('Ping 返回与本次请求不符，未采用结果。'); return }
        update(summary, false, rows => { for (const result of batch.results) rows.set(result.nodeId, result) })
      },
      onError: error => failed(pingError(error), error?.code === 'REVISION_CONFLICT'),
    })
  }
  return { eligible, rows: stale ? emptyResults : current?.rows ?? emptyResults, pending: !stale && !!current?.pending,
    summary: !stale || current?.conflict ? current?.summary ?? '' : '', catalogBatch: current?.kind === 'catalogBatch', blockReason, start }
}
