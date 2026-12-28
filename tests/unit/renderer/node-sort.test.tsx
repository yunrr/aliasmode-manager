import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { createDemoState } from '../../../src/renderer/demo'
import { pickerNodes, type PickerNode } from '../../../src/renderer/model'
import { NodePicker } from '../../../src/renderer/NodePicker'
import { Nodes } from '../../../src/renderer/Nodes'
import type { NodePing } from '../../../src/renderer/node-ping'
import { sortNodes, useNodeSort, type NodeSortColumn } from '../../../src/renderer/node-sort'

const demo = createDemoState(8)
const fixture = pickerNodes(demo.nodes, demo.sources)
const [first, second, third, missing, ambiguous, unsupported] = fixture
const eligible = new Set(fixture.filter(node => !node.disabledReason).map(node => node.id))
const delay = (node: PickerNode, delayMs: number) => ({ nodeId: node.id, status: 'ok' as const, delayMs })
const pending = { status: 'pending' } as const
type PingRow = NonNullable<ReturnType<NodePing['rows']['get']>>
const ping: NodePing = { eligible, rows: new Map(), pending: false, summary: '', catalogBatch: false, blockReason: null, start: vi.fn() }

function order(rows: PickerNode[], column: NodeSortColumn, direction: 'ascending' | 'descending', results?: NodePing['rows']) {
  return sortNodes(rows, { column, direction }, results).map(node => node.id)
}

const ids = (...nodes: PickerNode[]) => nodes.map(node => node.id)

describe('shared node sort', () => {
  it('preserves the original order by default and sorts names and subscriptions naturally with stable ties', () => {
    const rows = [
      { ...first, name: '节点 10', subscription: '订阅 2' }, { ...second, name: '节点 2', subscription: '订阅 10' },
      { ...third, name: '节点 2', subscription: '订阅 2' }, { ...missing, name: '节点 2', subscription: '订阅 2' },
    ]
    expect(sortNodes(rows, null)).toBe(rows)
    expect(order(rows, 'name', 'ascending')).toEqual(ids(third, missing, second, first))
    expect(order(rows, 'name', 'descending')).toEqual(ids(first, second, third, missing))
    expect(rows.map(node => node.id)).toEqual(ids(first, second, third, missing))
  })

  it('compares displayed protocol and source/config labels, and compares binding counts as numbers', () => {
    const a = { ...first, protocol: 'mix10', boundPortCount: 10 }
    const b = { ...second, protocol: 'mix2', boundPortCount: 2 }
    const c = { ...third, protocol: 'MIX2', boundPortCount: 2 }
    expect(order([a, b, c], 'protocol', 'ascending')).toEqual(ids(b, c, a))
    expect(order([a, b, c], 'protocol', 'descending')).toEqual(ids(a, b, c))
    expect(order([a, b, c], 'bindings', 'ascending')).toEqual(ids(b, c, a))
    expect(order([a, b, c], 'bindings', 'descending')).toEqual(ids(a, b, c))
    expect(order([a, ambiguous, unsupported, missing], 'condition', 'ascending')).toEqual(ids(missing, a, unsupported, ambiguous))
    expect(order([a, ambiguous, unsupported, missing], 'condition', 'descending')).toEqual(ids(ambiguous, unsupported, a, missing))
  })

  it('keeps invalid, pending, failed or missing latency below valid delays in either direction', () => {
    const [seventh, eighth] = fixture.slice(6)
    const rows = new Map<string, PingRow>([
      [first.id, delay(first, 105)], [second.id, pending], [third.id, delay(third, 20)],
      [missing.id, { nodeId: missing.id, status: 'timeout', delayMs: null }], [ambiguous.id, delay(ambiguous, NaN)],
      [unsupported.id, delay(unsupported, 20)], [seventh.id, { nodeId: seventh.id, status: 'failed', delayMs: null }],
    ])
    expect(order(fixture, 'ping', 'ascending', rows)).toEqual(ids(third, unsupported, first, second, missing, ambiguous, seventh, eighth))
    expect(order(fixture, 'ping', 'descending', rows)).toEqual(ids(first, third, unsupported, second, missing, ambiguous, seventh, eighth))
  })

  it('does not reorder or rebuild a non-Ping sort on progress-only updates', () => {
    const { result, rerender } = renderHook(({ rows }: { rows: NodePing['rows'] }) => useNodeSort(fixture, rows), { initialProps: { rows: ping.rows } })
    expect(result.current.rows).toBe(fixture)
    act(() => result.current.toggleSort('name'))
    const sorted = result.current.rows
    expect(sorted).not.toBe(fixture)
    rerender({ rows: new Map([[first.id, pending]]) })
    expect(result.current.rows).toBe(sorted)
  })
})

describe('sortable node views', () => {
  it('exposes all five catalog headers and switches accessible direction on keyboard activation', async () => {
    const user = userEvent.setup()
    render(<Nodes state={demo} ping={ping} onSubscriptions={vi.fn()} />)
    const table = within(screen.getByRole('table', { name: '节点状态与引用' }))
    const reference = table.getByRole('columnheader', { name: '草稿引用' })
    const protocol = table.getByRole('columnheader', { name: '协议' })
    expect(table.getAllByRole('columnheader')).toHaveLength(5)
    expect(table.getAllByRole('row')[1]).toHaveTextContent(first.name)
    const button = within(reference).getByRole('button')
    button.focus()
    await user.keyboard('{Enter}')
    expect(reference).toHaveAttribute('aria-sort', 'ascending')
    expect(table.getAllByRole('row')[1]).toHaveTextContent(ambiguous.name)
    await user.keyboard(' ')
    expect(reference).toHaveAttribute('aria-sort', 'descending')
    expect(table.getAllByRole('row')[1]).toHaveTextContent(first.name)
    await user.click(within(protocol).getByRole('button'))
    expect(protocol).toHaveAttribute('aria-sort', 'ascending')
    expect(reference).not.toHaveAttribute('aria-sort')
  })

  it('keeps picker activity and selection by ID as Ping results arrive, without adding option controls', async () => {
    const data = { ...demo, nodes: demo.nodes.slice(0, 4).map((node, i) => i === 0 ? { ...node, name: `${node.name} ${'长节点名称'.repeat(35)}` } : node) }
    const onSelect = vi.fn()
    const props = { binding: data.portBindings[4], nodes: data.nodes, sources: data.sources, synthetic: true, busy: false, blocked: false,
      error: null, onSelect, onClose: vi.fn(), onRestoreFocus: vi.fn() }
    const { rerender } = render(<NodePicker {...props} ping={ping} />)
    const dialog = within(screen.getByRole('dialog'))
    const field = dialog.getByRole('combobox')
    const sort = within(dialog.getByRole('group', { name: '节点排序' }))
    const pingSort = sort.getByRole('button', { name: /^Ping$/ })
    const firstOption = dialog.getByRole('option', { name: /^香港 · Central 01/ })
    const disabled = dialog.getByRole('option', { name: /^日本 · Osaka 05/ })
    expect(sort.getAllByRole('button')).toHaveLength(5)
    expect(disabled).toHaveAttribute('aria-disabled', 'true')
    expect(within(firstOption).queryByRole('button')).not.toBeInTheDocument()
    expect(within(firstOption).getByText(data.nodes[0].name)).toHaveAttribute('title', data.nodes[0].name)

    fireEvent.keyDown(field, { key: 'ArrowDown' })
    expect(field).toHaveAttribute('aria-activedescendant', firstOption.id)
    fireEvent.click(pingSort)
    expect(pingSort).toHaveAccessibleDescription('升序')
    const liveRows = new Map<string, PingRow>()
    liveRows.set(first.id, pending)
    liveRows.set(second.id, delay(second, 80))
    liveRows.set(third.id, delay(third, 20))
    rerender(<NodePicker {...props} ping={{ ...ping, pending: true, rows: liveRows }} />)
    expect(firstOption).toHaveAccessibleDescription('测量中')
    expect(firstOption).toHaveAttribute('aria-posinset', '3')
    expect(firstOption).toHaveAttribute('aria-selected', 'true')
    expect(field).toHaveAttribute('aria-activedescendant', firstOption.id)
    const measured = new Map(liveRows).set(first.id, delay(first, 5))
    rerender(<NodePicker {...props} ping={{ ...ping, pending: true, rows: measured }} />)
    expect(firstOption).toHaveAccessibleDescription('5 ms')
    expect(firstOption).toHaveAttribute('aria-posinset', '1')
    expect(field).toHaveAttribute('aria-activedescendant', firstOption.id)
    fireEvent.click(disabled)
    expect(firstOption).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(field, { key: 'ArrowDown' })
    const next = dialog.getByRole('option', { name: /^新加坡 · Marina 01/ })
    expect(field).toHaveAttribute('aria-activedescendant', next.id)
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(third.id)
  })
})
