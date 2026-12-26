import { useEffect, useMemo, useState } from 'react'
import { ChevronDown, CircleAlert, Clock3, Network, Pencil, Plus, Search, Trash2 } from 'lucide-react'
import type { BindingDto, ManagerStateDto, StandaloneStatus } from '../shared/contracts'
import { bindingIssue, sourceStatus } from './model'
import { BatchPing, PingControl } from './NodePing'
import type { NodePing } from './node-ping'

interface PortsProps {
  state: ManagerStateDto
  runtime?: StandaloneStatus
  synthetic: boolean
  busy: boolean
  busyReason: string
  ping: NodePing
  onAdd: (button: HTMLButtonElement) => void
  onEdit: (binding: BindingDto, button: HTMLButtonElement) => void
  onDelete: (binding: BindingDto, button: HTMLButtonElement) => void
  onPicker: (binding: BindingDto, button: HTMLButtonElement) => void
}

export function PortHeading({ onAdd, disabled, reason }: { onAdd: (button: HTMLButtonElement) => void; disabled: boolean; reason?: string }) {
  return <section className="page-heading"><div><div className="eyebrow">PORT ALLOCATION</div><h1>每个端口，都有明确的去向<span className="title-dot">.</span></h1><p>编辑本地端口草稿；重启独立内核后才应用。</p></div><button className="button primary" title={reason} disabled={disabled} onClick={event => onAdd(event.currentTarget)}><Plus size={16} aria-hidden="true" />添加端口</button></section>
}

export function Ports({ state, runtime, synthetic, busy, busyReason, ping, onAdd, onEdit, onDelete, onPicker }: PortsProps) {
  const [filter, setFilter] = useState<'all' | 'bound' | 'anomaly'>('all')
  const [groupFilter, setGroupFilter] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const byId = useMemo(() => new Map(state.nodes.map(node => [node.id, node])), [state.nodes])
  const active = new Set(runtime?.ports)
  const annotated = state.portBindings.map(binding => {
    const node = binding.nodeId ? byId.get(binding.nodeId) : undefined
    return { binding, node, issue: bindingIssue(binding, node) }
  })
  const groupCounts = new Map<string, number>()
  for (const { binding } of annotated) {
    const group = binding.group ?? ''
    groupCounts.set(group, (groupCounts.get(group) ?? 0) + 1)
  }
  const selectedGroup = groupFilter !== null && groupCounts.has(groupFilter) ? groupFilter : null
  useEffect(() => { if (selectedGroup !== groupFilter) setGroupFilter(selectedGroup) }, [groupFilter, selectedGroup])
  const filteredByGroup = selectedGroup === null
    ? annotated
    : annotated.filter(({ binding }) => (binding.group ?? '') === selectedGroup)
  const query = search.trim().toLocaleLowerCase()
  const rows = filteredByGroup.filter(({ binding, issue }) => (filter !== 'bound' || binding.nodeId) && (filter !== 'anomaly' || issue)
    && (`${binding.port} ${binding.label} ${binding.draftTarget?.nodeName ?? ''}`.toLocaleLowerCase().includes(query)
      || binding.group?.toLocaleLowerCase().includes(query)))
  const batch = [...new Set(rows.flatMap(({ binding }) => binding.nodeId && ping.eligible.has(binding.nodeId) ? [binding.nodeId] : []))]
  const groupButtons: { value: string | null; name: string; count: number }[] = [
    { value: null, name: '全部', count: annotated.length },
  ]
  for (const [group, count] of groupCounts) {
    if (group === '') continue
    const quote = group === '全部' || group === '未分组' || group.startsWith('分组「')
    groupButtons.push({ value: group, name: quote ? `分组「${group}」` : group, count })
  }
  const ungroupedCount = groupCounts.get('')
  if (ungroupedCount) groupButtons.push({ value: '', name: '未分组', count: ungroupedCount })
  return <>
    <section className="allocation-panel" aria-label="端口分配列表">
      <div className="port-groups" role="group" aria-label="端口分组">
        {groupButtons.map(group => <button key={group.value === null ? 'all' : `group:${group.value}`} type="button" className="port-group-button" aria-pressed={selectedGroup === group.value} aria-label={`${group.name}，${group.count} 个端口`} title={group.name} onClick={() => setGroupFilter(group.value)}><span>{group.name}</span><small>{group.count}</small></button>)}
      </div>
      <div className="table-toolbar"><div className="table-tabs secondary-tabs" role="group" aria-label="状态筛选">
        <button aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>全部状态 <span>{filteredByGroup.length}</span></button>
        <button aria-pressed={filter === 'bound'} onClick={() => setFilter('bound')}>已绑定 <span>{filteredByGroup.filter(row => row.binding.nodeId).length}</span></button>
        <button aria-pressed={filter === 'anomaly'} onClick={() => setFilter('anomaly')}>需关注 <span>{filteredByGroup.filter(row => row.issue).length}</span></button>
      </div><label className="port-search"><Search size={15} aria-hidden="true" /><input type="search" aria-label="搜索端口或标签" value={search} onChange={event => setSearch(event.target.value)} placeholder="搜索端口或标签" /></label><BatchPing ping={ping} ids={batch} /></div>
      <div className="port-table-scroll" tabIndex={0} role="region" aria-label="可滚动的端口列表"><table className="port-table"><colgroup><col className="col-port" /><col className="col-draft" /><col className="col-active" /><col className="col-status" /><col className="col-actions" /></colgroup><thead><tr><th>端口 / 标签</th><th>草稿目标</th><th>本机监听</th><th>草稿状态</th><th className="align-right">操作</th></tr></thead><tbody>
        {rows.map(({ binding, node, issue }) => {
          const anomaly = !node ? '目标待确认' : node.sourceStatus !== 'present' ? sourceStatus[node.sourceStatus] : '配置受限'
          return <tr key={binding.id} data-port={binding.port} className={issue ? 'attention-row' : undefined}>
            <td><div className="port-number"><span className={`port-dot ${binding.nodeId ? '' : 'unbound'}`} /><span className="mono">{binding.port}</span></div><span className="port-label" title={binding.label}>{binding.label || '未命名端口'}</span>{binding.group && <span className="port-group-membership" title={`分组：${binding.group}`}>分组：{binding.group}</span>}</td>
            <td><button className="draft-target" aria-label={`为端口 ${binding.port} 选择节点`} title={busy ? busyReason : undefined} disabled={busy} onClick={event => onPicker(binding, event.currentTarget)}><div><strong className={!binding.draftTarget ? 'muted' : ''}>{binding.draftTarget?.nodeName ?? (binding.nodeId ? '已有绑定 · 目标待确认' : '选择一个节点')}</strong><small>{binding.draftTarget?.sourceName ?? (binding.nodeId ? '请核对节点目录' : '空端口 · 不生成监听器')}</small></div><ChevronDown size={14} aria-hidden="true" /></button></td>
            <td><div className="active-port">{runtime ? active.has(binding.port) ? <><strong>{synthetic ? runtime.pendingChanges ? '模拟旧配置监听' : '模拟监听' : runtime.pendingChanges ? '旧配置监听' : '已核验监听'}</strong><small>不代表出口已验证</small></> : '未报告监听' : '状态待确认'}</div></td>
            <td><span className={`status-pill${issue ? ' warning' : ''}`} title={issue ?? undefined}>{issue ? <CircleAlert size={12} aria-hidden="true" /> : binding.nodeId ? <Clock3 size={12} aria-hidden="true" /> : <span className="tiny-dot" />}{issue ? anomaly : binding.nodeId ? '已有绑定' : '未绑定'}</span>{issue && <span className="status-caption">已保留绑定</span>}</td>
            <td className="align-right"><div className="row-actions">
              <button className="icon-button row-action" aria-label={`编辑端口 ${binding.port}`} title={busy ? busyReason : '编辑草稿端口号和标签'} disabled={busy} onClick={event => onEdit(binding, event.currentTarget)}><Pencil size={15} aria-hidden="true" /></button>
              <PingControl ping={ping} nodeId={binding.nodeId} target={`端口 ${binding.port} 的草稿目标`} kind="port" />
              <button className="icon-button row-action" aria-label={`删除端口 ${binding.port}`} title={busy ? busyReason : '删除草稿端口（需要确认）'} disabled={busy} onClick={event => onDelete(binding, event.currentTarget)}><Trash2 size={15} aria-hidden="true" /></button>
            </div></td>
          </tr>
        })}
      </tbody></table></div>
      {!rows.length && <div className="state-card compact"><Network size={30} aria-hidden="true" /><h2>{annotated.length ? '没有匹配的端口' : '从第一个稳定端口开始'}</h2><p>{annotated.length ? '调整筛选或搜索词，草稿仍然保留。' : '手动指定一个端口，再选择它的节点。空端口不会创建监听器。'}</p><button className="button subtle" disabled={!annotated.length && busy} onClick={event => { if (annotated.length) { setFilter('all'); setGroupFilter(null); setSearch('') } else onAdd(event.currentTarget) }}>{annotated.length ? '清除筛选' : '添加第一个端口'}</button></div>}
      <div className="table-footnote"><span><span className="mini-square" />仅回环地址 <code>127.0.0.1</code> · mixed · UDP 关闭</span><span>工作空间 r{state.revision}</span></div>
    </section>
    {annotated.length > 0 && <p className="ping-port-note">Ping 测的是草稿目标；批量自动去重。结果不验证端口监听或配置生效。</p>}
  </>
}
