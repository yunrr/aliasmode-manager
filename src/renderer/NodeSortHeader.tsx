import { ArrowDown, ArrowDownUp, ArrowUp } from 'lucide-react'
import { useId } from 'react'
import type { NodeSort, NodeSortColumn } from './node-sort'

export function NodeSortHeader({ sort, onSort, catalog = false }: { sort: NodeSort | null; onSort: (column: NodeSortColumn) => void; catalog?: boolean }) {
  const directionId = useId()
  const columns: [NodeSortColumn, string][] = [
    ['name', '节点 / 订阅'], ['protocol', '协议'], ['condition', '来源 / 配置'], ['bindings', catalog ? '草稿引用' : '绑定'], ['ping', 'Ping'],
  ]
  return <div className={`node-table-head ${catalog ? 'catalog-columns' : 'picker-columns picker-sort-head'}`} role={catalog ? 'row' : 'group'} aria-label={catalog ? undefined : '节点排序'}>
    {columns.map(([column, label]) => {
      const direction = sort?.column === column ? sort.direction : undefined
      const Icon = direction === 'ascending' ? ArrowUp : direction === 'descending' ? ArrowDown : ArrowDownUp
      return <div key={column} role={catalog ? 'columnheader' : undefined} aria-sort={catalog ? direction : undefined}>
        <button type="button" className="node-sort-button" data-direction={direction} aria-describedby={!catalog && direction ? directionId : undefined} onClick={() => onSort(column)}>
          <span>{label}</span><Icon size={11} aria-hidden="true" />
        </button>
      </div>
    })}
    {!catalog && sort && <span id={directionId} hidden>{sort.direction === 'ascending' ? '升序' : '降序'}</span>}
  </div>
}
