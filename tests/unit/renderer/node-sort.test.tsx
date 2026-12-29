import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { createDemoState } from '../../../src/renderer/demo'
import { NodeDtoSchema, type MaterializationIssue } from '../../../src/shared/contracts'
import { nodeIssueText, pickerNodes, type PickerNode } from '../../../src/renderer/model'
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
const grpcIssue = { code: 'invalidField', field: 'grpc-opts.ping-interval' } satisfies MaterializationIssue
const grpcIssueTitle = '字段无效（grpc-opts.ping-interval）。该配置字段的值或格式无效。请检查订阅配置或改选节点。'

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

  it('keeps the condition sort independent of explanatory details', () => {
    const detailed = { ...unsupported, materializationIssue: grpcIssue }
    const rows = [{ ...unsupported, id: third.id }, detailed, first, missing, ambiguous]
    expect(order(rows, 'condition', 'ascending')).toEqual(ids(missing, first, rows[0], detailed, ambiguous))
    expect(order(rows, 'condition', 'descending')).toEqual(ids(ambiguous, rows[0], detailed, first, missing))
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

describe('node materialization reasons', () => {
  const detailedNodes = [
    { ...demo.nodes[5], materializationIssue: grpcIssue },
    { ...demo.nodes[0], materializationStatus: 'unsupported' as const },
    ...demo.nodes.slice(3, 5).map(node => ({ ...node, materializationIssue: grpcIssue })),
  ]

  it.each([
    ['unsupportedField', '字段不支持'],
    ['invalidField', '字段无效'],
    ['unsupportedProtocol', '协议不支持'],
    ['invalidEndpoint', '端点无效'],
    ['dependency', '依赖不可用'],
    ['conflict', '字段冲突'],
  ] as const)('translates %s without requiring a field', (code, label) => {
    expect(nodeIssueText({ ...unsupported, materializationIssue: { code } })).toEqual({
      label,
      field: undefined,
      title: expect.stringContaining(`${label}。`),
    })
  })

  it('shows a name conflict and safe guidance in the catalog and picker', () => {
    const node = { ...demo.nodes[5], name: 'Synthetic collision', materializationIssue: { code: 'conflict', field: 'name' } } as const
    const title = '名称冲突（name）。节点名称是保留名称，或与同一订阅中的节点或代理组重名。请检查订阅配置或改选节点。'
    const inactivePing = { ...ping, eligible: new Set<string>() }
    render(<Nodes state={{ ...demo, nodes: [node] }} ping={inactivePing} onSubscriptions={vi.fn()} />)
    const cell = within(screen.getByRole('cell', { name: title }))
    expect(cell.getByText('名称冲突')).toBeVisible()
    expect(cell.getByTitle(title)).toBeInTheDocument()

    render(<NodePicker binding={{ ...demo.portBindings[4], nodeId: null }} nodes={[node]} sources={demo.sources}
      synthetic busy={false} blocked={false} ping={inactivePing} error={null}
      onSelect={vi.fn()} onClose={vi.fn()} onRestoreFocus={vi.fn()} />)
    const option = screen.getByRole('option', { name: name => name.includes(title) })
    expect(within(option).getByText('名称冲突')).toBeVisible()
    expect(within(option).getByTitle(title)).toBeInTheDocument()
    expect(option).toHaveAttribute('aria-disabled', 'true')
    expect(NodeDtoSchema.safeParse(node).success).toBe(true)
  })

  it('shows the compact reason, full tooltip and accessible text in the catalog', () => {
    render(<Nodes state={{ ...demo, nodes: detailedNodes }} ping={{ ...ping, eligible: new Set() }} onSubscriptions={vi.fn()} />)
    const cell = within(screen.getByRole('cell', { name: grpcIssueTitle }))
    expect(cell.getByText('字段无效')).toBeVisible()
    expect(cell.getByText('ping-interval')).toBeVisible()
    expect(cell.getByTitle(grpcIssueTitle)).toBeInTheDocument()
    expect(screen.getByRole('cell', { name: '来源正常 · 配置不支持' })).toBeVisible()
    expect(screen.getByRole('cell', { name: '节点缺失 · 配置不支持' })).toBeVisible()
    expect(screen.getByRole('cell', { name: '同源重名 · 配置不支持' })).toBeVisible()
  })

  it('announces the detailed reason in the picker and keeps affected options disabled', () => {
    const onSelect = vi.fn()
    render(<NodePicker binding={{ ...demo.portBindings[4], nodeId: null }} nodes={detailedNodes} sources={demo.sources}
      synthetic busy={false} blocked={false} ping={{ ...ping, eligible: new Set() }} error={null}
      onSelect={onSelect} onClose={vi.fn()} onRestoreFocus={vi.fn()} />)
    const option = screen.getByRole('option', { name: name => name.includes(grpcIssueTitle) })
    expect(within(option).getByText('字段无效')).toBeVisible()
    expect(within(option).getByText('ping-interval')).toBeVisible()
    expect(within(option).getByTitle(grpcIssueTitle)).toBeInTheDocument()
    expect(option).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('option', { name: /无法生成受支持的固定链路/ })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /节点已缺失/ })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /同源节点重名/ })).toBeInTheDocument()
    fireEvent.click(option)
    expect(option).toHaveAttribute('aria-selected', 'false')
    expect(screen.getByRole('button', { name: '确认分配' })).toBeDisabled()
    expect(onSelect).not.toHaveBeenCalled()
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
