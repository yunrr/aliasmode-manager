import { Activity, Loader2, RotateCw } from 'lucide-react'
import { useId } from 'react'
import { pingRowLabel, pingTotalLabel, type NodePing, type PingRow } from './node-ping'

export function PingValue({ id, result, className }: { id?: string; result?: PingRow; className?: string }) {
  const total = result && pingTotalLabel(result)
  return <span id={id} className={className ? `ping-value ${className}` : 'ping-value'} data-status={result?.status}>
    {result ? pingRowLabel(result) : '—'}
    {total && <> <small className="ping-total">{total}</small></>}
  </span>
}

export function PingControl({ ping, nodeId, target, kind }: { ping: NodePing; nodeId: string | null; target: string; kind: 'port' | 'node' }) {
  const resultId = useId()
  const result = nodeId ? ping.rows.get(nodeId) : undefined
  const measuring = result?.status === 'pending'
  const retest = !!result && !measuring
  const disabled = !nodeId ? '没有选定节点' : !ping.eligible.has(nodeId) ? '节点缺失、重名或不支持固定链路' : ping.blockReason
  const Icon = measuring ? Loader2 : retest ? RotateCw : Activity
  return <div className="ping-control">
    <button type="button" className="ping-trigger" aria-label={`${retest ? '重测 Ping' : 'Ping'} ${target}`} aria-describedby={result ? resultId : undefined}
      title={disabled ?? '在独立临时内核中测量节点延迟'} disabled={!!disabled && !ping.pending} aria-disabled={ping.pending || undefined}
      onClick={() => { if (!disabled && !ping.pending && nodeId) ping.start([nodeId], kind) }}>
      <Icon aria-hidden="true" size={13} className={measuring ? 'spin' : undefined} />{retest ? '重测' : 'Ping'}
    </button>
    {result && <PingValue id={resultId} result={result} />}
  </div>
}

export function BatchPing({ ping, ids, searching = false, inCatalog = false }: { ping: NodePing; ids: string[]; searching?: boolean; inCatalog?: boolean }) {
  const blocked = searching ? '请等待筛选完成' : !ids.length ? '当前筛选没有候选节点' : ping.blockReason
  return <button type="button" className="button subtle" title={blocked ?? '测量筛选中的候选节点；复用 30 分钟内有效的成功结果'}
    disabled={!!blocked && !ping.pending} aria-disabled={ping.pending || undefined}
    onClick={() => { if (!blocked && !ping.pending) ping.start(ids, inCatalog ? 'catalogBatch' : 'batch') }}><Activity aria-hidden="true" size={14} />批量 Ping</button>
}
