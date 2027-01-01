import { Channel, invoke, isTauri } from '@tauri-apps/api/core'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TauriEntry } from '../../../src/renderer/tauri/Entry'
import { tauriManagerApi as api } from '../../../src/renderer/tauri/adapter'
import startupDocument from '../../../src/renderer/tauri/index.html?raw'
import { safeError, type ManagerStateDto, type StandaloneStatus } from '../../../src/shared/contracts'

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
  isTauri: vi.fn(),
  Channel: class<T> {
    constructor(public onmessage: (payload: T) => void) {}
  },
}))

vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: vi.fn() }))

const desktopWindow = {
  minimize: vi.fn<() => Promise<void>>(),
  toggleMaximize: vi.fn<() => Promise<void>>(),
  isMaximized: vi.fn<() => Promise<boolean>>(),
  close: vi.fn<() => Promise<void>>(),
}

const ipc = vi.mocked(invoke)
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const otherId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const foreignId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const revision = { expectedRevision: 0 }
const binding = { port: 18080, label: '测试端口', nodeId: null }
const pingRequest = { ...revision, nodeIds: [id] }
const state: ManagerStateDto = { revision: 0, sources: [], nodes: [], portBindings: [] }
const legacyStatus: StandaloneStatus = { configured: false, closeToTray: false, phase: 'unconfigured', ports: [], pendingChanges: false, issue: null }
const status = { ...legacyStatus, startHidden: false }
const settings = () => within(screen.getByRole('region', { name: '独立运行与托盘' }))
const runtime = () => within(screen.getByRole('region', { name: '独立端口' }))
const pingRow = { nodeId: id, status: 'ok', delayMs: 5, totalMs: 12 }
const applied = { outcome: 'applied', issue: null }
const fault = { code: 'SUBSCRIPTION_FETCH', stage: 'subscription', retryable: true }
const invalidRequest = { ok: false, error: safeError('INVALID_REQUEST', 'validation', '') }
const invalidReply = { ok: false, error: safeError('INTERNAL_ERROR', 'ipc', '') }
const ok = <T,>(value: T) => ({ ok: true, value })

function deferred<T = unknown>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function channelFor(callIndex: number) {
  const args = ipc.mock.calls[callIndex]?.[1]
  if (args && 'progress' in args && args.progress instanceof Channel) return args.progress
  throw new Error('Expected a request-scoped Channel')
}

beforeEach(() => {
  ipc.mockReset()
  vi.mocked(isTauri).mockReset().mockReturnValue(true)
  vi.mocked(getCurrentWindow, { partial: true }).mockReset().mockReturnValue(desktopWindow)
  desktopWindow.minimize.mockReset().mockResolvedValue(undefined)
  desktopWindow.toggleMaximize.mockReset().mockResolvedValue(undefined)
  desktopWindow.isMaximized.mockReset().mockResolvedValue(false)
  desktopWindow.close.mockReset().mockResolvedValue(undefined)
})

describe('Tauri Manager API', () => {
  const rename = { ...revision, from: '旧组', to: '新组' }
  const url = { ...revision, url: 'https://example.com/' }
  const move = { ...revision, bindingId: id, anchorId: otherId, position: 'before' as const }
  const route = { ...revision, route: { mode: 'local', protocol: 'socks5', port: 1080 } as const }
  const draftUpdate = { ...revision, binding: { ...binding, group: ' 测试分组 ', description: '  说明  ' }, deferApply: true as const }
  const mutation = { ...state, bindingApply: { outcome: 'pending', issue: null } }
  const select = { ...revision, bindingId: id, nodeId: null }
  const remove = { ...revision, bindingId: id }
  const removeSubscription = { ...revision, id }
  const examples = [
    { command: 'get_state', call: () => api.getState(), request: {}, value: state },
    { command: 'get_standalone', call: () => api.getStandalone(), request: {}, value: status },
    { command: 'manage_standalone', call: () => api.manageStandalone({ action: 'stop' }), request: { action: 'stop' }, value: status },
    { command: 'manage_standalone', call: () => api.manageStandalone({ action: 'setStartHidden', enabled: true }), request: { action: 'setStartHidden', enabled: true }, value: { ...status, startHidden: true } },
    { command: 'save_binding', call: () => api.saveBinding(draftUpdate), request: { ...draftUpdate, binding: { ...binding, group: '测试分组', description: '说明' } }, value: mutation },
    { command: 'select_node', call: () => api.selectNode(select), request: select, value: mutation },
    { command: 'delete_binding', call: () => api.deleteBinding(remove), request: remove, value: mutation },
    { command: 'wait_binding_apply', call: () => api.waitBindingApply(revision), request: revision, value: applied },
    { command: 'rename_binding_group', call: () => api.renameBindingGroup(rename), request: rename, value: state },
    { command: 'set_ping_url', call: () => api.setPingUrl(url), request: url, value: state },
    { command: 'move_binding', call: () => api.moveBinding(move), request: move, value: state },
    { command: 'ping_nodes', call: () => api.pingNodes(pingRequest), request: pingRequest, value: { results: [pingRow] } },
    { command: 'save_subscription', call: () => api.saveSubscription(url), request: url, value: state },
    { command: 'delete_subscription', call: () => api.deleteSubscription(removeSubscription), request: removeSubscription, value: state },
    { command: 'update_subscriptions', call: () => api.updateSubscriptions(revision), request: revision, value: { state, results: [{ id, ok: true, error: null }] } },
    { command: 'set_subscription_route', call: () => api.setSubscriptionRoute(route), request: route, value: state },
  ]

  it.each(examples)('uses the fixed $command name and nested, validated request', async ({ command, call, request, value }) => {
    ipc.mockResolvedValueOnce(ok(value))
    await expect(call()).resolves.toEqual(ok(value))
    const args = command === 'ping_nodes' ? { request, progress: channelFor(0) } : { request }
    expect(ipc).toHaveBeenCalledExactlyOnceWith(command, args)
  })

  it('rejects unknown, invalid, nullable and explicitly undefined fields before invoking', async () => {
    const unknown = { ...revision, binding: { ...binding, rawMapping: { server: 'example.com' } } }
    const badRevision = { ...revision, expectedRevision: Number.MAX_SAFE_INTEGER + 1 }
    const undefinedDescription = { ...revision, binding: { ...binding, description: undefined } }
    const nullDescription = { ...revision, binding: { ...binding, description: null } }
    const routeWithHost = { ...route, route: { ...route.route, host: 'example.com' } }

    for (const result of await Promise.all([
      api.saveBinding(unknown),
      api.updateSubscriptions(badRevision),
      api.updateSubscriptions({ ...revision, id: undefined }),
      api.saveBinding(undefinedDescription),
      api.saveBinding(nullDescription as unknown as typeof draftUpdate),
      api.setSubscriptionRoute(routeWithHost),
      api.pingNodes({ ...pingRequest, nodeIds: [id, id.toUpperCase()] }),
    ])) expect(result).toEqual(invalidRequest)
    expect(ipc).not.toHaveBeenCalled()
  })

  it('requires an unversioned boolean request and an extended strict status on both standalone commands', async () => {
    const action = 'setStartHidden'
    type Command = Parameters<typeof api.manageStandalone>[0]
    for (const request of [
      { action },
      { action, enabled: undefined },
      { action, enabled: 'true' },
      { action, enabled: true, expectedRevision: 0 },
    ]) await expect(api.manageStandalone(request as Command)).resolves.toEqual(invalidRequest)
    expect(ipc).not.toHaveBeenCalled()

    for (const value of [
      legacyStatus,
      { ...status, startHidden: 'false' },
      { ...status, startHidden: null },
      { ...status, extra: true },
    ]) {
      ipc.mockResolvedValueOnce(ok(value)).mockResolvedValueOnce(ok(value))
      await expect(api.getStandalone()).resolves.toEqual(invalidReply)
      await expect(api.manageStandalone({ action, enabled: true })).resolves.toEqual(invalidReply)
    }
  })

  it('preserves omission, null node assignment and explicit clearing', async () => {
    ipc.mockResolvedValue(ok(state))
    await api.saveBinding({ ...revision, binding: { ...binding, id } })
    await api.saveBinding({ ...revision, binding: { ...binding, id, description: '', group: '' } })
    expect(ipc).toHaveBeenNthCalledWith(1, 'save_binding', { request: { ...revision, binding: { ...binding, id } } })
    expect(ipc).toHaveBeenNthCalledWith(2, 'save_binding', { request: { ...revision, binding: { ...binding, id, description: '', group: '' } } })
  })

  it('preserves optional public DTO fields while applying shared display sanitization', async () => {
    const source = {
      id,
      subscriptionName: '测试订阅',
      lastReadAt: '2027-01-01T00:00:00Z',
      nodeCount: 1,
      skippedCount: 0,
      autoUpdateMinutes: 15,
      usage: { upload: 0, download: 200 },
    }
    const node = {
      id: otherId,
      sourceId: id,
      name: 'token=synthetic-fixture',
      protocol: 'vmess',
      sourceStatus: 'present',
      materializationStatus: 'unsupported',
      materializationIssue: { code: 'unsupportedField', field: 'ws-opts' },
      boundPortCount: 1,
    }
    const port = {
      ...binding,
      id: foreignId,
      nodeId: otherId,
      description: '办公室 / 家中',
      group: '测试分组',
      draftTarget: { nodeId: otherId, nodeName: node.name, sourceName: source.subscriptionName },
    }
    const workspace = { ...state, sources: [source], nodes: [node], portBindings: [port], subscriptionRoute: route.route, pingUrl: url.url, pingTargetId: foreignId }
    ipc.mockResolvedValueOnce(ok(workspace))
    await expect(api.getState()).resolves.toEqual(ok({
      ...workspace,
      nodes: [{ ...node, name: '节点名称已隐藏' }],
      portBindings: [{ ...port, draftTarget: { ...port.draftTarget, nodeName: '节点名称已隐藏' } }],
    }))
  })

  it('restores top-level and per-subscription faults with fixed safe messages', async () => {
    const error = safeError('SUBSCRIPTION_FETCH', 'subscription', '', true)
    ipc.mockResolvedValueOnce({ ok: false, error: fault })
    await expect(api.saveSubscription(url)).resolves.toEqual({ ok: false, error })
    ipc.mockResolvedValueOnce(ok({ state, results: [{ id, ok: false, error: fault }, { id: otherId, ok: true, error: null }] }))
    await expect(api.updateSubscriptions(revision)).resolves.toEqual(ok({ state, results: [{ id, ok: false, error }, { id: otherId, ok: true, error: null }] }))
  })

  it('withholds invalid or foreign replies and runtime errors without leaking details', async () => {
    ipc.mockRejectedValueOnce(new Error('private transport diagnostic'))
    await expect(api.getState()).resolves.toEqual(invalidReply)
    const invalidResponses = [
      { ok: true, value: state, extra: true },
      { ok: true, value: { ...state, rawMapping: { server: 'example.com' } } },
      { ok: false, error: { ...fault, code: 'E_NOT_PUBLIC' } },
      { ok: false, error: { ...fault, stage: 'not-public' } },
      { ok: false, error: { ...fault, retryable: 'true' } },
      { ok: false, error: { ...fault, safeMessage: 'private diagnostic' } },
      { ok: false, error: safeError('SUBSCRIPTION_FETCH', 'subscription', '', true) },
      { ok: true },
    ]
    for (const response of invalidResponses) {
      ipc.mockResolvedValueOnce(response)
      await expect(api.getState()).resolves.toEqual(invalidReply)
    }
    for (const results of [
      [{ id, ok: false, error: null }],
      [{ id, ok: true, error: fault }],
      [{ id, ok: false, error: { ...fault, info: 'private diagnostic' } }],
      [{ id, ok: true, error: null }, { id: id.toUpperCase(), ok: true, error: null }],
    ]) {
      ipc.mockResolvedValueOnce(ok({ state, results }))
      await expect(api.updateSubscriptions(revision)).resolves.toEqual(invalidReply)
    }
    ipc.mockResolvedValueOnce(ok({ outcome: 'pending', issue: null }))
    await expect(api.waitBindingApply(revision)).resolves.toEqual(invalidReply)
  })

  it('isolates pending Ping Channels and discards invalid, duplicate, foreign, and post-settlement progress', async () => {
    const first = deferred()
    const second = deferred()
    ipc.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const received = vi.fn().mockRejectedValue(new Error('observer only'))
    const nextReceived = vi.fn(() => { throw new Error('observer only') })
    const firstRun = api.pingNodes(pingRequest, received)
    const secondRun = api.pingNodes({ ...revision, nodeIds: [otherId] }, nextReceived)
    const a = channelFor(0)
    const b = channelFor(1)
    expect(a).not.toBe(b)
    const secondHandler = b.onmessage
    const otherRow = { ...pingRow, nodeId: otherId }

    a.onmessage({ ...pingRow, totalMs: 2 })
    a.onmessage({ ...pingRow, unexpected: 'raw content' })
    a.onmessage(otherRow)
    b.onmessage(pingRow)
    a.onmessage(pingRow)
    a.onmessage(pingRow)
    expect(received).toHaveBeenCalledExactlyOnceWith(pingRow)
    expect(nextReceived).not.toHaveBeenCalled()

    first.resolve(ok({ results: [pingRow] }))
    await expect(firstRun).resolves.toEqual(ok({ results: [pingRow] }))
    a.onmessage(otherRow)
    b.onmessage(otherRow)
    expect(nextReceived).toHaveBeenCalledExactlyOnceWith(otherRow)
    second.reject(new Error('the transport failed'))
    await expect(secondRun).resolves.toEqual(invalidReply)
    secondHandler(otherRow)
    expect(nextReceived).toHaveBeenCalledTimes(1)
  })

  it('stops observing a cancelled request and rejects missing, reordered or unrequested final rows', async () => {
    const pending = deferred()
    ipc.mockReturnValueOnce(pending.promise)
    const receiver = vi.fn()
    const run = api.pingNodes(pingRequest, receiver)
    const handler = channelFor(0).onmessage
    pending.resolve({ ok: false, error: { code: 'CANCELLED', stage: 'ping', retryable: false } })
    await expect(run).resolves.toEqual({ ok: false, error: safeError('CANCELLED', 'ping', '') })
    handler(pingRow)
    expect(receiver).not.toHaveBeenCalled()

    const otherRow = { ...pingRow, nodeId: otherId }
    const foreignRow = { ...pingRow, nodeId: foreignId }
    for (const results of [[pingRow], [otherRow, pingRow], [pingRow, foreignRow]]) {
      ipc.mockResolvedValueOnce(ok({ results }))
      await expect(api.pingNodes({ ...revision, nodeIds: [id, otherId] })).resolves.toEqual(invalidReply)
    }
  })
})

describe('Tauri production entry', () => {
  it('declares the dark scheme and renders a branded loading status before the module runs', () => {
    const html = new DOMParser().parseFromString(startupDocument, 'text/html')
    const scheme = html.head.querySelector('meta[name="color-scheme"]')
    const stylesheet = html.head.querySelector('link[rel="stylesheet"]')
    const script = html.querySelector('script[type="module"]')
    expect(scheme?.getAttribute('content')).toBe('dark')
    expect(stylesheet?.getAttribute('href')).toBe('./window.css')
    expect(script?.getAttribute('src')).toBe('./main.tsx')
    expect(scheme!.compareDocumentPosition(stylesheet!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(stylesheet!.compareDocumentPosition(script!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(html.querySelectorAll('script:not([src]), style')).toHaveLength(0)
    const startup = html.querySelector('#root main.tauri-startup')
    expect(startup?.querySelector('.tauri-startup-brand')?.textContent).toBe('AliasMode')
    expect(startup?.querySelector('img')?.getAttribute('src')).toBe('../assets/aliasmode.svg')
    expect(startup?.querySelector('[role="status"]')?.textContent).toBe('正在载入工作空间…')
  })

  it.each([false, true])('keeps only the window controls reachable while first loading (system dark: %s)', async dark => {
    const firstRead = deferred()
    ipc.mockImplementation(async command => command === 'get_state' ? firstRead.promise : ok(status))
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    vi.mocked(window.matchMedia).mockReturnValueOnce({ ...media, matches: dark })
    const user = userEvent.setup()
    render(<TauriEntry />)

    const startup = screen.getByRole('main')
    expect(startup).toHaveClass('tauri-startup')
    expect(within(startup).getByRole('region', { name: '正在载入工作空间' })).toHaveAttribute('aria-busy', 'true')
    expect(within(startup).getByRole('status')).toHaveTextContent('正在载入工作空间…')
    expect(within(startup).getByText('AliasMode')).toBeVisible()
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    const controls = within(screen.getByRole('group', { name: '窗口控制' })).getAllByRole('button')
    expect(screen.getAllByRole('button')).toEqual(controls)
    for (const control of controls) {
      await user.tab()
      expect(control).toHaveFocus()
    }
    const close = screen.getByRole('button', { name: '关闭窗口' })

    await act(async () => firstRead.resolve(ok(state)))
    expect(screen.getByRole('heading', { name: '从第一个稳定端口开始' })).toBeVisible()
    expect(startup).not.toBeInTheDocument()
    expect(close).toHaveFocus()
    expect(document.documentElement).toHaveAttribute('data-theme', dark ? 'dark' : 'light')
    await user.click(screen.getByRole('button', { name: dark ? '浅色' : '深色' }))
    expect(document.documentElement).toHaveAttribute('data-theme', dark ? 'light' : 'dark')
  })

  it('places the keyboard-operable startup switch directly after the close switch and saves each independently', async () => {
    const saving = deferred()
    let current = { ...status, configured: true, phase: 'running' as const, ports: [18080] }
    ipc.mockImplementation(async (command, args) => {
      if (command === 'get_state') return ok(state)
      if (command === 'get_standalone') return ok(current)
      if (command === 'manage_standalone') {
        const { action, enabled } = (args as { request: { action: string; enabled: boolean } }).request
        if (action === 'setStartHidden') {
          if (enabled) await saving.promise
          current = { ...current, startHidden: enabled }
        } else current = { ...current, closeToTray: enabled }
        return ok(current)
      }
      throw new Error('Unexpected test command')
    })
    const user = userEvent.setup()
    render(<TauriEntry />)
    await user.click(await screen.findByRole('button', { name: '设置' }))
    const close = settings().getByRole('switch', { name: '关闭窗口到托盘' })
    const start = settings().getByRole('switch', { name: '启动时不显示界面' })
    await waitFor(() => expect(start).toBeEnabled())
    expect(settings().getAllByRole('switch')).toEqual([close, start])
    expect(close.closest('.standalone-setting-row')?.nextElementSibling).toBe(start.closest('.standalone-setting-row'))
    expect(start).toHaveAccessibleDescription(/下次启动.*系统托盘.*从托盘打开窗口/)
    expect(start).toHaveAttribute('aria-checked', 'false')

    close.focus()
    await user.tab()
    expect(start).toHaveFocus()
    await user.keyboard(' ')
    expect(start).toBeDisabled()
    expect(close).toBeDisabled()
    expect(start).toHaveAttribute('aria-checked', 'false')
    expect(start).toHaveAccessibleDescription(/正在保存启动隐藏设置/)
    expect(runtime().getByText('正在监听')).toBeVisible()
    await user.click(close)
    expect(ipc.mock.calls.filter(([command]) => command === 'manage_standalone')).toEqual([
      ['manage_standalone', { request: { action: 'setStartHidden', enabled: true } }],
    ])

    const reads = ipc.mock.calls.filter(([command]) => command === 'get_standalone').length
    await act(async () => saving.resolve(undefined))
    expect(start).toHaveAttribute('aria-checked', 'true')
    expect(start).toHaveAccessibleDescription(/启动时不显示界面：已开启/)
    expect(close).toHaveAttribute('aria-checked', 'false')
    expect(ipc.mock.calls.filter(([command]) => command === 'get_standalone').length).toBeGreaterThan(reads)

    await user.click(close)
    await waitFor(() => expect(close).toHaveAttribute('aria-checked', 'true'))
    expect(start).toHaveAttribute('aria-checked', 'true')
    await user.click(start)
    await waitFor(() => expect(start).toHaveAttribute('aria-checked', 'false'))
    expect(close).toHaveAttribute('aria-checked', 'true')
    expect(ipc.mock.calls.filter(([command]) => command === 'manage_standalone')).toEqual([
      ['manage_standalone', { request: { action: 'setStartHidden', enabled: true } }],
      ['manage_standalone', { request: { action: 'setTray', enabled: true } }],
      ['manage_standalone', { request: { action: 'setStartHidden', enabled: false } }],
    ])
    expect(desktopWindow.close).not.toHaveBeenCalled()
  })

  it('disables the startup switch until a valid read and reports storage and transport failures without claiming success', async () => {
    const loading = deferred()
    const refreshed = deferred()
    const running = { ...status, closeToTray: true, configured: true, phase: 'running', ports: [18080] }
    let readResult = loading.promise
    const write = vi.fn().mockResolvedValueOnce(ok({ ...running, phase: 'error', ports: [], issue: 'storage' }))
      .mockRejectedValueOnce(new Error('private transport diagnostic'))
    ipc.mockImplementation(async (command) => {
      if (command === 'get_state') return ok(state)
      if (command === 'get_standalone') return readResult
      if (command === 'manage_standalone') return write()
      throw new Error('Unexpected test command')
    })
    const user = userEvent.setup()
    render(<TauriEntry />)
    await user.click(await screen.findByRole('button', { name: '设置' }))
    const start = settings().getByRole('switch', { name: '启动时不显示界面' })
    const close = settings().getByRole('switch', { name: '关闭窗口到托盘' })
    expect(start).toBeDisabled()
    expect(start).toHaveTextContent('未读取')
    await user.click(start)
    expect(write).not.toHaveBeenCalled()

    await act(async () => loading.resolve(ok(legacyStatus)))
    expect(await runtime().findByText('状态不可用')).toBeVisible()
    expect(start).toBeDisabled()
    readResult = Promise.resolve(ok(running))
    await user.click(runtime().getByRole('button', { name: '刷新独立状态' }))
    await waitFor(() => expect(start).toBeEnabled())

    await user.click(start)
    expect(start).toHaveAccessibleDescription(/无法保存启动隐藏设置/)
    expect(start).toHaveAttribute('aria-checked', 'false')
    expect(close).toHaveAttribute('aria-checked', 'true')

    readResult = refreshed.promise
    await user.click(start)
    expect(start).toHaveAccessibleDescription(/未能确认启动隐藏设置/)
    expect(start).toHaveAttribute('aria-checked', 'false')
    expect(close).toHaveAttribute('aria-checked', 'true')
    expect(runtime().getByText('独立内核状态待确认')).toBeVisible()
    expect(runtime().queryByText(/已核验本地监听/)).not.toBeInTheDocument()
    expect(screen.queryByText('private transport diagnostic')).not.toBeInTheDocument()

    await act(async () => refreshed.resolve(ok(running)))
    expect(runtime().getByText('正在监听')).toBeVisible()
    expect(start).toBeEnabled()
  })

  it('reports a saved startup preference while retaining the earlier tray storage error', async () => {
    let current = status
    ipc.mockImplementation(async (command, args) => {
      if (command === 'get_state') return ok(state)
      if (command === 'get_standalone') return ok(current)
      if (command === 'manage_standalone') {
        const { action, enabled } = (args as { request: { action: string; enabled: boolean } }).request
        // Rust rolls back the tray change, retaining its storage issue in later status replies.
        if (action === 'setTray') current = { ...current, issue: 'storage' }
        else if (action === 'setStartHidden') current = { ...current, startHidden: enabled }
        else throw new Error('Unexpected standalone action')
        return ok(current)
      }
      throw new Error('Unexpected test command')
    })
    const user = userEvent.setup()
    render(<TauriEntry />)
    await user.click(await screen.findByRole('button', { name: '设置' }))
    const close = settings().getByRole('switch', { name: '关闭窗口到托盘' })
    const start = settings().getByRole('switch', { name: '启动时不显示界面' })
    await waitFor(() => expect(close).toBeEnabled())

    await user.click(close)
    expect(close).toHaveAttribute('aria-checked', 'false')
    expect(close).toHaveAccessibleDescription(/无法保存托盘设置/)

    await user.click(start)
    expect(start).toHaveAttribute('aria-checked', 'true')
    expect(start).toHaveAccessibleDescription(/启动时不显示界面：已开启/)
    expect(close).toHaveAttribute('aria-checked', 'false')
    expect(close).toHaveAccessibleDescription(/无法保存托盘设置/)
    expect(runtime().getByRole('status')).toHaveTextContent('无法读取或保存独立运行设置')
  })

  it('gates an ordinary browser without loading a workspace', () => {
    vi.mocked(isTauri).mockReturnValue(false)
    render(<TauriEntry />)
    expect(screen.getByRole('heading', { name: '桌面接口不可用' })).toBeVisible()
    expect(screen.queryByRole('group', { name: '窗口控制' })).not.toBeInTheDocument()
    expect(getCurrentWindow).not.toHaveBeenCalled()
    expect(ipc).not.toHaveBeenCalled()
  })

  it('places keyboard-operable native controls beside the draggable workspace header', async () => {
    const user = userEvent.setup()
    ipc.mockReturnValue(new Promise(() => {}))
    desktopWindow.isMaximized.mockResolvedValueOnce(true)
    render(<TauriEntry />)

    const group = within(screen.getByRole('group', { name: '窗口控制' }))
    const minimize = group.getByRole('button', { name: '最小化' })
    const restore = await group.findByRole('button', { name: '还原' })
    const close = group.getByRole('button', { name: '关闭窗口' })
    const header = screen.getByRole('banner')
    expect(header).toHaveClass('topbar')
    expect(header).toContainElement(minimize)
    expect(header).toContainElement(close)
    expect(header).toHaveTextContent('桌面 · 独立运行')
    const dragRegion = within(header).getByText('端口分配').closest('[data-tauri-drag-region]')
    expect(dragRegion).toBeInTheDocument()
    expect(dragRegion).not.toContainElement(minimize)
    expect(dragRegion?.querySelector('button, a, [tabindex]')).toBeNull()

    minimize.focus()
    await user.keyboard('{Enter}')
    expect(desktopWindow.minimize).toHaveBeenCalledTimes(1)
    await user.tab()
    expect(restore).toHaveFocus()
    await user.keyboard(' ')
    expect(desktopWindow.toggleMaximize).toHaveBeenCalledTimes(1)
    expect(await group.findByRole('button', { name: '最大化' })).toHaveFocus()
    await user.tab()
    expect(close).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(desktopWindow.close).toHaveBeenCalledTimes(1)
  })

  it('reconciles external resizes, ignores stale reads and removes the resize listener on unmount', async () => {
    ipc.mockReturnValue(new Promise(() => {}))
    const initialRead = deferred<boolean>()
    desktopWindow.isMaximized.mockReturnValueOnce(initialRead.promise)
    const { unmount } = render(<TauriEntry />)
    desktopWindow.isMaximized.mockResolvedValueOnce(true)
    fireEvent(window, new Event('resize'))
    expect(await screen.findByRole('button', { name: '还原' })).toBeVisible()

    await act(async () => initialRead.resolve(false))
    expect(screen.getByRole('button', { name: '还原' })).toBeVisible()
    fireEvent(window, new Event('resize'))
    expect(await screen.findByRole('button', { name: '最大化' })).toBeVisible()
    unmount()
    const reads = desktopWindow.isMaximized.mock.calls.length
    fireEvent(window, new Event('resize'))
    expect(desktopWindow.isMaximized).toHaveBeenCalledTimes(reads)
  })

  it('handles rejected window calls and lets users retry', async () => {
    ipc.mockReturnValue(new Promise(() => {}))
    desktopWindow.isMaximized.mockRejectedValueOnce(new Error('private window diagnostic'))
    desktopWindow.toggleMaximize.mockRejectedValueOnce(new Error('private window diagnostic'))
    render(<TauriEntry />)
    const group = within(screen.getByRole('group', { name: '窗口控制' }))
    fireEvent.click(group.getByRole('button', { name: '最大化' }))
    expect(await group.findByText('窗口操作失败')).toBeVisible()
    expect(group.queryByText('private window diagnostic')).not.toBeInTheDocument()

    desktopWindow.isMaximized.mockResolvedValueOnce(true)
    fireEvent.click(group.getByRole('button', { name: '最大化' }))
    expect(await group.findByRole('button', { name: '还原' })).toBeVisible()
    expect(group.getByRole('status')).toBeEmptyDOMElement()
  })

  it('reuses accessible loading, safe error, empty, disabled and deferred success states', async () => {
    const firstRead = deferred()
    const applying = deferred()
    const draft = { ...binding, id, draftTarget: null }
    let readCount = 0
    ipc.mockImplementation(async (command) => {
      switch (command) {
        case 'get_state': return ++readCount === 1 ? firstRead.promise : ok(state)
        case 'get_standalone': return ok(status)
        case 'save_binding': return ok({ ...state, revision: 1, portBindings: [draft], bindingApply: { outcome: 'pending', issue: null } })
        case 'wait_binding_apply': return applying.promise
        default: throw new Error('Unexpected command')
      }
    })
    render(<TauriEntry />)
    const startup = screen.getByRole('main')
    expect(screen.getByRole('region', { name: '正在载入工作空间' })).toHaveAttribute('aria-busy', 'true')
    expect(screen.queryByRole('button', { name: '添加端口' })).not.toBeInTheDocument()
    const windowClose = screen.getByRole('button', { name: '关闭窗口' })
    expect(windowClose).toBeEnabled()
    await act(async () => firstRead.reject(new Error('private diagnostic')))
    expect(await screen.findByRole('alert')).toHaveTextContent('暂时无法载入')
    expect(startup).not.toBeInTheDocument()
    expect(screen.getByRole('main')).not.toHaveClass('tauri-startup')
    expect(document.documentElement).toHaveAttribute('data-theme', 'light')
    const add = screen.getByRole('button', { name: '添加端口' })
    expect(add).toBeDisabled()
    expect(screen.getByRole('button', { name: '关闭窗口' })).toBe(windowClose)
    expect(screen.queryByText('private diagnostic')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重新载入工作空间' }))
    expect(await screen.findByRole('heading', { name: '从第一个稳定端口开始' })).toBeVisible()
    expect(add).toBeEnabled()

    fireEvent.click(add)
    const modal = within(screen.getByRole('dialog', { name: '添加一个端口' }))
    const submit = modal.getByRole('button', { name: '添加空端口' })
    expect(submit).toBeDisabled()
    fireEvent.change(modal.getByRole('spinbutton', { name: /^端口号/ }), { target: { value: '18080' } })
    fireEvent.change(modal.getByRole('textbox', { name: '端口名称' }), { target: { value: binding.label } })
    fireEvent.click(submit)
    expect(await screen.findByText(/正在应用独立端口配置/)).toBeVisible()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(ipc).toHaveBeenCalledWith('save_binding', { request: { ...revision, binding, deferApply: true } })
    await waitFor(() => expect(ipc).toHaveBeenCalledWith('wait_binding_apply', { request: { expectedRevision: 1 } }))
    await act(async () => applying.resolve(ok(applied)))
    expect(await screen.findByText(/独立端口配置已应用/)).toBeVisible()
    expect(screen.getByRole('button', { name: '编辑端口 18080' })).toBeEnabled()
  })
})
