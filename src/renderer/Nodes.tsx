import { useMemo, useRef } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { CircleAlert, Folder, Layers3, Search } from 'lucide-react'
import type { ManagerStateDto, SourceDto } from '../shared/contracts'
import { nodeIssueText, useNodeSearch, type PickerNode } from './model'
import { BatchPing, PingControl } from './NodePing'
import { NodeSortHeader } from './NodeSortHeader'
import type { NodePing } from './node-ping'
import { nodeConditionLabel, nodeProtocolLabel, useNodeSort } from './node-sort'

export function SourceFilters({ sources, sourceId, count, onSelect }: { sources: SourceDto[]; sourceId: string; count: number; onSelect: (id: string) => void }) {
  return <aside className="source-sidebar" aria-label="按订阅筛选">
    <p className="section-label">订阅来源</p>
    <div className="source-list">
      <button className={`source-button ${sourceId === 'all' ? 'selected' : ''}`} aria-pressed={sourceId === 'all'} onClick={() => onSelect('all')}><Layers3 size={16} aria-hidden="true" /><span>全部节点</span><span className="count">{count}</span></button>
      {sources.map(source => <button key={source.id} className={`source-button ${sourceId === source.id ? 'selected' : ''}`} aria-pressed={sourceId === source.id} onClick={() => onSelect(source.id)}>
        <Folder size={15} aria-hidden="true" /><span className="source-name" title={source.subscriptionName}>{source.subscriptionName}</span><span className="count">{source.nodeCount}</span>
      </button>)}
    </div>
    <div className="source-help"><CircleAlert size={15} aria-hidden="true" /><p>缺失、重名和不支持的节点不可新分配。</p></div>
  </aside>
}

export function NodeIdentity({ node }: { node: PickerNode }) {
  return <div><strong title={node.name}>{node.name}</strong><small title={node.subscription}>{node.subscription}</small></div>
}

export function NodeCondition({ node }: { node: PickerNode }) {
  const issue = nodeIssueText(node)
  if (issue) return <div className="node-state node-state-detailed" title={issue.title}>
    <span className="warning-text" aria-hidden="true">{issue.label}</span>
    {issue.field && <span className="warning-text" aria-hidden="true">{issue.field}</span>}
    <span className="sr-only">{issue.title}</span>
  </div>

  return <div className="node-state" title={node.disabledReason ?? undefined}>
    <span className={node.disabledReason ? 'warning-text' : 'muted'}>{nodeConditionLabel(node)}</span>
  </div>
}

export function Nodes({ state, ping, onSubscriptions }: { state: ManagerStateDto; ping: NodePing; onSubscriptions: () => void }) {
  const search = useNodeSearch(state.nodes, state.sources)
  const scroller = useRef<HTMLDivElement>(null)
  const { rows, sort, toggleSort } = useNodeSort(search.filtered, ping.rows)
  const virtual = useVirtualizer({ count: rows.length, getScrollElement: () => scroller.current, estimateSize: () => 66, overscan: 6, initialRect: { width: 820, height: 420 } })
  const ids = useMemo(() => search.filtered.filter(node => ping.eligible.has(node.id)).map(node => node.id), [search.filtered, ping.eligible])
  const batchSummary = ping.catalogBatch ? ping.summary : ''
  const resetScroll = () => { if (scroller.current) scroller.current.scrollTop = 0 }
  return <>
    <section className="page-heading"><div><div className="eyebrow">NODE CATALOG</div><h1>节点目录<span className="title-dot">.</span></h1><p>按订阅浏览、搜索与测量节点；端口引用只反映已保存的草稿。</p></div>
      <button className="button subtle" onClick={onSubscriptions}>管理订阅</button>
    </section>
    <section className="allocation-panel catalog" aria-label="节点列表">
      <SourceFilters sources={state.sources} sourceId={search.sourceId} count={search.all.length} onSelect={id => { search.setSource(id); resetScroll() }} />
      <div className="picker-results">
        <label className="search-box"><Search size={17} aria-hidden="true" /><input type="search" aria-label="搜索节点或订阅" placeholder="搜索节点或订阅…" value={search.query} onChange={event => { search.setQuery(event.target.value); resetScroll() }} /></label>
        <div className="result-meta ping-toolbar"><span role="status">{rows.length} 个节点{search.searching ? ' · 搜索中…' : ` · ${ids.length} 个 Ping 候选`}</span><BatchPing ping={ping} ids={ids} searching={search.searching} inCatalog /></div>
        <div role="status" aria-atomic="true" className={batchSummary ? 'context-note ping-summary' : 'sr-only'}>{batchSummary}</div>
        <p className="ping-catalog-note">Ping 也可测未绑定节点，不会切换正在运行的端口。批量包含本次筛选的全部候选。</p>
        <div ref={scroller} className="catalog-scroll" tabIndex={0} role="region" aria-label="可滚动节点目录">
          <div role="table" aria-label="节点状态与引用" aria-rowcount={rows.length + 1} aria-busy={search.searching} className="catalog-table">
            <NodeSortHeader catalog sort={sort} onSort={column => { toggleSort(column); resetScroll() }} />
            <div className="virtual-space" role="rowgroup" style={{ height: virtual.getTotalSize() }}>
              {virtual.getVirtualItems().map(item => {
                const node = rows[item.index]
                return <div className="node-row catalog-columns" key={node.id} role="row" aria-rowindex={item.index + 2} style={{ height: item.size, transform: `translateY(${item.start}px)` }}>
                  <div className="node-identity" role="cell"><NodeIdentity node={node} /></div><span className="protocol" role="cell">{nodeProtocolLabel(node)}</span>
                  <div role="cell"><NodeCondition node={node} /></div><span className="reference-cell" role="cell">草稿 <b>{node.boundPortCount}</b></span>
                  <div className="catalog-ping-cell" role="cell"><PingControl ping={ping} nodeId={node.id} target={`节点 ${node.name}（${node.subscription}）`} kind="node" /></div>
                </div>
              })}
            </div>
          </div>
          {!rows.length && <div className="empty-results"><Search size={28} aria-hidden="true" /><h3>{search.all.length ? '没有匹配的节点' : '暂无节点'}</h3><p>{search.all.length ? '调整关键词或订阅筛选。' : '请在订阅管理中添加订阅。'}</p>{search.all.length > 0 && <button className="button subtle" onClick={() => { search.setQuery(''); search.setSource('all'); resetScroll() }}>清除筛选</button>}</div>}
        </div>
      </div>
    </section>
  </>
}
