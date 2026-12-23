import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ManagerView } from '../../../src/renderer/App'
import { createDemoAdapter, createDemoState } from '../../../src/renderer/demo'
import { safeError, type ApiResult, type ManagerApi, type NodePingBatchDto, type StandaloneStatus } from '../../../src/shared/contracts'

const ok = <T,>(value: T): ApiResult<T> => ({ ok: true, value })
const idle: StandaloneStatus = { configured: false, closeToTray: false, phase: 'unconfigured', ports: [], pendingChanges: false, issue: null }
const listening: StandaloneStatus = { ...idle, configured: true, phase: 'running', ports: [10808] }
const coreFailure: StandaloneStatus = { ...listening, phase: 'error', ports: [], issue: 'launchFailed' }
const stopUnconfirmed: StandaloneStatus = { ...coreFailure, issue: 'stopFailed' }
const runtime = () => within(screen.getByRole('region', { name: '独立端口' }))
const nav = (name: string) => screen.getByRole('button', { name })
const settings = () => within(screen.getByRole('region', { name: '独立运行与托盘' }))
const tray = () => settings().getByRole('switch', { name: '关闭窗口到托盘' })
const catalog = () => within(screen.getByRole('region', { name: '节点列表' }))
const batch = () => catalog().getByRole('button', { name: '批量 Ping' })
const poll = () => act(async () => { await vi.advanceTimersByTimeAsync(3000) })

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function desktop(status: StandaloneStatus) {
  const data = createDemoState(8)
  const adapter = {
    ...createDemoAdapter(),
    getState: vi.fn(async () => ok(data)),
    getStandalone: vi.fn<ManagerApi['getStandalone']>().mockResolvedValue(ok(status)),
    manageStandalone: vi.fn<ManagerApi['manageStandalone']>(),
    pingNodes: vi.fn<ManagerApi['pingNodes']>(),
  }
  const mount = () => act(async () => { render(<ManagerView adapter={adapter} mode="desktop" />) })
  return { adapter, data, mount }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('desktop tray command feedback', () => {
  it.each([listening, idle])('keeps the switch state through delayed command and polls ($phase), without core commands', async initial => {
    const { adapter, mount } = desktop(initial)
    const obsoletePoll = deferred<ApiResult<StandaloneStatus>>()
    const command = deferred<ApiResult<StandaloneStatus>>()
    const enabled = { ...initial, closeToTray: true }
    await mount()
    fireEvent.click(nav('设置'))
    expect(tray()).toBeEnabled()
    if (initial.configured) expect(settings().getByText(/已核验本地监听/)).toBeVisible()
    adapter.getStandalone.mockClear().mockReturnValueOnce(obsoletePoll.promise).mockResolvedValue(ok(enabled))
    adapter.manageStandalone.mockReturnValueOnce(command.promise).mockResolvedValueOnce(ok(initial))
    await poll()
    expect(adapter.getStandalone).toHaveBeenCalledTimes(1)
    fireEvent.click(tray())
    expect(adapter.manageStandalone).toHaveBeenCalledExactlyOnceWith({ action: 'setTray', enabled: true })
    expect(tray()).toBeVisible()
    expect(tray()).toBeDisabled()
    expect(tray()).not.toBeChecked()
    expect(nav('设置')).toHaveAttribute('aria-current', 'page')
    // This command never changes core ownership: it must not blank the already working UI.
    if (initial.configured) expect.soft(settings().queryByText(/已核验本地监听/)).toBeVisible()
    await act(async () => command.resolve(ok(enabled)))
    expect(tray()).toBeChecked()
    await act(async () => obsoletePoll.resolve(ok(initial)))
    expect(tray()).toBeChecked()
    await poll()
    expect(adapter.getStandalone).toHaveBeenCalledTimes(3)
    expect(tray()).toBeChecked()
    adapter.getStandalone.mockResolvedValue(ok(initial))
    await act(async () => { fireEvent.click(tray()) })
    expect(adapter.manageStandalone.mock.calls).toEqual([[{ action: 'setTray', enabled: true }], [{ action: 'setTray', enabled: false }]])
    expect(tray()).not.toBeChecked()
    expect(adapter.getState).toHaveBeenCalledTimes(1)
  })

  it.each([
    { issue: 'tray', feedback: /(?:无法|未能).*托盘|托盘.*(?:失败|不可用)/ },
    { issue: 'storage', feedback: /(?:无法|未能).*(?:保存|写入)|(?:保存|写入).*(?:失败|不可用)/ },
  ] as const)('retains the $issue refusal beside the off switch after a refresh with a core failure', async ({ issue, feedback }) => {
    const { adapter, mount } = desktop(coreFailure)
    const refresh = deferred<ApiResult<StandaloneStatus>>()
    const command = deferred<ApiResult<StandaloneStatus>>()
    await mount()
    fireEvent.click(nav('设置'))
    adapter.getStandalone.mockClear().mockReturnValueOnce(refresh.promise).mockResolvedValue(ok(coreFailure))
    adapter.manageStandalone.mockReturnValueOnce(command.promise)
    fireEvent.click(tray())
    expect(tray()).toBeDisabled()
    expect(tray()).not.toBeChecked()
    await act(async () => command.resolve(ok({ ...coreFailure, issue })))
    expect(adapter.manageStandalone).toHaveBeenCalledExactlyOnceWith({ action: 'setTray', enabled: true })
    expect(tray()).not.toBeChecked()
    expect(settings().getByText(feedback)).toBeVisible()
    expect(adapter.getStandalone).toHaveBeenCalledTimes(1)
    await act(async () => refresh.resolve(ok(coreFailure)))
    await poll()
    expect(adapter.getStandalone).toHaveBeenCalledTimes(2)
    expect(tray()).toBeEnabled()
    expect(tray()).not.toBeChecked()
    expect(settings().getByText(/无法启动独立内核/)).toBeVisible()
    expect(settings().queryByText(feedback)).toBeVisible()
    expect(tray()).toHaveAccessibleDescription(feedback)
  })

  it.each([
    { scenario: 'existing loss with native refusal', initial: stopUnconfirmed, reply: ok({ ...stopUnconfirmed, closeToTray: true, issue: 'tray' } satisfies StandaloneStatus), checked: true, feedback: /无法更改托盘/ },
    { scenario: 'new loss with storage refusal', initial: listening, reply: ok({ ...stopUnconfirmed, issue: 'storage' } satisfies StandaloneStatus), checked: false, feedback: /无法保存托盘/ },
    { scenario: 'missing command status', initial: listening, reply: { ok: false as const, error: safeError('INTERNAL_ERROR', 'standalone', '') }, checked: false, feedback: /未能确认托盘/ },
  ])('keeps Stop and interruption confirmation until the authoritative refresh: $scenario', async ({ initial, reply, checked, feedback }) => {
    const { adapter, mount } = desktop(initial)
    const command = deferred<ApiResult<StandaloneStatus>>()
    const refresh = deferred<ApiResult<StandaloneStatus>>()
    const confirmedStopped: StandaloneStatus = { ...listening, phase: 'stopped', ports: [], closeToTray: checked }
    await mount()
    fireEvent.click(nav('设置'))
    if (initial.ports.length) expect(settings().getByText(/已核验本地监听/)).toBeVisible()
    adapter.getStandalone.mockClear().mockReturnValue(refresh.promise)
    adapter.manageStandalone.mockReturnValueOnce(command.promise)
    fireEvent.click(tray())
    await act(async () => command.resolve(reply))
    expect(tray()).toHaveAttribute('aria-checked', String(checked))
    expect(tray()).toHaveAccessibleDescription(feedback)
    expect(adapter.getStandalone).toHaveBeenCalledTimes(1)
    fireEvent.click(nav('端口分配'))
    expect(runtime().queryAllByText(/已核验本地监听|查看已核验的端口|正在监听/)).toHaveLength(0)
    expect(screen.queryAllByText('已核验监听')).toHaveLength(0)
    const stop = runtime().queryByRole('button', { name: '停止本次运行' })
    expect.soft(stop).toBeEnabled()
    if (stop) {
      fireEvent.click(stop)
      expect(screen.getByRole('dialog')).toHaveAccessibleDescription(/连接会中断/)
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }))
    }
    expect.soft(runtime().queryByRole('button', { name: '启动独立端口' })).not.toBeInTheDocument()
    const restart = runtime().queryByRole('button', { name: /^重启/ })
    expect.soft(restart).toBeEnabled()
    if (restart) {
      fireEvent.click(restart)
      expect(screen.getByRole('dialog')).toHaveAccessibleDescription(/现有独立连接会中断/)
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }))
    }
    expect(adapter.manageStandalone).toHaveBeenCalledExactlyOnceWith({ action: 'setTray', enabled: true })
    await act(async () => refresh.resolve(ok(confirmedStopped)))
    expect(runtime().queryByRole('button', { name: '停止本次运行' })).not.toBeInTheDocument()
    expect(runtime().getByRole('button', { name: '启动独立端口' })).toBeEnabled()
  })

  it.each([coreFailure, { ...listening, issue: 'storage' as const }])('reports the committed tray change despite the unrelated $issue', async initial => {
    const { adapter, mount } = desktop(initial)
    const enabled = { ...initial, closeToTray: true }
    await mount()
    fireEvent.click(nav('设置'))
    adapter.manageStandalone.mockResolvedValueOnce(ok(enabled))
    adapter.getStandalone.mockResolvedValue(ok(enabled))
    await act(async () => { fireEvent.click(tray()) })
    await poll()
    expect(tray()).toBeChecked()
    expect(tray()).toHaveAccessibleDescription(/已开启/)
    expect(settings().getByRole('status')).toHaveTextContent(initial.issue === 'storage' ? /独立运行设置/ : /无法启动独立内核/)
  })
})

async function openBatch() {
  const fixture = desktop(listening)
  await fixture.mount()
  fireEvent.click(nav('节点目录'))
  await act(async () => { fireEvent.click(catalog().getByRole('button', { name: /^Meridian/ })) })
  expect(batch()).toBeEnabled()
  const eligible = [fixture.data.nodes[2], fixture.data.nodes[6]]
  expect(eligible.map(node => node.boundPortCount)).toEqual([1, 0])
  return { ...fixture, eligible }
}

describe('desktop batch Ping feedback', () => {
  it('keeps approval and measurement pending across polls, then shows unbound and bound results', async () => {
    const { adapter, data, eligible } = await openBatch()
    const approval = deferred<void>()
    const measurement = deferred<ApiResult<NodePingBatchDto>>()
    const startMeasurement = vi.fn(() => measurement.promise)
    adapter.pingNodes.mockImplementation(() => approval.promise.then(startMeasurement))
    fireEvent.click(batch())
    expect(batch()).toHaveAttribute('aria-disabled', 'true')
    const pending = /等待本机确认或测量/
    expect(catalog().getByText(pending)).toBeVisible()
    expect(screen.getAllByText(pending)).toHaveLength(1)
    expect(startMeasurement).not.toHaveBeenCalled()
    expect(adapter.pingNodes).toHaveBeenCalledExactlyOnceWith({ expectedRevision: data.revision, nodeIds: eligible.map(node => node.id) })
    adapter.getStandalone.mockClear().mockResolvedValueOnce({ ok: false, error: safeError('NOT_READY', 'standalone', '') })
    await poll()
    expect(adapter.getStandalone).toHaveBeenCalledTimes(1)
    expect(batch()).toHaveAttribute('aria-disabled', 'true')
    await act(async () => approval.resolve())
    expect(startMeasurement).toHaveBeenCalledTimes(1)
    await poll()
    expect(adapter.getStandalone).toHaveBeenCalledTimes(2)
    expect(batch()).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(batch())
    expect(adapter.pingNodes).toHaveBeenCalledTimes(1)
    await act(async () => measurement.resolve(ok({ results: [
      { nodeId: eligible[0].id, status: 'ok', delayMs: 49 },
      { nodeId: eligible[1].id, status: 'ok', delayMs: 71 },
    ] })))
    await poll()
    expect(nav('节点目录')).toHaveAttribute('aria-current', 'page')
    expect(catalog().getByRole('button', { name: /^Meridian/ })).toHaveAttribute('aria-pressed', 'true')
    expect(batch()).toBeEnabled()
    expect(batch()).not.toHaveAttribute('aria-disabled', 'true')
    expect(catalog().getByText('49 ms')).toBeVisible()
    expect(catalog().getByText('71 ms')).toBeVisible()
    const outcome = /批量 Ping.*成功 2/
    expect(catalog().getByText(outcome)).toHaveAttribute('role', 'status')
    expect(screen.getAllByText(outcome)).toHaveLength(1)
    expect(adapter.manageStandalone).not.toHaveBeenCalled()
    expect(adapter.getState).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['CANCELLED', /已取消/],
    ['APPROVAL_UNAVAILABLE', /无法.*确认|未能.*确认/],
    ['REVISION_CONFLICT', /已变化|已更新/],
    ['CORE_SEMANTICS_UNVERIFIED', /无法.*(?:内核|Mihomo)|(?:内核|Mihomo).*(?:无法|不支持|不可用)/i],
    ['PORT_CONFLICT', /(?:检查|确认).*临时端口.*重试/],
    // Startup failure and deadline are deliberately the same code at this adapter boundary.
    ['PING_FAILED', /(?:未能|无法).*(?:测速|测量)|测速.*失败/],
  ] as const)('shows the %s terminal outcome inside the node catalog after polling', async (code, feedback) => {
    const { adapter, data, eligible } = await openBatch()
    const command = deferred<ApiResult<NodePingBatchDto>>()
    adapter.pingNodes.mockReturnValueOnce(command.promise)
    fireEvent.click(batch())
    expect(batch()).toHaveAttribute('aria-disabled', 'true')
    expect(adapter.pingNodes).toHaveBeenCalledExactlyOnceWith({ expectedRevision: data.revision, nodeIds: eligible.map(node => node.id) })
    adapter.getStandalone.mockClear()
    await poll()
    await act(async () => command.resolve({ ok: false, error: safeError(code, 'ping', '') }))
    await poll()
    expect(adapter.getStandalone).toHaveBeenCalledTimes(2)
    expect(batch()).not.toHaveAttribute('aria-disabled', 'true')
    if (code === 'REVISION_CONFLICT') {
      expect(batch()).toBeDisabled()
      expect(nav('重新载入工作空间')).toBeEnabled()
    } else expect(batch()).toBeEnabled()
    expect(catalog().queryByText('测量中')).not.toBeInTheDocument()
    expect(catalog().getByRole('button', { name: /^Meridian/ })).toHaveAttribute('aria-pressed', 'true')
    const local = catalog().getByText(feedback)
    expect(local).toBeVisible()
    if (code === 'PORT_CONFLICT') expect(local).not.toHaveTextContent(/更换端口|修改.*绑定/)
    expect(screen.getAllByText(local.textContent ?? '')).toHaveLength(1)
  })
})
