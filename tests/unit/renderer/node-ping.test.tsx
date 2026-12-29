import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { ManagerView } from '../../../src/renderer/App'
import { createDesktopAdapter } from '../../../src/renderer/adapter'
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
  it('restores final desktop successes, requests only batch misses, and always sends explicit retests', async () => {
    const data = createDemoState()
    const [first, second, third] = data.nodes.map(node => node.id)
    const demo = createDemoAdapter()
    const entries = new Map<string, string>()
    const storage = {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: vi.fn((key: string, value: string) => { entries.set(key, value) }),
      removeItem: (key: string) => { entries.delete(key) },
    }
    const sample = { ...delay(first, 41), totalMs: 72 }
    const pending = deferred()
    const timeout = { nodeId: second, status: 'timeout', delayMs: null } as const
    const pingNodes = vi.fn<ManagerApi['pingNodes']>()
      .mockResolvedValueOnce(ok({ results: [sample] }))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(ok({ results: [delay(second)] }))
      .mockResolvedValueOnce(ok({ results: [delay(first, 55)] }))
    const adapter = { ...demo, getStandalone: ready, pingNodes }
    const firstWindow = render(<ManagerView adapter={adapter} mode="desktop" pingStorage={storage} />)
    const trigger = 'Ping 端口 10808 的草稿目标'
    await waitFor(() => expect(nav(trigger)).toBeEnabled())
    fireEvent.click(nav(trigger))
    expect(await port(10808).findByText('全程 72 ms')).toBeVisible()
    firstWindow.unmount()
    render(<ManagerView adapter={adapter} mode="desktop" pingStorage={storage} />)
    await waitFor(() => expect(nav('批量 Ping')).toBeEnabled())
    expect(nav(`重测 ${trigger}`)).toHaveAccessibleDescription('41 ms 全程 72 ms')
    fireEvent.click(nav('批量 Ping'))
    expect(pingNodes.mock.calls[1]?.[0]).toEqual({ expectedRevision: 12, nodeIds: [second, third] })
    const progress = pingNodes.mock.calls[1]?.[1]
    act(() => progress?.(delay(third)))
    await port(10813).findByText('83 ms')
    expect(storage.setItem).toHaveBeenCalledTimes(1)
    await act(async () => pending.resolve(ok({ results: [timeout, delay(third)] })))
    fireEvent.click(nav('批量 Ping'))
    expect(pingNodes.mock.calls[2]?.[0].nodeIds).toEqual([second])
    await screen.findByText(/复用 2 个近期成功结果/)
    fireEvent.click(nav('批量 Ping'))
    expect(pingNodes).toHaveBeenCalledTimes(3)
    expect(screen.getByText(/复用 3 个近期成功结果/)).toBeVisible()
    fireEvent.click(nav(`重测 ${trigger}`))
    expect(pingNodes).toHaveBeenNthCalledWith(4, { expectedRevision: 12, nodeIds: [first] })
    expect(await port(10808).findByText('55 ms')).toBeVisible()
  })

  it('labels the previous cached result after cancelling an explicit retest and leaves its expiry untouched', async () => {
    const id = createDemoState().nodes[0].id
    const cancelled = deferred()
    const pingNodes = vi.fn<ManagerApi['pingNodes']>()
      .mockResolvedValueOnce(ok({ results: [delay(id, 41)] }))
      .mockReturnValueOnce(cancelled.promise)
    render(<ManagerView adapter={{ ...createDemoAdapter(), getStandalone: ready, pingNodes }} mode="desktop" pingStorage={localStorage} />)
    const trigger = 'Ping 端口 10808 的草稿目标'
    await waitFor(() => expect(nav(trigger)).toBeEnabled())
    fireEvent.click(nav(trigger))
    await port(10808).findByText('41 ms')
    const snapshot = Object.values(localStorage)
    expect(snapshot).toHaveLength(1)
    fireEvent.click(nav(`重测 ${trigger}`))
    expect(pingNodes).toHaveBeenNthCalledWith(2, { expectedRevision: 12, nodeIds: [id] })
    expect(port(10808).getByText('测量中')).toBeVisible()
    expect(port(10808).queryByText('41 ms')).not.toBeInTheDocument()
    await act(async () => cancelled.resolve({ ok: false, error: safeError('CANCELLED', 'ping', '') }))
    expect(screen.getByText('已取消 Ping，未采用测量结果。已恢复上次成功的缓存结果。')).toBeVisible()
    expect(port(10808).getByText('41 ms')).toBeVisible()
    expect(Object.values(localStorage)).toEqual(snapshot)
  })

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

  it('shows only matching batch progress before settlement and keeps the whole operation busy', async () => {
    const demo = createDemoAdapter()
    const data = createDemoState()
    const [first, second, third] = data.nodes.map(node => node.id)
    const pending = deferred()
    const pingNodes = vi.fn<ManagerApi['pingNodes']>().mockReturnValue(pending.promise)
    render(<ManagerView adapter={createDesktopAdapter({ ...demo, getStandalone: ready, pingNodes })} mode="desktop" />)
    await waitFor(() => expect(nav('批量 Ping')).toBeEnabled())
    fireEvent.click(nav('批量 Ping'))
    expect(pingNodes).toHaveBeenCalledExactlyOnceWith({ expectedRevision: 12, nodeIds: [first, second, third] }, expect.any(Function))
    const onResult = pingNodes.mock.calls[0][1]!
    expect(port(10808).getByText('测量中')).toBeVisible()
    act(() => {
      onResult(delay(data.nodes[6].id, 201)) // Eligible, but not in this batch.
      onResult(delay(first, 35))
      onResult(delay(first, 202))
    })
    expect(await port(10808).findByText('35 ms')).toBeVisible()
    expect(port(10810).getByText('35 ms')).toBeVisible()
    expect(port(10809).getByText('测量中')).toBeVisible()
    expect(nav('批量 Ping')).toHaveAttribute('aria-disabled', 'true')
    expect(nav('编辑端口 10808')).toBeDisabled()
    fireEvent.click(nav('批量 Ping'))
    expect(pingNodes).toHaveBeenCalledTimes(1)
    fireEvent.click(nav('节点目录'))
    expect(screen.getByRole('button', { name: /^重测 Ping 节点 香港 · Central 01/ })).toHaveAccessibleDescription('35 ms')
    expect(screen.queryByText('201 ms')).not.toBeInTheDocument()
    expect(screen.queryByText('202 ms')).not.toBeInTheDocument()
    await act(async () => pending.resolve(ok({ results: [delay(first), delay(second, 71), delay(third, 49)] })))
    fireEvent.click(nav('端口分配'))
    expect(port(10808).getByText('83 ms')).toBeVisible()
    expect(port(10809).getByText('71 ms')).toBeVisible()
    expect(nav('批量 Ping')).not.toHaveAttribute('aria-disabled', 'true')
  })

  it.each([
    ['cancellation', { ok: false, error: safeError('CANCELLED', 'ping', '') } as const, /已取消 Ping/],
    ['invalid final result', ok({ results: [] }), /返回与本次请求不符/],
  ] as const)('rolls back visible and queued batch progress on %s and ignores later callbacks', async (_case, outcome, message) => {
    const demo = createDemoAdapter()
    const [first, second, third] = createDemoState().nodes.map(node => node.id)
    const pending = deferred()
    const next = deferred()
    const pingNodes = vi.fn<ManagerApi['pingNodes']>().mockReturnValueOnce(pending.promise).mockReturnValueOnce(next.promise)
    render(<ManagerView adapter={{ ...demo, pingNodes }} mode="synthetic" />)
    await waitFor(() => expect(nav('批量 Ping')).toBeEnabled())
    fireEvent.click(nav('批量 Ping'))
    const onResult = pingNodes.mock.calls[0][1]!
    act(() => onResult(delay(first, 35)))
    expect(await port(10808).findByText('35 ms')).toBeVisible()
    await act(async () => {
      onResult(delay(second, 71))
      pending.resolve(outcome)
    })
    expect(screen.getByText(message)).toBeVisible()
    expect(port(10808).queryByText('35 ms')).not.toBeInTheDocument()
    expect(port(10809).queryByText('71 ms')).not.toBeInTheDocument()
    expect(port(10809).queryByText('测量中')).not.toBeInTheDocument()
    expect(nav('批量 Ping')).not.toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(nav('批量 Ping'))
    await act(async () => {
      onResult(delay(third, 203))
      await new Promise(resolve => window.requestAnimationFrame(resolve))
    })
    expect(port(10813).getByText('测量中')).toBeVisible()
    expect(port(10813).queryByText('203 ms')).not.toBeInTheDocument()
    await act(async () => next.resolve(ok({ results: [delay(first), delay(second), delay(third)] })))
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
    expect(pingNodes).toHaveBeenCalledExactlyOnceWith({ expectedRevision: 12, nodeIds: expected }, expect.any(Function))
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

  it('drops visible, queued and late batch results when the adapter/workspace changes at the same revision', async () => {
    const pending = deferred()
    const demo = createDemoAdapter()
    const [first, second, third] = createDemoState().nodes.map(node => node.id)
    const pingNodes = vi.fn<ManagerApi['pingNodes']>().mockReturnValue(pending.promise)
    const { rerender } = render(<ManagerView adapter={{ ...demo, pingNodes }} mode="synthetic" />)
    await waitFor(() => expect(nav('批量 Ping')).toBeEnabled())
    fireEvent.click(nav('批量 Ping'))
    const onResult = pingNodes.mock.calls[0][1]!
    act(() => onResult(delay(first, 397)))
    expect(await port(10808).findByText('397 ms')).toBeVisible()
    act(() => onResult(delay(second, 398)))
    rerender(<ManagerView adapter={createDemoAdapter()} mode="synthetic" />)
    await act(async () => {
      onResult(delay(third, 399))
      pending.resolve(ok({ results: [delay(first, 397), delay(second, 398), delay(third, 399)] }))
      await new Promise(resolve => window.requestAnimationFrame(resolve))
    })
    expect(await screen.findByRole('button', { name: 'Ping 端口 10808 的草稿目标' })).toBeEnabled()
    expect(screen.queryByText(/39[789] ms/)).not.toBeInTheDocument()
  })
})
