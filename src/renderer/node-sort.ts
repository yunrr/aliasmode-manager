import { useMemo, useState } from 'react'
import { materializationStatus, sourceStatus, type PickerNode } from './model'
import type { NodePing } from './node-ping'

export type NodeSortColumn = 'name' | 'protocol' | 'condition' | 'bindings' | 'ping'
export type NodeSort = { column: NodeSortColumn; direction: 'ascending' | 'descending' }

const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })
export const nodeProtocolLabel = (node: PickerNode) => node.protocol?.toUpperCase() ?? '—'
export const nodeConditionLabel = (node: PickerNode) => `${sourceStatus[node.sourceStatus]} · ${materializationStatus[node.materializationStatus]}`

export function sortNodes(rows: PickerNode[], sort: NodeSort | null, pingRows?: NodePing['rows']) {
  if (!sort) return rows
  const direction = sort.direction === 'ascending' ? 1 : -1
  switch (sort.column) {
    case 'name': return [...rows].sort((a, b) => direction * (collator.compare(a.name, b.name) || collator.compare(a.subscription, b.subscription)))
    case 'protocol': return [...rows].sort((a, b) => direction * collator.compare(nodeProtocolLabel(a), nodeProtocolLabel(b)))
    case 'condition': return [...rows].sort((a, b) => direction * collator.compare(nodeConditionLabel(a), nodeConditionLabel(b)))
    case 'bindings': return [...rows].sort((a, b) => direction * (a.boundPortCount - b.boundPortCount))
    case 'ping': {
      if (!pingRows?.size) return rows
      const measured: { node: PickerNode; delay: number }[] = []
      const unmeasured: PickerNode[] = []
      for (const node of rows) {
        const result = pingRows.get(node.id)
        if (result?.status === 'ok' && Number.isInteger(result.delayMs) && result.delayMs >= 1 && result.delayMs <= 65_535) {
          measured.push({ node, delay: result.delayMs })
        } else {
          unmeasured.push(node)
        }
      }
      if (!measured.length) return rows
      return measured.sort((a, b) => direction * (a.delay - b.delay)).map(({ node }) => node).concat(unmeasured)
    }
  }
}

export function useNodeSort(filtered: PickerNode[], pingRows: NodePing['rows']) {
  const [sort, setSort] = useState<NodeSort | null>(null)
  const delays = sort?.column === 'ping' ? pingRows : undefined
  const rows = useMemo(() => sortNodes(filtered, sort, delays), [filtered, sort, delays])
  function toggleSort(column: NodeSortColumn) {
    setSort(current => ({ column, direction: current?.column === column && current.direction === 'ascending' ? 'descending' : 'ascending' }))
  }
  return { rows, sort, toggleSort }
}
