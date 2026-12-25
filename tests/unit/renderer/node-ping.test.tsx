import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { ManagerView } from '../../../src/renderer/App'
import { createDemoAdapter, createDemoState } from '../../../src/renderer/demo'
import { safeError, type ApiResult, type ManagerApi, type NodePingBatchDto, type NodePingResultDto, type StandaloneStatus } from '../../../src/shared/contracts'

const ok = <T,>(value: T): ApiResult<T> => ({ ok: true, value })
const status: StandaloneStatus = { configured: true, closeToTray: false, phase: 'idle', ports: [], pendingChanges: false, issue: null }
const ready = async () => ok(status)
const delay = (nodeId: string, delayMs = 83): NodePingResultDto => ({ nodeId, status: 'ok', delayMs })
const port = (value: number) => within(screen.getByRole('row', { name: new RegExp(String(value)) }))
const nav = (name: string) => screen.getByRole('button', { name })
function deferred() {
  let resolve!: (result: ApiResult<NodePingBatchDto>) => void
  const promise = new Promise<ApiResult<NodePingBatchDto>>(done => { resolve = done })
  return { promise, resolve }
}

describe('independent node Ping', () => {
  it('requires explicit trusted-core action in desktop mode; an awaiting port request is shared, not duplicated, and never invokes normal core management', async () => {
    const demo = createDemoAdapter()
    const pending = deferred()
    const pingNodes = vi.fn<ManagerApi['pingNodes']>().mockReturnValue(pending.promise)
    const manageStandalone = vi.fn(demo.manageStandalone)
    const user = userEvent.setup()
    const data = createDemoState()
    render(<ManagerView adapter={{ ...demo, getStandalone: ready, manageStandalone, pingNodes }} mode="desktop" />)
    const button = await screen.findByRole('button', { name: 'Ping 端口 10808 的草稿目标' })
    await waitFor(() => expect(button).toBeEnabled())
    expect(pingNodes).not.toHaveBeenCalled()
    expect(port(10811).getByRole('button', { name: /^Ping/ })).toBeDisabled()
    expect(port(10812).getByRole('button', { name: /^Ping/ })).toBeDisabled()
    button.focus(); await user.keyboard('{Enter}{Enter}')
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByText(/Ping · 1 个草稿目标：正在测量/)).toBeVisible()
    expect(pingNodes).toHaveBeenCalledExactlyOnceWith({ expectedRevision: 12, nodeIds: [data.nodes[0].id] })
    expect(nav('编辑端口 10808')).toBeDisabled()
    await user.click(nav('节点目录'))
    const node = screen.getByRole('button', { name: /^Ping 节点 香港 · Central 01/ })
    expect(node).toHaveAccessibleDescription('测量中')
    await act(async () => pending.resolve(ok({ results: [delay(data.nodes[0].id)] })))
    expect(screen.getByRole('button', { name: /^重测 Ping 节点 香港 · Central 01/ })).toHaveAccessibleDescription('83 ms')
    await user.click(nav('端口分配'))
    expect(port(10810).getByRole('button', { name: /^重测 Ping/ })).toHaveAccessibleDescription('83 ms')
    expect(manageStandalone).not.toHaveBeenCalled()
  })

  it('filters batches across virtual rows, measures eligible unbound nodes, and summarizes all independent statuses', async () => {
    const demo = createDemoAdapter('large')
    const statuses = ['timeout', 'failed', 'unverified', 'unavailable'] as const
    const pingNodes = vi.fn<ManagerApi['pingNodes']>().mockImplementation(async ({ nodeIds }) => ok({ results: nodeIds.map((id, index) => index < 4 ? { nodeId: id, status: statuses[index], delayMs: null } : delay(id)).reverse() }))
    const data = createDemoState(10_000)
    render(<ManagerView adapter={{ ...demo, pingNodes }} mode="synthetic" />)
    fireEvent.click(nav('节点目录'))
    fireEvent.click(await screen.findByRole('button', { name: /^Meridian/ }))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'SeAttle' } })
    expect(nav('批量 Ping')).toBeDisabled()
    await waitFor(() => expect(nav('批量 Ping')).toBeEnabled())
    expect(pingNodes).not.toHaveBeenCalled()
    fireEvent.click(nav('批量 Ping'))
    const expected = data.nodes.filter(node => node.sourceId === data.sources[1].id && node.name.includes('Seattle')).map(node => node.id)
    expect(expected.length).toBeGreaterThan(1000)
    expect(pingNodes).toHaveBeenCalledExactlyOnceWith({ expectedRevision: 12, nodeIds: expected })
    expect(await screen.findByText(/成功 .*超时 1 · 失败 1 · 未确认 1 · 不可用 1/)).toBeVisible()
  })

  it('measures from a virtual picker, preserves selection, and deduplicates multiple ports in batch', async () => {
    const demo = createDemoAdapter()
    const pingNodes = vi.fn(demo.pingNodes)
    const user = userEvent.setup()
    render(<ManagerView adapter={{ ...demo, pingNodes }} mode="synthetic" />)
    await user.click(await screen.findByRole('button', { name: '为端口 10812 选择节点' }))
    const picker = within(screen.getByRole('dialog'))
    await user.type(picker.getByRole('combobox'), 'Taipei 01')
    await waitFor(() => expect(picker.getAllByRole('option')).toHaveLength(1))
    await user.keyboard('{ArrowDown}')
    await user.click(picker.getByRole('button', { name: 'Ping 选择器中的节点' }))
    expect(await picker.findByText(/模拟 · Ping 结果/)).toBeVisible()
    expect(picker.getByRole('option')).toHaveAttribute('aria-selected', 'true')
    expect(pingNodes).toHaveBeenNthCalledWith(1, { expectedRevision: 12, nodeIds: [createDemoState().nodes[6].id] })
    await user.click(picker.getByRole('button', { name: '批量 Ping' }))
    expect(pingNodes).toHaveBeenCalledTimes(2)
    await user.keyboard('{Escape}')
    await user.click(nav('批量 Ping'))
    expect(pingNodes.mock.calls[2][0].nodeIds).toHaveLength(3)
  })

  it('never restores a previous result on cancellation or a malformed reply, or on same-revision reload after a conflict', async () => {
    const data = createDemoState()
    const demo = createDemoAdapter()
    const pingNodes = vi.fn<ManagerApi['pingNodes']>()
      .mockResolvedValueOnce(ok({ results: [delay(data.nodes[0].id, 91)] }))
      .mockResolvedValueOnce({ ok: false, error: safeError('CANCELLED', 'ping', 'raw synthetic error') })
      .mockResolvedValueOnce(ok({ results: [delay(data.nodes[1].id)] }))
      .mockResolvedValueOnce(ok({ results: [delay(data.nodes[0].id, 92)] }))
    const revisionError = safeError('REVISION_CONFLICT', 'subscription', '')
    const user = userEvent.setup()
    render(<ManagerView adapter={{ ...demo, getState: async () => ok(data), pingNodes, updateSubscriptions: async () => ({ ok: false, error: revisionError }) }} mode="synthetic" />)
    const target = 'Ping 端口 10808 的草稿目标'
    await user.click(await screen.findByRole('button', { name: target }))
    await port(10808).findByText('91 ms')
    await user.click(nav(`重测 ${target}`))
    await screen.findByText(/已取消 Ping/)
    expect(port(10808).queryByText('91 ms')).toBeNull()
    await user.click(nav(target))
    await screen.findByText(/返回与本次请求不符/)
    expect(port(10808).queryByText('83 ms')).toBeNull()
    await user.click(nav(target))
    await port(10808).findByText('92 ms')
    await user.click(nav('订阅管理'))
    await user.click(nav('更新全部'))
    await user.click(await screen.findByRole('button', { name: '重新载入工作空间' }))
    await user.click(nav('端口分配'))
    expect(port(10808).queryByText('92 ms')).toBeNull()
    expect(screen.queryByText(/Ping 结果/)).toBeNull()
  })

  it('drops a late result if the adapter/workspace changes at the same revision', async () => {
    const pending = deferred()
    const demo = createDemoAdapter()
    const first = { ...demo, pingNodes: vi.fn().mockReturnValue(pending.promise) }
    const user = userEvent.setup()
    const { rerender } = render(<ManagerView adapter={first} mode="synthetic" />)
    await user.click(await screen.findByRole('button', { name: 'Ping 端口 10808 的草稿目标' }))
    const next = createDemoAdapter()
    rerender(<ManagerView adapter={next} mode="synthetic" />)
    await act(async () => pending.resolve(ok({ results: [delay(createDemoState().nodes[0].id, 399)] })))
    expect(await screen.findByRole('button', { name: 'Ping 端口 10808 的草稿目标' })).toBeEnabled()
    expect(screen.queryByText(/399 ms/)).not.toBeInTheDocument()
  })
})
