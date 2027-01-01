import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type Ref } from 'react'
import { ChevronDown, ChevronUp, CircleAlert, Clock3, GripVertical, Network, Pencil, Plus, Search, Trash2 } from 'lucide-react'
import type { BindingDto, ManagerStateDto, StandaloneStatus } from '../shared/contracts'
import { moveBindingOrder } from '../shared/binding-order'
import { bindingIssue, sourceStatus } from './model'
import { BatchPing, PingControl } from './NodePing'
import type { NodePing } from './node-ping'
import type { RendererAdapter } from './adapter'

type Move = Omit<Parameters<RendererAdapter['moveBinding']>[0], 'expectedRevision'>

interface PortsProps {
  state: ManagerStateDto
  runtime?: StandaloneStatus
  synthetic: boolean
  busy: boolean
  busyReason: string
  applyPending: boolean
  ping: NodePing
  onAdd: (button: HTMLButtonElement) => void
  onEdit: (binding: BindingDto, button: HTMLButtonElement) => void
  onDelete: (binding: BindingDto, button: HTMLButtonElement) => void
  onPicker: (binding: BindingDto, button: HTMLButtonElement) => void
  onMove: (move: Move) => void
  groupFilter: string | null
  onGroupFilter: (group: string | null) => void
  selectedGroupButton: Ref<HTMLButtonElement>
  onRename: (from: string, button: HTMLButtonElement) => void
}

interface PortHeadingProps {
  onAdd: (button: HTMLButtonElement) => void
  disabled: boolean
  reason?: string
  onExport: () => void
  exportUnavailableReason?: string
  exportPending: boolean
}

export function PortHeading({ onAdd, disabled, reason, onExport, exportUnavailableReason, exportPending }: PortHeadingProps) {
  return <section className="page-heading port-heading">
    <div><div className="eyebrow">PORT ALLOCATION</div><h1>每个端口，都有明确的去向<span className="title-dot">.</span></h1><p>管理端口、固定节点与顺序；独立运行状态和控制位于设置。</p></div>
    <div className="heading-actions">
      <button type="button" className="button subtle" title={exportUnavailableReason} disabled={!!exportUnavailableReason}
        aria-disabled={exportPending || undefined} onClick={onExport}>导出到剪贴板</button>
      <button type="button" className="button primary" title={reason} disabled={disabled} onClick={event => onAdd(event.currentTarget)}><Plus size={16} aria-hidden="true" />添加端口</button>
    </div>
  </section>
}

export function Ports({ state, runtime, synthetic, busy, busyReason, applyPending, ping, onAdd, onEdit, onDelete, onPicker, onMove, groupFilter, onGroupFilter, selectedGroupButton, onRename }: PortsProps) {
  const [filter, setFilter] = useState<'all' | 'bound' | 'anomaly'>('all')
  const [search, setSearch] = useState('')
  const sortHint = useId()
  const renameHint = useId()
  const drag = useRef<{ bindingId: string; revision: number; selection: string } | null>(null)
  const [dropTarget, setDropTarget] = useState<Pick<Move, 'anchorId' | 'position'> | null>(null)
  const moveFocus = useRef<HTMLButtonElement | null>(null)
  useLayoutEffect(() => {
    if (busy) return
    const button = moveFocus.current
    moveFocus.current = null
    // Reparenting a keyed row can drop focus. Do not steal a subsequent focus change.
    if (button?.isConnected && document.activeElement === document.body) button.focus()
  }, [busy, state.revision])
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
  useEffect(() => { if (selectedGroup !== groupFilter) onGroupFilter(selectedGroup) }, [groupFilter, onGroupFilter, selectedGroup])
  const filteredByGroup = selectedGroup === null
    ? annotated
    : annotated.filter(({ binding }) => (binding.group ?? '') === selectedGroup)
  const query = search.trim().toLocaleLowerCase()
  const rows = filteredByGroup.filter(({ binding, issue }) => (filter !== 'bound' || binding.nodeId) && (filter !== 'anomaly' || issue)
    && (`${binding.port} ${binding.label} ${binding.draftTarget?.nodeName ?? ''}`.toLocaleLowerCase().includes(query)
      || binding.group?.toLocaleLowerCase().includes(query) || binding.description?.toLocaleLowerCase().includes(query)))
  const selection = JSON.stringify([selectedGroup, filter, query])
  const canSort = !busy && !applyPending && rows.length > 1
  function clearDrag() { drag.current = null; setDropTarget(null) }
  function dragMove(event: DragEvent<HTMLTableRowElement>, anchorId: string): Move | null {
    const source = drag.current
    if (!canSort || !source || source.revision !== state.revision || source.selection !== selection || source.bindingId === anchorId) return null
    const { top, height } = event.currentTarget.getBoundingClientRect()
    const position = event.clientY < top + height / 2 ? 'before' : 'after'
    const reordered = moveBindingOrder(state.portBindings, source.bindingId, anchorId, position)
    if (!reordered || reordered === state.portBindings) return null
    return { bindingId: source.bindingId, anchorId, position }
  }
  function moveByRow(button: HTMLButtonElement, bindingId: string, visibleAnchor: string | undefined, position: Move['position']) {
    if (!canSort || !visibleAnchor) return
    if (document.activeElement === button) moveFocus.current = button
    onMove({ bindingId, anchorId: visibleAnchor, position })
  }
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
        {groupButtons.map(group => {
          const name = group.value
          const rename = name ? (button: HTMLButtonElement) => { if (!busy) onRename(name, button) } : undefined
          return <button key={name === null ? 'all' : `group:${name}`} type="button" className="port-group-button" aria-pressed={selectedGroup === name}
            ref={selectedGroup === name ? selectedGroupButton : undefined}
            aria-label={`${group.name}，${group.count} 个端口`} aria-keyshortcuts={rename ? 'F2' : undefined}
            aria-describedby={rename ? renameHint : undefined} title={group.name} onClick={() => onGroupFilter(name)}
            onDoubleClick={rename && (event => rename(event.currentTarget))}
            onKeyDown={rename && (event => { if (event.key === 'F2') { event.preventDefault(); rename(event.currentTarget) } })}>
            <span>{group.name}</span><small>{group.count}</small>
          </button>
        })}
      </div>
      {groupButtons.some(group => !!group.value) && <div className="port-group-tools">
        <span id={renameHint}>双击分组或按 F2 重命名。</span>
        {selectedGroup && <button type="button" className="button subtle" disabled={busy} onClick={event => onRename(selectedGroup, event.currentTarget)}>
          <Pencil size={14} aria-hidden="true" />重命名分组
        </button>}
      </div>}
      <div className="table-toolbar"><div className="table-tabs secondary-tabs" role="group" aria-label="状态筛选">
        <button aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>全部状态 <span>{filteredByGroup.length}</span></button>
        <button aria-pressed={filter === 'bound'} onClick={() => setFilter('bound')}>已绑定 <span>{filteredByGroup.filter(row => row.binding.nodeId).length}</span></button>
        <button aria-pressed={filter === 'anomaly'} onClick={() => setFilter('anomaly')}>需关注 <span>{filteredByGroup.filter(row => row.issue).length}</span></button>
      </div><label className="port-search"><Search size={15} aria-hidden="true" /><input type="search" aria-label="搜索端口、名称或描述" value={search} onChange={event => setSearch(event.target.value)} placeholder="搜索端口、名称或描述" /></label><BatchPing ping={ping} ids={batch} /></div>
      <p id={sortHint} className="sr-only">按当前可见端口排序。可拖动手柄，也可用上移或下移按钮。</p>
      <div className="port-table-scroll" tabIndex={0} role="region" aria-label="可滚动的端口列表"><table className="port-table"><colgroup><col className="col-port-order" /><col className="col-port" /><col className="col-draft" /><col className="col-active" /><col className="col-status" /><col className="col-actions" /></colgroup><thead><tr><th>排序</th><th>端口 / 名称</th><th>草稿目标</th><th>本机监听</th><th>草稿状态</th><th className="align-right">操作</th></tr></thead><tbody onDragLeave={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDropTarget(null) }}>
        {rows.map(({ binding, node, issue }, index) => {
          const anomaly = !node ? '目标待确认' : node.sourceStatus !== 'present' ? sourceStatus[node.sourceStatus] : '配置受限'
          const above = rows[index - 1]?.binding.id
          const below = rows[index + 1]?.binding.id
          const highlight = canSort && drag.current?.revision === state.revision && drag.current.selection === selection && dropTarget?.anchorId === binding.id ? dropTarget.position : undefined
          return <tr key={binding.id} data-port={binding.port} data-drop-position={highlight} className={issue ? 'attention-row' : undefined}
            onDragOver={event => {
              const move = dragMove(event, binding.id)
              if (move) { event.preventDefault(); event.dataTransfer.dropEffect = 'move' }
              setDropTarget(current => move && current?.anchorId === move.anchorId && current.position === move.position ? current : move)
            }}
            onDrop={event => {
              const move = dragMove(event, binding.id)
              clearDrag()
              if (move) { event.preventDefault(); onMove(move) }
            }}>
            <td className="port-order-cell"><div className="port-order-controls">
              <span className="port-drag-handle" draggable={canSort} aria-hidden="true" title={canSort ? '拖动以调整端口顺序' : undefined} onDragStart={event => {
                if (!canSort) { event.preventDefault(); return }
                drag.current = { bindingId: binding.id, revision: state.revision, selection }
                event.dataTransfer.effectAllowed = 'move'
                event.dataTransfer.setData('text/plain', String(binding.port))
              }} onDragEnd={clearDrag}><GripVertical size={15} /></span>
              <div className="port-order-buttons">
                <button type="button" aria-label={`上移端口 ${binding.port}`} aria-describedby={sortHint} aria-disabled={!canSort || !above} onClick={event => moveByRow(event.currentTarget, binding.id, above, 'before')}><ChevronUp size={13} aria-hidden="true" /></button>
                <button type="button" aria-label={`下移端口 ${binding.port}`} aria-describedby={sortHint} aria-disabled={!canSort || !below} onClick={event => moveByRow(event.currentTarget, binding.id, below, 'after')}><ChevronDown size={13} aria-hidden="true" /></button>
              </div>
            </div></td>
            <td><div className="port-number"><span className={`port-dot ${binding.nodeId ? '' : 'unbound'}`} /><span className="mono">{binding.port}</span></div><span className="port-label" title={binding.label}>{binding.label || '未命名端口'}</span>{binding.description && <span className="port-description" title={binding.description}>{binding.description}</span>}{binding.group && <span className="port-group-membership" title={`分组：${binding.group}`}>分组：{binding.group}</span>}</td>
            <td><button className="draft-target" aria-label={`为端口 ${binding.port} 选择节点`} title={busy ? busyReason : undefined} disabled={busy} onClick={event => onPicker(binding, event.currentTarget)}><div><strong className={!binding.draftTarget ? 'muted' : ''}>{binding.draftTarget?.nodeName ?? (binding.nodeId ? '已有绑定 · 目标待确认' : '选择一个节点')}</strong><small>{binding.draftTarget?.sourceName ?? (binding.nodeId ? '请核对节点目录' : '空端口 · 不生成监听器')}</small></div><ChevronDown size={14} aria-hidden="true" /></button></td>
            <td><div className="active-port">{runtime ? active.has(binding.port) ? <><strong>{synthetic ? runtime.pendingChanges ? '模拟旧配置监听' : '模拟监听' : runtime.pendingChanges ? '旧配置监听' : '已核验监听'}</strong><small>不代表出口已验证</small></> : '未报告监听' : '状态待确认'}</div></td>
            <td><span className={`status-pill${issue ? ' warning' : ''}`} title={issue ?? undefined}>{issue ? <CircleAlert size={12} aria-hidden="true" /> : binding.nodeId ? <Clock3 size={12} aria-hidden="true" /> : <span className="tiny-dot" />}{issue ? anomaly : binding.nodeId ? '已有绑定' : '未绑定'}</span>{issue && <span className="status-caption">已保留绑定</span>}</td>
            <td className="align-right"><div className="row-actions">
              <button className="icon-button row-action" aria-label={`编辑端口 ${binding.port}`} title={busy ? busyReason : '编辑端口号、名称、描述和分组'} disabled={busy} onClick={event => onEdit(binding, event.currentTarget)}><Pencil size={15} aria-hidden="true" /></button>
              <PingControl ping={ping} nodeId={binding.nodeId} target={`端口 ${binding.port} 的草稿目标`} kind="port" />
              <button className="icon-button row-action" aria-label={`删除端口 ${binding.port}`} title={busy ? busyReason : '删除草稿端口（需要确认）'} disabled={busy} onClick={event => onDelete(binding, event.currentTarget)}><Trash2 size={15} aria-hidden="true" /></button>
            </div></td>
          </tr>
        })}
      </tbody></table></div>
      {!rows.length && <div className="state-card compact"><Network size={30} aria-hidden="true" /><h2>{annotated.length ? '没有匹配的端口' : '从第一个稳定端口开始'}</h2><p>{annotated.length ? '调整筛选或搜索词，草稿仍然保留。' : '手动指定一个端口，再选择它的节点。空端口不会创建监听器。'}</p><button className="button subtle" disabled={!annotated.length && busy} onClick={event => { if (annotated.length) { setFilter('all'); onGroupFilter(null); setSearch('') } else onAdd(event.currentTarget) }}>{annotated.length ? '清除筛选' : '添加第一个端口'}</button></div>}
      <div className="table-footnote"><span><span className="mini-square" />仅回环地址 <code>127.0.0.1</code> · mixed · UDP 关闭</span><span>工作空间 r{state.revision}</span></div>
    </section>
    {annotated.length > 0 && <p className="ping-port-note">Ping 测的是草稿目标；批量自动去重。结果不验证端口监听或配置生效。</p>}
  </>
}
