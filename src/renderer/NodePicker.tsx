import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { useVirtualizer } from '@tanstack/react-virtual'
import { Check, ChevronRight, Search, X } from 'lucide-react'
import type { BindingDto, NodeDto, SourceDto } from '../shared/contracts'
import { nodeIssueText, useNodeSearch } from './model'
import { NodeCondition, NodeIdentity, SourceFilters } from './Nodes'
import { BatchPing, PingControl, PingValue } from './NodePing'
import { NodeSortHeader } from './NodeSortHeader'
import type { NodePing } from './node-ping'
import { nodeProtocolLabel, useNodeSort } from './node-sort'

interface NodePickerProps {
  binding: BindingDto | null
  nodes: NodeDto[]
  sources: SourceDto[]
  synthetic: boolean
  busy: boolean
  blocked: boolean
  applyReason?: string | null
  ping: NodePing
  error: string | null
  onSelect: (nodeId: string) => void
  onClose: () => void
  onRestoreFocus: () => void
}

export function NodePicker(props: NodePickerProps) {
  return <Dialog.Root open={props.binding !== null} onOpenChange={open => { if (!open && !props.busy) props.onClose() }}>
    {props.binding && <PickerContent key={props.binding.id} {...props} binding={props.binding} />}
  </Dialog.Root>
}

function PickerContent({ binding, nodes, sources, synthetic, busy, blocked, applyReason, ping, error, onSelect, onClose, onRestoreFocus }: NodePickerProps & { binding: BindingDto }) {
  const { all, filtered, query, searching, sourceId, setQuery, setSource } = useNodeSearch(nodes, sources)
  const [selectedId, setSelectedId] = useState<string | null>(binding.nodeId)
  const [activeId, setActiveId] = useState<string | null>(null)
  const { rows, sort, toggleSort } = useNodeSort(filtered, ping.rows)
  const scrollRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const listId = useId()
  const virtualizer = useVirtualizer({ count: rows.length, getScrollElement: () => scrollRef.current,
    estimateSize: () => 64, overscan: 5, initialRect: { width: 700, height: 350 } })
  const items = virtualizer.getVirtualItems()
  const selected = useMemo(() => all.find(node => node.id === selectedId), [all, selectedId])
  const activeIndex = useMemo(() => activeId === null ? -1 : rows.findIndex(node => node.id === activeId), [rows, activeId])
  const activeRendered = items.some(item => item.index === activeIndex)
  const selectedReason = selected && (nodeIssueText(selected)?.title ?? selected.disabledReason)
  const isVisible = useMemo(() => filtered.some(node => node.id === selectedId), [filtered, selectedId])
  const canSelect = !busy && !blocked && !searching && isVisible && !selected?.disabledReason
  const pingIds = useMemo(() => filtered.filter(node => ping.eligible.has(node.id)).map(node => node.id), [filtered, ping.eligible])
  useLayoutEffect(() => {
    if (activeIndex >= 0) virtualizer.scrollToIndex(activeIndex, { align: 'auto' })
  }, [activeId, activeIndex, virtualizer])
  function moveActive(direction: 'next' | 'previous' | 'first' | 'last') {
    let index = direction === 'first' ? 0 : direction === 'last' || (direction === 'previous' && activeIndex === -1) ? rows.length - 1 : activeIndex + (direction === 'next' ? 1 : -1)
    const step = direction === 'previous' || direction === 'last' ? -1 : 1
    while (index >= 0 && index < rows.length && rows[index].disabledReason) index += step
    if (index >= 0 && index < rows.length) {
      setActiveId(rows[index].id)
      setSelectedId(rows[index].id)
      if (index === activeIndex) virtualizer.scrollToIndex(index, { align: 'auto' })
    }
  }
  function resetActive() {
    setActiveId(null)
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }
  return <Dialog.Portal>
    <Dialog.Overlay className="dialog-overlay" />
    <Dialog.Content className="dialog picker-dialog" onOpenAutoFocus={event => { event.preventDefault(); searchRef.current?.focus() }}
      onEscapeKeyDown={event => { if (busy) event.preventDefault() }} onInteractOutside={event => event.preventDefault()}
      onCloseAutoFocus={event => { event.preventDefault(); onRestoreFocus() }}>
      <header className="dialog-header">
        <div><div className="eyebrow">ASSIGN A NODE {synthetic && <span className="tiny-demo">合成预览</span>}</div>
          <Dialog.Title>为 <span className="mono">{binding.port}</span> 选择节点</Dialog.Title>
          <Dialog.Description>{synthetic
            ? '绑定仅保存在内存中，不会启动内核。'
            : '保存后将根据独立内核的状态应用绑定。若需重启，现有连接会短暂中断；若本次已手动停止，保存不会自动启动内核。'}一个节点可以分配给多个端口。</Dialog.Description></div>
        <Dialog.Close className="icon-button" aria-label="关闭节点选择器" disabled={busy}><X size={19} /></Dialog.Close>
      </header>
      <div className="picker-body">
        <SourceFilters sources={sources} sourceId={sourceId} count={all.length} onSelect={id => { setSource(id); resetActive() }} />
        <section className="picker-results" aria-label="节点结果">
          <div className="search-box"><Search size={17} /><input ref={searchRef} value={query} placeholder="搜索节点或订阅…" aria-label="搜索节点或订阅"
            role="combobox" aria-expanded="true" aria-autocomplete="list" aria-controls={listId} aria-activedescendant={activeRendered ? `${listId}-${activeId}` : undefined}
            onChange={event => { setQuery(event.target.value); resetActive() }} onKeyDown={event => {
              if (event.nativeEvent.isComposing) return
              if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) && !searching) { event.preventDefault(); moveActive(event.key === 'ArrowDown' ? 'next' : event.key === 'ArrowUp' ? 'previous' : event.key === 'Home' ? 'first' : 'last') }
              if (event.key === 'Enter' && selected && canSelect) { event.preventDefault(); onSelect(selected.id) }
            }} />
            {query ? <button className="icon-button small" aria-label="清空搜索" onClick={() => { setQuery(''); resetActive(); searchRef.current?.focus() }}><X size={14} /></button> : <kbd>⌕</kbd>}
          </div>
          <div className="result-meta"><span role="status" aria-live="polite">{filtered.length} 个节点{searching ? ' · 搜索中…' : ''}</span><span>名称、订阅 · 不区分大小写</span></div>
          <div className="picker-ping ping-toolbar">
            <PingControl ping={ping} nodeId={!searching && isVisible ? selectedId : null} target="选择器中的节点" kind="node" />
            <BatchPing ping={ping} ids={pingIds} searching={searching} />
            <div role="status" aria-atomic="true" className={ping.summary ? 'context-note ping-summary' : 'sr-only'}>{ping.summary}</div>
          </div>
          <NodeSortHeader sort={sort} onSort={column => {
            toggleSort(column)
            if (activeIndex < 0 && scrollRef.current) scrollRef.current.scrollTop = 0
          }} />
          <div ref={scrollRef} className="node-scroll" id={listId} role="listbox" aria-label="可分配节点" aria-busy={searching}>
            <div className="virtual-space" role="presentation" style={{ height: virtualizer.getTotalSize() }}>
              {items.map(item => {
                const node = rows[item.index]
                const result = ping.rows.get(node.id)
                const resultId = result ? `${listId}-ping-${node.id}` : undefined
                const reason = nodeIssueText(node)?.title ?? node.disabledReason
                return <div key={node.id} id={`${listId}-${node.id}`} role="option" aria-selected={selectedId === node.id}
                  aria-disabled={!!node.disabledReason} aria-label={`${node.name}，${node.subscription}，${reason ?? '可分配'}，${node.boundPortCount} 个端口`}
                  aria-describedby={resultId} aria-posinset={item.index + 1} aria-setsize={rows.length}
                  className={`node-row picker-columns ${selectedId === node.id ? 'is-selected' : ''} ${activeId === node.id ? 'is-active' : ''} ${node.disabledReason ? 'is-disabled' : ''}`}
                  style={{ height: item.size, transform: `translateY(${item.start}px)` }} onClick={() => { if (!node.disabledReason && !busy && !searching) { setSelectedId(node.id); setActiveId(node.id); searchRef.current?.focus() } }}>
                  <div className="node-identity"><span className={`selection-dot ${selectedId === node.id ? 'checked' : ''}`}>{selectedId === node.id && <Check size={11} />}</span><NodeIdentity node={node} /></div>
                  <span className="protocol">{nodeProtocolLabel(node)}</span><NodeCondition node={node} />
                  <span className="bound-count mono">{node.boundPortCount > 0 ? <>{node.boundPortCount}<small>端口</small></> : '—'}</span>
                  <PingValue id={resultId} result={result} className="picker-ping-value" />
                </div>
              })}
            </div>
          </div>
          {!filtered.length && <div className="empty-results picker-empty"><Search size={29} /><h3>{all.length ? '没有匹配的节点' : '暂无节点'}</h3><p>{all.length ? '试试其他关键词，或切换到全部订阅。' : synthetic ? '合成目录为空；未读取真实订阅。' : '请先在订阅管理中添加订阅。'}</p><button className="button subtle" onClick={() => { setQuery(''); setSource('all'); resetActive(); searchRef.current?.focus() }}>清除筛选</button></div>}
          <div className="keyboard-hint"><span><kbd>↑</kbd><kbd>↓</kbd> 选择</span><span><kbd>Enter</kbd> 确认</span><span><kbd>Esc</kbd> 关闭</span><span className="push-right">已虚拟化 · 仅渲染可见节点</span></div>
        </section>
      </div>
      {applyReason && <div role="status" className="context-note">{applyReason}</div>}
      {error && <div role="alert" className="inline-error">{error}</div>}
      <footer className="dialog-footer"><div className="selection-summary"><span className="section-label">当前选择</span><strong>{selected?.name ?? '尚未选择节点'}</strong>{selectedReason && <small className="warning-text">{selectedReason}</small>}</div>
        <button className="button subtle" onClick={onClose} disabled={busy}>取消</button><button className="button primary" disabled={!canSelect} onClick={() => { if (selected && canSelect) onSelect(selected.id) }}>{busy ? '保存草稿…' : '确认分配'}<ChevronRight size={16} /></button></footer>
    </Dialog.Content>
  </Dialog.Portal>
}
