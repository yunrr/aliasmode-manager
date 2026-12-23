import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { ManagerView } from '../../../src/renderer/App'
import { createDemoAdapter } from '../../../src/renderer/demo'
import { safeError, type ApiResult, type StandaloneStatus } from '../../../src/shared/contracts'

const ok = (value: StandaloneStatus): ApiResult<StandaloneStatus> => ({ ok: true, value })
const initial: StandaloneStatus = { configured: false, closeToTray: false, phase: 'unconfigured', ports: [], pendingChanges: false, issue: null }
const listening: StandaloneStatus = { ...initial, configured: true, phase: 'running', ports: [10809] }
const failed = () => ({ ok: false as const, error: safeError('NOT_READY', 'storage', 'raw-fixture-path') })
const runtime = () => within(screen.getByRole('region', { name: '独立端口' }))
const settings = () => within(screen.getByRole('region', { name: '独立运行与托盘' }))
const dialog = () => within(screen.getByRole('dialog'))
const nav = (name: string) => screen.getByRole('button', { name })
function deferred() {
  let resolve!: (result: ApiResult<StandaloneStatus>) => void
  const promise = new Promise<ApiResult<StandaloneStatus>>(done => { resolve = done })
  return { promise, resolve }
}
function fakeBridge() {
  const demo = createDemoAdapter()
  return { ...demo, getStandalone: vi.fn(demo.getStandalone), manageStandalone: vi.fn(demo.manageStandalone) }
}

describe('independent port controls', () => {
  it('shows loading independently; status errors hide unsafe details, gate Ping, and allow read-only retry', async () => {
    const adapter = fakeBridge()
    const awaiting = deferred()
    let current = awaiting.promise
    adapter.getStandalone.mockImplementation(() => current)
    const user = userEvent.setup()
    render(<ManagerView adapter={adapter} mode="desktop" />)
    expect(runtime().getByRole('status')).toHaveTextContent('正在读取状态')
    const ping = await screen.findByRole('button', { name: 'Ping 端口 10809 的草稿目标' })
    expect(ping).toBeDisabled()
    current = Promise.resolve(failed())
    await act(async () => awaiting.resolve(failed()))
    expect(await runtime().findByText('状态不可用')).toBeVisible()
    expect(screen.queryByText('raw-fixture-path')).not.toBeInTheDocument()
    expect(nav('编辑端口 10809')).toBeEnabled()
    current = Promise.resolve(ok(initial))
    await user.click(runtime().getByRole('button', { name: '刷新独立状态' }))
    expect(await runtime().findByText('未选择内核')).toBeVisible()
    expect(ping).toBeDisabled()
    expect(adapter.manageStandalone).not.toHaveBeenCalled()
  })

  it('honors the explicit native chooser and tray commands and never leaks an unsafe message', async () => {
    const adapter = fakeBridge()
    const user = userEvent.setup()
    let current = initial
    adapter.getStandalone.mockImplementation(async () => ok(current))
    adapter.manageStandalone.mockImplementation(async request => {
      if (request.action === 'chooseCore') {
        if (current.configured) return failed()
        current = { ...listening, closeToTray: current.closeToTray }
      }
      if (request.action === 'setTray') current = { ...current, closeToTray: request.enabled }
      return ok(current)
    })
    render(<ManagerView adapter={adapter} mode="desktop" />)
    await screen.findByRole('button', { name: '编辑端口 10809' })
    await user.click(runtime().getByRole('button', { name: '设置独立内核' }))
    expect(settings().getByText(/不设置开机启动/)).toBeVisible()
    expect(settings().getByRole('switch')).toHaveAttribute('aria-checked', 'false')
    expect(adapter.manageStandalone).not.toHaveBeenCalled()
    settings().getByRole('switch').focus()
    await user.keyboard(' ')
    await waitFor(() => expect(settings().getByRole('switch')).toHaveAttribute('aria-checked', 'true'))
    expect(adapter.manageStandalone).toHaveBeenLastCalledWith({ action: 'setTray', enabled: true })
    await user.click(settings().getByRole('button', { name: '选择内核' }))
    expect(adapter.manageStandalone).toHaveBeenLastCalledWith({ action: 'chooseCore', expectedRevision: 12 })
    await settings().findByText('正在监听')
    await user.click(settings().getByRole('button', { name: '更换内核' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('未能确认操作结果')
    expect(screen.queryByText('raw-fixture-path')).not.toBeInTheDocument()
  })

  it('keeps verified old ports until explicit restart; stops for the session and revokes trust without discarding drafts', async () => {
    const adapter = fakeBridge()
    const user = userEvent.setup()
    render(<ManagerView adapter={adapter} mode="synthetic" />)
    await user.click(await screen.findByRole('button', { name: '删除端口 10811' }))
    await user.click(dialog().getByRole('button', { name: '确认删除草稿' }))
    await user.click(runtime().getByRole('button', { name: '设置独立内核' }))
    await user.click(settings().getByRole('button', { name: '模拟选择内核' }))
    await settings().findByText('模拟 · 正在监听')
    expect(adapter.manageStandalone).toHaveBeenLastCalledWith({ action: 'chooseCore', expectedRevision: 13 })
    await user.click(nav('端口分配'))
    await user.click(nav('编辑端口 10809'))
    const field = dialog().getByRole('spinbutton')
    await user.clear(field)
    await user.type(field, '11809')
    await user.click(dialog().getByRole('button', { name: '保存草稿端口' }))
    await runtime().findByText('变更待应用')
    await user.click(runtime().getByText('查看模拟端口'))
    expect(runtime().getByText('10809')).toBeVisible()
    expect(runtime().queryByText('11809')).not.toBeInTheDocument()
    const restart = runtime().getByRole('button', { name: '重启并应用变更' })
    await user.click(restart)
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription(/现有独立连接会中断/)
    await user.keyboard('{Escape}')
    expect(restart).toHaveFocus()
    expect(adapter.manageStandalone).toHaveBeenCalledTimes(1)
    await user.keyboard('{Enter}')
    await user.click(dialog().getByRole('button', { name: '确认重启' }))
    const details = await runtime().findByText('查看模拟端口')
    if (!details.closest('details')?.open) await user.click(details)
    expect(runtime().getByText('11809')).toBeVisible()
    expect(runtime().queryByText('变更待应用')).not.toBeInTheDocument()
    expect(adapter.manageStandalone).toHaveBeenLastCalledWith({ action: 'restart', expectedRevision: 14 })
    await user.click(runtime().getByRole('button', { name: '停止本次运行' }))
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription(/下次打开 Manager 仍会/)
    await user.click(dialog().getByRole('button', { name: '确认停止' }))
    await runtime().findByText('模拟 · 本次已停止')
    expect(adapter.manageStandalone).toHaveBeenLastCalledWith({ action: 'stop' })
    await user.click(nav('设置'))
    await user.click(settings().getByRole('button', { name: '撤销内核信任' }))
    await user.click(dialog().getByRole('button', { name: '确认撤销信任' }))
    expect(adapter.manageStandalone).toHaveBeenLastCalledWith({ action: 'forgetCore' })
    await user.click(nav('端口分配'))
    expect(nav('编辑端口 11809')).toBeVisible()
    expect(runtime().getByRole('status')).toHaveTextContent('未选择内核')
  })

  it.each([
    { scenario: 'empty', phase: '等待可用绑定', explanation: '还没有可启动的端口绑定' },
    { scenario: 'normal', phase: '需要处理', explanation: '无法保证固定节点链路' },
  ] as const)('explains $scenario launch without claiming a listener', async ({ scenario, phase, explanation }) => {
    const adapter = createDemoAdapter(scenario)
    const user = userEvent.setup()
    render(<ManagerView adapter={adapter} mode="synthetic" />)
    await runtime().findByText('模拟 · 未选择内核')
    await user.click(runtime().getByRole('button', { name: '设置独立内核' }))
    await user.click(await settings().findByRole('button', { name: '模拟选择内核' }))
    expect(await settings().findByText(`模拟 · ${phase}`)).toBeVisible()
    expect(settings().getByRole('status')).toHaveTextContent(explanation)
    expect(settings().getByRole('status')).not.toHaveTextContent('127.0.0.1')
  })

  it('withdraws old listening evidence on both pages while a replacement and its previous poll are unresolved', async () => {
    const adapter = fakeBridge()
    const command = deferred()
    const slow = deferred()
    const recovered = { ...listening, ports: [11809] }
    adapter.getStandalone.mockResolvedValue(ok(listening))
    adapter.manageStandalone.mockReturnValue(command.promise)
    render(<ManagerView adapter={adapter} mode="desktop" />)
    await runtime().findByText('正在监听')
    vi.useFakeTimers()
    try {
      fireEvent.click(nav('订阅管理'))
      fireEvent.click(nav('端口分配'))
      await act(async () => {})
      fireEvent.click(runtime().getByText('查看已核验的端口'))
      expect(runtime().getByText('10809')).toBeVisible()
      adapter.getStandalone.mockClear().mockReturnValueOnce(slow.promise).mockResolvedValue(ok(recovered))
      await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
      expect(adapter.getStandalone).toHaveBeenCalledTimes(1)
      fireEvent.click(nav('设置'))
      expect(settings().getByRole('status')).toHaveTextContent('已核验本地监听')
      await act(async () => { fireEvent.click(settings().getByRole('button', { name: '更换内核' })) })
      expect(adapter.manageStandalone).toHaveBeenCalledExactlyOnceWith({ action: 'chooseCore', expectedRevision: 12 })
      const expectPending = (panel: ReturnType<typeof within>) => {
        expect(panel.getByRole('status')).toHaveTextContent('等待独立操作结果')
        expect(panel.getByRole('status')).not.toHaveTextContent(/正在监听|已核验本地监听|1 个端口|未选择内核/)
        expect(panel.queryByText('查看已核验的端口')).not.toBeInTheDocument()
        expect(panel.queryByText('10809')).not.toBeInTheDocument()
      }
      expectPending(settings())
      expect(settings().getByRole('switch')).toBeDisabled()
      fireEvent.click(nav('端口分配'))
      expectPending(runtime())
      expect(runtime().getByRole('button', { name: '停止本次运行' })).toBeDisabled()
      expect(nav('编辑端口 10809')).toBeDisabled()
      await act(async () => slow.resolve(ok({ ...listening, phase: 'error', issue: 'stopFailed', ports: [] })))
      await act(async () => { await vi.advanceTimersByTimeAsync(9000) })
      expectPending(runtime())
      expect(adapter.getStandalone).toHaveBeenCalledTimes(1)
      await act(async () => command.resolve(ok(recovered)))
      expect(runtime().getByRole('status')).toHaveTextContent('正在监听')
      expect(adapter.getStandalone).toHaveBeenCalledTimes(2)
      fireEvent.click(runtime().getByText('查看已核验的端口'))
      expect(runtime().getByText('11809')).toBeVisible()
      expect(runtime().queryByText('10809')).not.toBeInTheDocument()
    } finally { vi.useRealTimers() }
  })

  it('polls without overlap, ignores the old result after a command, and pauses on the subscriptions page', async () => {
    const adapter = fakeBridge()
    render(<ManagerView adapter={adapter} mode="desktop" />)
    await runtime().findByText('未选择内核')
    vi.useFakeTimers()
    try {
      fireEvent.click(nav('订阅管理'))
      fireEvent.click(nav('端口分配'))
      await act(async () => {})
      const slow = deferred()
      const fresh = deferred()
      const recovered = { ...listening, ports: [11809, 11810] }
      adapter.getStandalone.mockClear().mockReturnValueOnce(slow.promise).mockReturnValueOnce(fresh.promise)
      await act(async () => { await vi.advanceTimersByTimeAsync(18_000) })
      expect(adapter.getStandalone).toHaveBeenCalledTimes(1)
      fireEvent.click(runtime().getByRole('button', { name: '设置独立内核' }))
      adapter.manageStandalone.mockResolvedValue(ok(recovered))
      await act(async () => { fireEvent.click(settings().getByRole('button', { name: '选择内核' })) })
      expect(settings().getByRole('status')).toHaveTextContent('2 个端口')
      expect(adapter.getStandalone).toHaveBeenCalledTimes(1)
      await act(async () => slow.resolve(ok(listening)))
      expect(settings().getByRole('status')).toHaveTextContent('2 个端口')
      expect(adapter.getStandalone).toHaveBeenCalledTimes(2)
      await act(async () => fresh.resolve(ok(recovered)))
      fireEvent.click(nav('订阅管理'))
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
      expect(adapter.getStandalone).toHaveBeenCalledTimes(2)
    } finally { vi.useRealTimers() }
  })
})
