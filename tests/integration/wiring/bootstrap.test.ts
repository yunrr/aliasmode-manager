import { pathToFileURL } from 'node:url'
import { basename, join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { safeError, type ApiResult } from '../../../src/shared/contracts.js'
import { IPC_CHANNELS, PING_NODES_PROGRESS_IPC } from '../../../src/shared/ipc-channels.js'
import type { PingProbe, ProbeReply } from '../../../src/main/standalone/ping-probe.js'
import type { StandalonePreferences } from '../../../src/main/standalone/preferences.js'
import type { OwnedCore } from '../../../src/main/standalone/windows.js'
import type { SubscriptionLoader, SubscriptionPayload } from '../../../src/main/subscriptions/import.js'
import { SUBSCRIPTIONS_STATE_FILENAME } from '../../../src/main/storage/state-repository.js'
import type { AppState } from '../../../src/shared/state.js'
import { deferred, id, payload, seed, url } from './fixture.js'

interface FakeWindow {
  webContents: { mainFrame: { url: string; send: ReturnType<typeof vi.fn> }; destroyed: boolean }
  close(): void
  isDestroyed(): boolean
}
type Invoke = (event: { sender: unknown; senderFrame: unknown }, request: unknown) => Promise<unknown>
const mock = vi.hoisted(() => ({
  state: null as AppState | null,
  preferences: null as StandalonePreferences | null,
  stores: vi.fn(), readState: vi.fn(), saveState: vi.fn(), prefsRead: vi.fn(), loader: vi.fn<SubscriptionLoader>(), showOpenDialog: vi.fn(), showMessageBox: vi.fn(),
  packaged: true, lock: vi.fn(() => true), loadFile: vi.fn(), loadUrl: vi.fn(), quit: vi.fn(), showErrorBox: vi.fn(),
  handle: vi.fn(), removeHandler: vi.fn(), setWindowOpenHandler: vi.fn(), onWebContents: vi.fn(), webPreferences: vi.fn(), windowIcon: vi.fn(),
  handlers: new Map<string, Invoke>(), events: new Map<string, (event?: { preventDefault(): void }) => void>(), windows: [] as FakeWindow[],
  host: vi.fn(), inspect: vi.fn(), launch: vi.fn(), probe: vi.fn<PingProbe>(), trayIcon: vi.fn(), menu: vi.fn(),
  setApplicationMenu: vi.fn(), trayDestroyed: vi.fn(), imageEmpty: vi.fn(() => false), exited: vi.fn(),
}))

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  return {
    app: {
      requestSingleInstanceLock: mock.lock,
      quit: () => {
        mock.quit()
        const preventDefault = vi.fn()
        mock.events.get('before-quit')?.({ preventDefault })
        if (preventDefault.mock.calls.length === 0) mock.exited()
      },
      on: (name: string, fn: (event?: { preventDefault(): void }) => void) => mock.events.set(name, fn),
      get isPackaged() { return mock.packaged },
      whenReady: async () => undefined,
      getPath: () => resolve('.runtime', 'synthetic-app'), getAppPath: () => resolve('.runtime', 'synthetic-app'),
    },
    BrowserWindow: class extends EventEmitter {
      webContents = new class extends EventEmitter {
        setWindowOpenHandler = mock.setWindowOpenHandler
        mainFrame = { url: pathToFileURL(rendererPath).href, send: vi.fn(), detached: false, isDestroyed: () => this.destroyed }
        destroyed = false
        isDestroyed() { return this.destroyed }
        override on(name: string, listener: (...args: unknown[]) => void) {
          mock.onWebContents(name, listener)
          return super.on(name, listener)
        }
      }()
      constructor(options: { icon: string; webPreferences: unknown }) {
        super()
        mock.windows.push(this)
        mock.windowIcon(options.icon)
        mock.webPreferences(options.webPreferences)
      }
      isDestroyed() { return this.webContents.destroyed }
      destroy() {
        this.webContents.destroyed = true
        this.emit('closed')
        mock.events.get('window-all-closed')?.()
      }
      close() { this.emit('close', { preventDefault: vi.fn() }) }
      loadFile = mock.loadFile
      loadURL = mock.loadUrl
    },
    Tray: class extends EventEmitter {
      setToolTip() { /* no native effects */ }
      setContextMenu() { /* no native effects */ }
      private destroyed = false
      isDestroyed() { return this.destroyed }
      destroy() { this.destroyed = true; mock.trayDestroyed() }
    },
    nativeImage: { createFromPath: (path: string) => { mock.trayIcon(path); return { isEmpty: mock.imageEmpty } } },
    Menu: { buildFromTemplate: mock.menu, setApplicationMenu: mock.setApplicationMenu },
    dialog: { showOpenDialog: mock.showOpenDialog, showMessageBox: mock.showMessageBox, showErrorBox: mock.showErrorBox },
    ipcMain: {
      handle(channel: string, fn: Invoke) {
        if (mock.handlers.has(channel)) throw new Error('Duplicate IPC handler')
        mock.handlers.set(channel, fn)
        mock.handle(channel, fn)
      },
      removeHandler(channel: string) { mock.handlers.delete(channel); mock.removeHandler(channel) },
    },
    safeStorage: { isAsyncEncryptionAvailable: vi.fn(), encryptStringAsync: vi.fn(), decryptStringAsync: vi.fn() },
  }
})

vi.mock('../../../src/main/storage/atomic-encrypted-store.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../src/main/storage/atomic-encrypted-store.js')>(),
  AtomicEncryptedStore: class {
    constructor(private readonly path: string) { mock.stores(path) }
    async load() {
      if (basename(this.path) === 'standalone-v1.bin') return mock.prefsRead()
      if (basename(this.path) !== SUBSCRIPTIONS_STATE_FILENAME) throw new Error('Unexpected storage access in production wiring')
      return mock.readState()
    }
    async save(value: AppState | StandalonePreferences) {
      if (basename(this.path) === 'standalone-v1.bin' && 'core' in value) mock.preferences = value
      else if (basename(this.path) === SUBSCRIPTIONS_STATE_FILENAME && 'schemaVersion' in value) await mock.saveState(value)
      else throw new Error('Unexpected storage save in production wiring')
    }
  },
}))

vi.mock('../../../src/main/standalone/windows.js', () => ({
  createWindowsHost: (path: string) => { mock.host(path); return { inspect: mock.inspect, launch: mock.launch } },
}))

vi.mock('../../../src/main/subscriptions/import.js', () => ({ loadSubscription: mock.loader }))
vi.mock('../../../src/main/standalone/ping-probe.js', () => ({ probeProxyDelay: mock.probe }))

const appPath = resolve('.runtime', 'synthetic-app')
const resourcesPath = resolve('.runtime', 'synthetic-resources')
const originalResourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
const rendererPath = join(appPath, 'out/renderer/index.html')
const core = { path: 'C:\\synthetic\\mihomo.exe', sha256: 'a'.repeat(64) }
const eventFor = ({ webContents }: FakeWindow) => ({ sender: webContents, senderFrame: webContents.mainFrame })
const invoke = (channel: string, request: unknown, window = mock.windows.at(-1)!) => mock.handlers.get(channel)!(eventFor(window), request)
const ready = async () => vi.waitFor(async () => expect(await invoke(IPC_CHANNELS.getStandalone, {})).toMatchObject({ ok: true }))
const subscription = { expectedRevision: 0, subscriptionName: '合成订阅', url }
const preferenceCommand = { action: 'setTray', enabled: false } as const
const ping = { expectedRevision: 0, nodeIds: [id(2)] }
const nodeRoute = { mode: 'node', nodeId: id(3) } as const
const nodeUrl = 'https://example.com/synthetic-subscription'
const draft = { expectedRevision: 0, binding: { port: 21002, label: '', nodeId: null } }
const notReady = { ok: false, error: { code: 'NOT_READY' } }
const cancelled = { ok: false, error: { code: 'CANCELLED' } }

function stateWithBoundPort() {
  const state = seed()
  state.portBindings = [{ id: id(9), nodeId: id(2), port: 21001, label: 'Fixture' }]
  return state
}

beforeEach(() => {
  vi.resetModules()
  vi.resetAllMocks()
  mock.state = null
  mock.preferences = null
  mock.packaged = true
  mock.handlers.clear()
  mock.events.clear()
  mock.windows.length = 0
  mock.readState.mockImplementation(() => mock.state)
  mock.saveState.mockImplementation((state: AppState) => { mock.state = structuredClone(state) })
  mock.loader.mockResolvedValue({ ok: true, value: payload })
  mock.prefsRead.mockImplementation(() => mock.preferences)
  mock.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] })
  mock.showMessageBox.mockResolvedValue({ response: 0 })
  vi.stubEnv('ELECTRON_RENDERER_URL', '')
  Object.defineProperty(process, 'resourcesPath', { configurable: true, value: resourcesPath })
})

afterEach(() => {
  vi.restoreAllMocks()
  if (originalResourcesPath) Object.defineProperty(process, 'resourcesPath', originalResourcesPath)
  else Reflect.deleteProperty(process, 'resourcesPath')
  vi.unstubAllEnvs()
})

it('boots the real main entry with only the new business store and unchanged preferences, without external effects', async () => {
  vi.stubEnv('ELECTRON_RENDERER_URL', 'http://127.0.0.1:5173/?demo=1')
  await import('../../../src/main/index.js')
  await vi.waitFor(() => expect(mock.loadFile).toHaveBeenCalledWith(rendererPath))
  expect(mock.lock).toHaveBeenCalledTimes(1)
  expect(mock.setApplicationMenu).toHaveBeenCalledExactlyOnceWith(null)
  expect(mock.setApplicationMenu).toHaveBeenCalledBefore(mock.windowIcon)
  expect(mock.stores.mock.calls).toEqual([[join(appPath, 'subscriptions-v2.bin')], [join(appPath, 'standalone-v1.bin')]])
  expect(mock.readState).toHaveBeenCalledTimes(1)
  expect(mock.saveState).not.toHaveBeenCalled()
  expect(mock.prefsRead).toHaveBeenCalledTimes(1)
  expect(mock.host).toHaveBeenCalledExactlyOnceWith(join(appPath, 'standalone'))
  expect(mock.windowIcon).toHaveBeenCalledWith(join(resourcesPath, 'icon.ico'))
  expect(mock.webPreferences).toHaveBeenCalledWith(expect.objectContaining({ contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true, webviewTag: false, allowRunningInsecureContent: false, devTools: false }))
  expect(mock.setWindowOpenHandler.mock.calls[0][0]()).toEqual({ action: 'deny' })
  for (const kind of ['will-navigate', 'will-redirect']) {
    const callback = mock.onWebContents.mock.calls.find(([event]) => event === kind)![1]
    const preventDefault = vi.fn()
    callback({ preventDefault }, `${pathToFileURL(rendererPath).href}?demo=1`)
    expect(preventDefault).toHaveBeenCalledTimes(1)
  }
  expect(mock.handle.mock.calls.map(([channel]) => channel).sort()).toEqual([...Object.values(IPC_CHANNELS), PING_NODES_PROGRESS_IPC.invoke].sort())
  expect(await invoke(IPC_CHANNELS.getState, {})).toEqual({ ok: true, value: { revision: 0, sources: [], nodes: [], portBindings: [] } })
  expect(mock.state).toBeNull()
  expect(mock.saveState).not.toHaveBeenCalled()
  const rejected = { ok: false, error: { code: 'INVALID_REQUEST' } }
  const { sender, senderFrame } = eventFor(mock.windows[0])
  const add = mock.handlers.get(IPC_CHANNELS.saveSubscription)!
  const otherFrame = { url: senderFrame.url }
  expect(await add({ sender, senderFrame: otherFrame }, subscription)).toMatchObject(rejected)
  expect(await add({ sender: { mainFrame: senderFrame }, senderFrame }, subscription)).toMatchObject(rejected)
  senderFrame.url += '#untrusted'
  expect(await add({ sender, senderFrame }, subscription)).toMatchObject(rejected)
  senderFrame.url = pathToFileURL(rendererPath).href
  expect(await add({ sender, senderFrame }, { ...subscription, extra: true })).toMatchObject(rejected)
  for (const effect of [mock.showOpenDialog, mock.loader, mock.loadUrl, mock.showErrorBox, mock.quit, mock.inspect, mock.launch]) expect(effect).not.toHaveBeenCalled()
})

it('fails closed for writes, the picker and Ping until encrypted preferences are read', async () => {
  const preferences = deferred<StandalonePreferences>()
  mock.prefsRead.mockReturnValue(preferences.promise)
  await import('../../../src/main/index.js')
  await vi.waitFor(() => expect(mock.loadFile).toHaveBeenCalled())
  expect(await invoke(IPC_CHANNELS.saveSubscription, subscription)).toMatchObject(notReady)
  expect(await invoke(IPC_CHANNELS.saveBinding, draft)).toMatchObject(notReady)
  expect(await invoke(IPC_CHANNELS.pingNodes, ping)).toMatchObject(notReady)
  expect(await invoke(IPC_CHANNELS.manageStandalone, { action: 'chooseCore', expectedRevision: 0 })).toMatchObject(notReady)
  expect(await invoke(IPC_CHANNELS.getState, {})).toMatchObject({ ok: true, value: { revision: 0 } })
  expect(mock.showOpenDialog).not.toHaveBeenCalled()
  expect(mock.loader).not.toHaveBeenCalled()
  preferences.resolve({ core, closeToTray: false })
  await ready()
  expect(await invoke(IPC_CHANNELS.getStandalone, {})).toMatchObject({ ok: true, value: { configured: true, phase: 'idle', issue: 'empty' } })
  expect(mock.launch).not.toHaveBeenCalled()
})

it('honors an early ordinary close as soon as the saved tray is restored, without waiting for core startup', async () => {
  const preferences = deferred<StandalonePreferences>()
  const launch = deferred<OwnedCore>()
  mock.prefsRead.mockReturnValue(preferences.promise)
  mock.state = stateWithBoundPort()
  mock.inspect.mockResolvedValue(core)
  mock.launch.mockReturnValue(launch.promise)
  await import('../../../src/main/index.js')
  await vi.waitFor(() => expect(mock.loadFile).toHaveBeenCalled())
  const first = mock.windows[0]
  first.close()
  first.close()
  expect(mock.quit).not.toHaveBeenCalled()
  expect(first.isDestroyed()).toBe(false)
  preferences.resolve({ core, closeToTray: true })
  await vi.waitFor(() => expect(mock.launch).toHaveBeenCalledTimes(1))
  expect(first.webContents.destroyed).toBe(true)
  expect(mock.handlers.size).toBe(0)
  expect(mock.quit).not.toHaveBeenCalled()
  mock.events.get('second-instance')?.()
  expect(mock.windows).toHaveLength(2)
  launch.resolve({ alive: () => true, supervisionLost: new AbortController().signal, stop: vi.fn() })
  await ready()
  expect(await invoke(IPC_CHANNELS.getStandalone, {})).toMatchObject({ ok: true, value: { phase: 'running', ports: [21001] } })
  expect(mock.launch).toHaveBeenCalledTimes(1)
})

it.each([false, true])('quits after a queued ordinary close if no tray can be used (persisted opt-in: %s)', async (closeToTray) => {
  const preferences = deferred<StandalonePreferences>()
  mock.prefsRead.mockReturnValue(preferences.promise)
  mock.imageEmpty.mockReturnValue(true)
  mock.state = stateWithBoundPort()
  await import('../../../src/main/index.js')
  await vi.waitFor(() => expect(mock.loadFile).toHaveBeenCalled())
  const first = mock.windows[0]
  first.close()
  expect(mock.quit).not.toHaveBeenCalled()
  preferences.resolve({ core, closeToTray })
  await vi.waitFor(() => expect(mock.exited).toHaveBeenCalledTimes(1))
  expect(first.webContents.destroyed).toBe(true)
  expect(mock.trayIcon.mock.calls).toEqual(closeToTray ? [[join(resourcesPath, 'icon.ico')], [join(resourcesPath, 'tray.png')]] : [])
  expect(mock.inspect).not.toHaveBeenCalled()
  expect(mock.launch).not.toHaveBeenCalled()
})

it('takes explicit app quit immediately even when an ordinary close is waiting for preferences', async () => {
  const preferences = deferred<StandalonePreferences>()
  mock.prefsRead.mockReturnValue(preferences.promise)
  mock.state = stateWithBoundPort()
  await import('../../../src/main/index.js')
  await vi.waitFor(() => expect(mock.loadFile).toHaveBeenCalled())
  mock.windows[0].close()
  const { app } = await import('electron')
  app.quit()
  expect(mock.quit).toHaveBeenCalledTimes(1)
  expect(mock.handlers.size).toBe(0)
  preferences.resolve({ core, closeToTray: true })
  await vi.waitFor(() => expect(mock.exited).toHaveBeenCalledTimes(1))
  expect(mock.trayIcon).not.toHaveBeenCalled()
  expect(mock.inspect).not.toHaveBeenCalled()
  expect(mock.launch).not.toHaveBeenCalled()
})

it('blocks edits during boot, then applies a durable save even when its renderer closes to tray', async () => {
  const launch = deferred<OwnedCore>()
  let alive = true
  const stop = vi.fn(async () => { alive = false })
  const replacement = deferred<OwnedCore>()
  mock.preferences = { core, closeToTray: true }
  mock.state = stateWithBoundPort()
  mock.inspect.mockResolvedValue(core)
  mock.launch.mockReturnValue(launch.promise)
  await import('../../../src/main/index.js')
  await vi.waitFor(() => expect(mock.launch).toHaveBeenCalledTimes(1))
  expect(await invoke(IPC_CHANNELS.getState, {})).toMatchObject({ ok: true })
  expect(await invoke(IPC_CHANNELS.saveBinding, draft)).toMatchObject(notReady)
  expect(await invoke(IPC_CHANNELS.updateSubscriptions, { expectedRevision: 0 })).toMatchObject(notReady)
  expect(await invoke(IPC_CHANNELS.pingNodes, ping)).toMatchObject(notReady)
  expect(await invoke(IPC_CHANNELS.manageStandalone, preferenceCommand)).toMatchObject(notReady)
  expect(mock.loader).not.toHaveBeenCalled()
  expect(mock.showMessageBox).not.toHaveBeenCalled()
  expect(mock.saveState).not.toHaveBeenCalled()
  launch.resolve({ alive: () => alive, supervisionLost: new AbortController().signal, stop })
  await ready()
  mock.launch.mockImplementationOnce(() => replacement.promise)
  const edit = { expectedRevision: 0, binding: { ...mock.state.portBindings[0], port: 21002 } }
  const saving = invoke(IPC_CHANNELS.saveBinding, edit)
  await vi.waitFor(() => expect(mock.launch).toHaveBeenCalledTimes(2))
  expect(alive).toBe(false)
  expect(mock.state?.revision).toBe(1)
  const [, plan, signal] = mock.launch.mock.calls[1]
  expect(plan.ports).toEqual([21002])
  mock.windows[0].close()
  expect(mock.windows[0].isDestroyed()).toBe(true)
  expect(mock.handlers.size).toBe(0)
  expect(signal.aborted).toBe(false)
  replacement.resolve({ alive: () => true, supervisionLost: new AbortController().signal, stop: vi.fn() })
  expect(await saving).toMatchObject({
    ok: true, value: { revision: 1, portBindings: [{ port: 21002 }], bindingApply: { outcome: 'applied', issue: null } },
  })
  mock.events.get('second-instance')?.()
  expect(await invoke(IPC_CHANNELS.getStandalone, {})).toMatchObject({ ok: true, value: { ports: [21002], phase: 'running', pendingChanges: false } })
  expect(mock.launch).toHaveBeenCalledTimes(2)
  expect(stop).toHaveBeenCalledOnce()
})

it('destroys the opted-in renderer and binds native consent only to its originating trusted window', async () => {
  mock.preferences = { core: null, closeToTray: true }
  await import('../../../src/main/index.js')
  await ready()
  const initial = mock.windows[0]
  const request = { action: 'chooseCore', expectedRevision: 0 }
  const selected = deferred<typeof core>()
  mock.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [core.path] })
  mock.inspect.mockReturnValueOnce(selected.promise).mockResolvedValue(core)
  const pending = invoke(IPC_CHANNELS.manageStandalone, request)
  await vi.waitFor(() => expect(mock.inspect).toHaveBeenCalledWith(core.path))
  initial.close()
  expect(initial.webContents.destroyed).toBe(true)
  expect(mock.handlers.size).toBe(0)
  expect(mock.removeHandler.mock.calls.map(([channel]) => channel).sort()).toEqual([...Object.values(IPC_CHANNELS), PING_NODES_PROGRESS_IPC.invoke].sort())
  expect(mock.quit).not.toHaveBeenCalled()
  mock.events.get('second-instance')?.()
  mock.events.get('activate')?.()
  expect(mock.windows).toHaveLength(2)
  expect(mock.setApplicationMenu).toHaveBeenCalledExactlyOnceWith(null)
  expect(mock.stores).toHaveBeenCalledTimes(2)
  expect(mock.readState).toHaveBeenCalledTimes(1)
  expect(mock.prefsRead).toHaveBeenCalledTimes(1)
  expect(mock.host).toHaveBeenCalledTimes(1)
  expect(mock.trayIcon).toHaveBeenCalledExactlyOnceWith(join(resourcesPath, 'icon.ico'))
  expect(mock.menu).toHaveBeenCalledWith([expect.objectContaining({ label: '显示 Manager' }), expect.objectContaining({ label: '退出' })])
  expect(await invoke(IPC_CHANNELS.getState, {}, initial)).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
  selected.resolve(core)
  expect(await pending).toMatchObject({ ok: true, value: { issue: 'cancelled' } })
  expect(mock.showMessageBox).not.toHaveBeenCalled()
  const choice = await invoke(IPC_CHANNELS.manageStandalone, request)
  expect(choice).toMatchObject({ ok: true, value: { configured: false, issue: 'cancelled' } })
  expect(mock.showOpenDialog).toHaveBeenLastCalledWith(mock.windows[1], expect.objectContaining({ properties: ['openFile'], filters: [{ name: '可执行文件', extensions: ['exe'] }] }))
  expect(mock.showMessageBox).toHaveBeenCalledWith(mock.windows[1], expect.objectContaining({ cancelId: 0, defaultId: 0, buttons: ['取消', '信任并允许运行'] }))
  const detail = mock.showMessageBox.mock.calls[0][1].detail as string
  for (const text of [core.path, core.sha256, '已保存的端口绑定', '以后每次启动 Manager']) expect(detail).toContain(text)
  expect(JSON.stringify(choice)).not.toContain(core.sha256)
  expect(JSON.stringify(choice)).not.toContain('mihomo.exe')
  expect(mock.preferences).toEqual({ core: null, closeToTray: true })
  expect(mock.launch).not.toHaveBeenCalled()
})

it('cancels a startup launch and awaits the late child cleanup before completing default close', async () => {
  mock.preferences = { core, closeToTray: false }
  mock.state = stateWithBoundPort()
  mock.inspect.mockResolvedValue(core)
  const launch = deferred<OwnedCore>()
  const cleaning = deferred<void>()
  let alive = true
  const stop = vi.fn(() => cleaning.promise)
  let startupSignal: AbortSignal | undefined
  mock.launch.mockImplementation((_core, _plan, signal: AbortSignal) => {
    startupSignal = signal
    return launch.promise
  })
  await import('../../../src/main/index.js')
  await vi.waitFor(() => expect(mock.launch).toHaveBeenCalledTimes(1))
  const window = mock.windows[0]
  window.close()
  window.close()
  mock.events.get('second-instance')?.()
  mock.events.get('activate')?.()
  expect(startupSignal?.aborted).toBe(true)
  expect(mock.windows).toHaveLength(1)
  expect(mock.exited).not.toHaveBeenCalled()
  expect(window.isDestroyed()).toBe(false)
  launch.resolve({ alive: () => alive, supervisionLost: new AbortController().signal, stop })
  await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1))
  expect(mock.exited).not.toHaveBeenCalled()
  alive = false
  cleaning.resolve()
  await vi.waitFor(() => expect(mock.exited).toHaveBeenCalledTimes(1))
  expect(window.isDestroyed()).toBe(true)
  expect(mock.handlers.size).toBe(0)
  expect(mock.launch).toHaveBeenCalledTimes(1)
})

it('retains the tray and ownership after failed shutdown, and retries explicitly without rebooting', async () => {
  mock.preferences = { core, closeToTray: true }
  mock.state = stateWithBoundPort()
  mock.inspect.mockResolvedValue(core)
  let alive = true
  const stop = vi.fn(async () => { alive = false }).mockRejectedValueOnce(new Error(core.path))
  mock.launch.mockResolvedValue({ alive: () => alive, supervisionLost: new AbortController().signal, stop })
  const retry = deferred<{ response: number }>()
  mock.showMessageBox.mockReturnValueOnce(retry.promise)
  await import('../../../src/main/index.js')
  await ready()
  const running = await invoke(IPC_CHANNELS.getStandalone, {})
  expect(running).toMatchObject({ ok: true, value: { phase: 'running', ports: [21001] } })
  mock.windows[0].close()
  const [showItem, exitItem] = mock.menu.mock.calls[0][0] as Array<{ click(): void }>
  showItem.click()
  expect(mock.windows).toHaveLength(2)
  expect(await invoke(IPC_CHANNELS.getStandalone, {})).toEqual(running)
  expect(mock.launch).toHaveBeenCalledTimes(1)
  mock.windows[1].close()
  exitItem.click()
  await vi.waitFor(() => expect(mock.showMessageBox).toHaveBeenCalledTimes(1))
  expect(mock.showMessageBox).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', buttons: ['稍后重试', '重试退出'] }))
  expect(JSON.stringify(mock.showMessageBox.mock.calls[0])).not.toContain('mihomo.exe')
  expect(stop).toHaveBeenCalledTimes(1)
  expect(mock.exited).not.toHaveBeenCalled()
  expect(mock.trayDestroyed).not.toHaveBeenCalled()
  expect(alive).toBe(true)
  exitItem.click()
  mock.events.get('second-instance')?.()
  expect(mock.windows).toHaveLength(2)
  retry.resolve({ response: 1 })
  await vi.waitFor(() => expect(mock.exited).toHaveBeenCalledTimes(1))
  expect(mock.trayDestroyed).toHaveBeenCalledTimes(1)
  expect(stop).toHaveBeenCalledTimes(2)
  expect(alive).toBe(false)
  expect(mock.launch).toHaveBeenCalledTimes(1)
})

it('reports a failed tray and closes the app instead of leaving it invisible', async () => {
  mock.preferences = { core: null, closeToTray: true }
  mock.imageEmpty.mockReturnValue(true)
  await import('../../../src/main/index.js')
  await ready()
  expect(await invoke(IPC_CHANNELS.getStandalone, {})).toMatchObject({ ok: true, value: { issue: 'tray', closeToTray: false } })
  mock.windows[0].close()
  await vi.waitFor(() => expect(mock.exited).toHaveBeenCalledTimes(1))
  expect(mock.windows[0].webContents.destroyed).toBe(true)
  expect(mock.launch).not.toHaveBeenCalled()
})

it('does not initialize desktop services when the single instance lock is lost', async () => {
  mock.lock.mockReturnValue(false)
  await import('../../../src/main/index.js')
  expect(mock.quit).toHaveBeenCalledTimes(1)
  expect(mock.windows).toHaveLength(0)
  expect(mock.stores).not.toHaveBeenCalled()
  expect(mock.host).not.toHaveBeenCalled()
})

it('does not create desktop storage, IPC or a host for an explicit synthetic development renderer', async () => {
  const syntheticUrl = 'http://127.0.0.1:5173/?demo=1'
  mock.packaged = false
  vi.stubEnv('ELECTRON_RENDERER_URL', syntheticUrl)
  await import('../../../src/main/index.js')
  await vi.waitFor(() => expect(mock.loadUrl).toHaveBeenCalledWith(syntheticUrl))
  expect(mock.setApplicationMenu).toHaveBeenCalledExactlyOnceWith(null)
  expect(mock.setApplicationMenu).toHaveBeenCalledBefore(mock.windowIcon)
  expect(mock.stores).not.toHaveBeenCalled()
  expect(mock.handle).not.toHaveBeenCalled()
  expect(mock.host).not.toHaveBeenCalled()
  expect(mock.launch).not.toHaveBeenCalled()
})

const genericStartupError = '无法完成安全启动，应用将退出。'
const startupDiagnostic = 'C:\\synthetic\\private.bin https://example.invalid/synthetic-token'

async function expectStartupFailure(error: unknown, message: string) {
  mock.readState.mockRejectedValueOnce(error)
  await import('../../../src/main/index.js')
  await vi.waitFor(() => expect(mock.exited).toHaveBeenCalledTimes(1))
  expect(mock.stores).toHaveBeenCalledExactlyOnceWith(join(appPath, 'subscriptions-v2.bin'))
  for (const effect of [mock.saveState, mock.prefsRead, mock.loader, mock.host, mock.handle, mock.inspect, mock.launch, mock.trayIcon]) expect(effect).not.toHaveBeenCalled()
  expect(mock.windows).toHaveLength(0)
  expect(mock.showErrorBox).toHaveBeenCalledExactlyOnceWith('AliasMode Manager', message)
}

it.each([
  ['STORAGE_ENCRYPTION_UNAVAILABLE', '本机存储加密不可用；未修改本地数据。', '请确认当前 Windows 账户可使用系统加密后重试，或联系系统管理员。'],
  ['STORAGE_READ_FAILED', '无法读取本地数据；未覆盖原有文件。', '请检查当前 Windows 账户对订阅数据文件的读取权限，确认文件未被占用后重试。'],
  ['STORAGE_DECRYPT_FAILED', '无法解密本地数据；未覆盖原有文件。', '请保留原文件，勿删除；在原电脑使用原 Windows 账户重试，或在保留原文件的前提下从可用备份恢复。'],
  ['STORAGE_CORRUPT', '本地数据未通过校验；未覆盖原有文件。', '请保留原文件，勿删除；如需恢复，请使用可用的备份。'],
  ['STORAGE_WRITE_FAILED', '无法安全保存本地数据。', '请检查订阅数据目录的写入权限和可用空间后重试。'],
] as const)('shows fixed startup guidance for %s without disclosing diagnostics', async (code, summary, guidance) => {
  const { EncryptedStoreError } = await import('../../../src/main/storage/atomic-encrypted-store.js')
  const error = new EncryptedStoreError(code)
  Object.assign(error, { message: startupDiagnostic, stack: 'synthetic private trace' })
  await expectStartupFailure(error, `${summary}\n错误码：${code}\n${guidance}\n应用将退出。`)
})

it.each([
  ['an unknown error', new Error(startupDiagnostic)],
  ['a forged storage error', Object.assign(new Error(`STORAGE_DECRYPT_FAILED: ${startupDiagnostic}`), {
    name: 'EncryptedStoreError', code: 'STORAGE_DECRYPT_FAILED',
  })],
])('fails closed with the generic startup prompt for %s', async (_label, error) => {
  await expectStartupFailure(error, genericStartupError)
})

it('fails closed with the generic startup prompt for a code outside the storage whitelist', async () => {
  const { EncryptedStoreError } = await import('../../../src/main/storage/atomic-encrypted-store.js')
  const error = Object.assign(new EncryptedStoreError('STORAGE_DECRYPT_FAILED'), { code: 'STORAGE_FORGED' })
  await expectStartupFailure(error, genericStartupError)
})

it('keeps the generic prompt when mounting the renderer fails after initialization', async () => {
  const { EncryptedStoreError } = await import('../../../src/main/storage/atomic-encrypted-store.js')
  mock.state = seed()
  mock.loadFile.mockRejectedValueOnce(new EncryptedStoreError('STORAGE_DECRYPT_FAILED'))
  await import('../../../src/main/index.js')
  await vi.waitFor(() => expect(mock.exited).toHaveBeenCalledTimes(1))
  expect(mock.showErrorBox).toHaveBeenCalledExactlyOnceWith('AliasMode Manager', genericStartupError)
})

it('cancels the originating download across tray close and ignores it after restoring the window', async () => {
  mock.preferences = { core: null, closeToTray: true }
  const late = deferred<ApiResult<SubscriptionPayload>>()
  mock.loader.mockReturnValueOnce(late.promise)
  await import('../../../src/main/index.js')
  await ready()
  const importing = invoke(IPC_CHANNELS.saveSubscription, subscription)
  await vi.waitFor(() => expect(mock.loader).toHaveBeenCalledTimes(1))
  mock.windows[0].close()
  expect(mock.loader.mock.calls[0][1].aborted).toBe(true)
  expect(await importing).toMatchObject(cancelled)
  expect(mock.handlers.size).toBe(0)
  expect(mock.quit).not.toHaveBeenCalled()
  mock.events.get('second-instance')?.()
  expect(await invoke(IPC_CHANNELS.saveBinding, draft)).toMatchObject({ ok: true, value: { revision: 1 } })
  late.resolve({ ok: true, value: payload })
  expect(await invoke(IPC_CHANNELS.getState, {})).toMatchObject({ ok: true, value: { revision: 1, nodes: [], sources: [] } })
  expect(mock.saveState).toHaveBeenCalledTimes(1)
})

it('asks once per eligible node batch, shares one temporary port, and commits healthy peers only after release', async () => {
  mock.state = seed()
  mock.state.sources[0].url = nodeUrl
  const peer = { ...mock.state.sources[0], id: id(10), subscriptionName: '失败来源', url: 'https://example.org/synthetic-peer' }
  mock.state.sources.push(peer)
  mock.preferences = { core, closeToTray: false }
  mock.inspect.mockResolvedValue(core)
  const cleaned = deferred<void>()
  let alive = true
  const stop = vi.fn(async () => { await cleaned.promise; alive = false })
  mock.launch.mockResolvedValue({ alive: () => alive, supervisionLost: new AbortController().signal, stop })
  const good = deferred<ApiResult<SubscriptionPayload>>()
  const bad = deferred<ApiResult<SubscriptionPayload>>()
  const proxyError = safeError('SUBSCRIPTION_PROXY', 'subscription', '')
  mock.loader.mockImplementation(input => input === nodeUrl ? good.promise : bad.promise)
  await import('../../../src/main/index.js')
  await ready()
  const update = { expectedRevision: 1 }
  expect(await invoke(IPC_CHANNELS.setSubscriptionRoute, { expectedRevision: 0, route: nodeRoute })).toMatchObject({
    ok: true, value: { revision: 1, subscriptionRoute: nodeRoute },
  })
  expect(await invoke(IPC_CHANNELS.updateSubscriptions, { expectedRevision: 0 })).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } })
  expect(await invoke(IPC_CHANNELS.updateSubscriptions, { ...update, id: id(99) })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
  expect(await invoke(IPC_CHANNELS.saveSubscription, { ...subscription, ...update })).toMatchObject({ ok: false, error: { code: 'SUBSCRIPTION_URL' } })
  expect(mock.showMessageBox).not.toHaveBeenCalled()
  expect(mock.launch).not.toHaveBeenCalled()
  expect(mock.loader).not.toHaveBeenCalled()

  expect(await invoke(IPC_CHANNELS.updateSubscriptions, update)).toMatchObject(cancelled)
  expect(mock.showMessageBox).toHaveBeenCalledExactlyOnceWith(mock.windows[0], expect.objectContaining({
    buttons: ['取消', '使用节点拉取'], defaultId: 0, cancelId: 0, signal: expect.any(AbortSignal),
  }))
  const detail = mock.showMessageBox.mock.calls[0][1].detail as string
  expect(detail).toContain('临时独立内核')
  for (const secret of [core.path, core.sha256, nodeUrl, peer.url]) expect(detail).not.toContain(secret)
  expect(mock.launch).not.toHaveBeenCalled()
  expect(mock.loader).not.toHaveBeenCalled()

  mock.showMessageBox.mockResolvedValueOnce({ response: 1 })
  const refreshing = invoke(IPC_CHANNELS.updateSubscriptions, update)
  try {
    await vi.waitFor(() => expect(mock.loader).toHaveBeenCalledTimes(2))
    expect(mock.showMessageBox).toHaveBeenCalledTimes(2)
    expect(mock.launch).toHaveBeenCalledTimes(1)
    const { ports } = mock.launch.mock.calls[0][1] as { ports: number[] }
    expect(ports).toHaveLength(1)
    const active = mock.loader.mock.calls[0][1]
    expect(active.aborted).toBe(false)
    expect(mock.loader.mock.calls).toEqual([nodeUrl, peer.url].map(input => [input, active, { protocol: 'http', port: ports[0] }]))
    good.resolve({ ok: true, value: payload })
    bad.resolve({ ok: false, error: proxyError })
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1))
    expect(mock.saveState).toHaveBeenCalledTimes(1) // Only the route write.
    expect(await invoke(IPC_CHANNELS.getState, {})).toMatchObject({ ok: true, value: { revision: 1 } })
    expect(await invoke(IPC_CHANNELS.setSubscriptionRoute, { ...update, route: { mode: 'direct' } })).toMatchObject({ ok: false, error: { code: 'BUSY' } })
  } finally {
    good.resolve({ ok: true, value: payload })
    bad.resolve({ ok: false, error: proxyError })
    cleaned.resolve()
  }
  expect(await refreshing).toMatchObject({ ok: true, value: {
    state: { revision: 2, subscriptionRoute: nodeRoute, sources: [{ id: id(1) }, { id: peer.id, lastReadAt: peer.lastReadAt }] },
    results: [{ id: id(1), ok: true, error: null }, { id: peer.id, ok: false, error: proxyError }],
  } })
  expect(mock.saveState).toHaveBeenCalledTimes(2)
  expect(mock.probe).not.toHaveBeenCalled()
})

const newSubscriptionUrl = 'https://example.org/synthetic-new-subscription'
const newSubscriptionName = '合成新来源'

it.each([
  { action: 'adds a subscription', channel: IPC_CHANNELS.saveSubscription,
    request: { subscriptionName: newSubscriptionName, url: newSubscriptionUrl }, downloadUrl: newSubscriptionUrl, isAdd: true },
  { action: 'replaces a subscription URL', channel: IPC_CHANNELS.saveSubscription,
    request: { id: id(1), url: newSubscriptionUrl }, downloadUrl: newSubscriptionUrl, isAdd: false },
  { action: 'updates one subscription', channel: IPC_CHANNELS.updateSubscriptions,
    request: { id: id(1) }, downloadUrl: nodeUrl, isAdd: false },
])('$action through an unbound node and saves only after temporary release', async ({ channel, request, downloadUrl, isAdd }) => {
  const initial = seed()
  initial.subscriptionRoute = nodeRoute
  const original = initial.sources[0]
  original.url = nodeUrl
  const peer = { ...original, id: id(10), subscriptionName: '无需更新的来源', url: 'https://example.net/synthetic-peer' }
  initial.sources.push(peer)
  // Distinguish the selected unbound node from the other eligible nodes in the host plan.
  const selectedUpstreamPort = 18083
  initial.nodes.find(node => node.id === nodeRoute.nodeId)!.rawMapping.port = selectedUpstreamPort
  mock.state = initial
  mock.preferences = { core, closeToTray: false }
  const approval = deferred<{ response: number }>()
  const downloaded = deferred<ApiResult<SubscriptionPayload>>()
  const cleanup = deferred<void>()
  const freshName = '本次拉取的节点'
  const loaded: ApiResult<SubscriptionPayload> = { ok: true, value: { proxies: [{ ...payload.proxies[0], name: freshName }], groups: [] } }
  let alive = true
  const stop = vi.fn(async () => { await cleanup.promise; alive = false })
  mock.showMessageBox.mockReturnValueOnce(approval.promise)
  mock.inspect.mockResolvedValue(core)
  mock.launch.mockResolvedValue({ alive: () => alive, supervisionLost: new AbortController().signal, stop })
  mock.loader.mockReturnValueOnce(downloaded.promise)
  await import('../../../src/main/index.js')
  await ready()

  const saving = invoke(channel, { expectedRevision: 0, ...request })
  try {
    await vi.waitFor(() => expect(mock.showMessageBox).toHaveBeenCalledExactlyOnceWith(mock.windows[0], expect.objectContaining({
      defaultId: 0, cancelId: 0, signal: expect.any(AbortSignal),
    })))
    expect(mock.launch).not.toHaveBeenCalled()
    expect(mock.loader).not.toHaveBeenCalled()
    approval.resolve({ response: 1 })
    await vi.waitFor(() => expect(mock.loader).toHaveBeenCalledTimes(1))
    expect(mock.launch).toHaveBeenCalledTimes(1)
    const { config, ports } = mock.launch.mock.calls[0][1] as { config: string; ports: number[] }
    expect(ports).toHaveLength(1)
    const [port] = ports
    expect(JSON.parse(config)).toMatchObject({
      listeners: [{ type: 'mixed', listen: '127.0.0.1', port }], proxies: [{ port: selectedUpstreamPort }],
    })
    expect(mock.loader).toHaveBeenCalledExactlyOnceWith(downloadUrl, expect.any(AbortSignal), { protocol: 'http', port })
    downloaded.resolve(loaded)
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1))
    expect(alive).toBe(true)
    expect(mock.saveState).not.toHaveBeenCalled()
    expect(await invoke(IPC_CHANNELS.getState, {})).toMatchObject({ ok: true, value: { revision: 0, subscriptionRoute: nodeRoute, portBindings: [] } })
  } finally {
    approval.resolve({ response: 0 })
    downloaded.resolve(loaded)
    cleanup.resolve()
  }

  const committed = { revision: 1, subscriptionRoute: nodeRoute, portBindings: [] }
  expect(await saving).toMatchObject({ ok: true, value: channel === IPC_CHANNELS.updateSubscriptions
    ? { state: committed, results: [{ id: id(1), ok: true, error: null }] }
    : committed })
  expect(alive).toBe(false)
  for (const effect of [mock.showMessageBox, mock.launch, mock.loader, stop, mock.saveState]) expect(effect).toHaveBeenCalledTimes(1)
  expect(mock.probe).not.toHaveBeenCalled()
  const saved = mock.state!
  expect(saved.sources).toHaveLength(isAdd ? 3 : 2)
  expect(saved.sources[1]).toEqual(peer)
  if (isAdd) expect(saved.sources[0]).toEqual(original)
  const changed = isAdd ? saved.sources.find(source => source.subscriptionName === newSubscriptionName) : saved.sources[0]
  expect(changed).toMatchObject({ url: downloadUrl })
  expect(saved.nodes.filter(node => node.sourceId === changed?.id)).toMatchObject([{ name: freshName }])
})

it('does not let a late node download approval cross a tray-close and renderer restore', async () => {
  mock.state = seed()
  mock.state.sources[0].url = nodeUrl
  mock.state.subscriptionRoute = nodeRoute
  mock.preferences = { core, closeToTray: true }
  const approval = deferred<{ response: number }>()
  mock.showMessageBox.mockReturnValueOnce(approval.promise)
  await import('../../../src/main/index.js')
  await ready()
  const first = mock.windows[0]
  const updating = invoke(IPC_CHANNELS.updateSubscriptions, { expectedRevision: 0, id: id(1) })
  await vi.waitFor(() => expect(mock.showMessageBox).toHaveBeenCalledTimes(1))
  expect(mock.showMessageBox.mock.calls[0][0]).toBe(first)
  first.close()
  expect((mock.showMessageBox.mock.calls[0][1] as { signal: AbortSignal }).signal.aborted).toBe(true)
  mock.events.get('activate')?.()
  expect(await updating).toMatchObject(cancelled)
  approval.resolve({ response: 1 })
  expect(await invoke(IPC_CHANNELS.getState, {})).toMatchObject({ ok: true, value: { revision: 0, subscriptionRoute: nodeRoute } })
  for (const effect of [mock.launch, mock.loader, mock.saveState, mock.quit]) expect(effect).not.toHaveBeenCalled()
})

it('reports temporary supervision loss through the assembled IPC without committing, leaving ordinary ports active', async () => {
  mock.state = stateWithBoundPort()
  mock.state.sources[0].url = nodeUrl
  mock.state.subscriptionRoute = nodeRoute
  mock.preferences = { core, closeToTray: false }
  mock.inspect.mockResolvedValue(core)
  mock.showMessageBox.mockResolvedValueOnce({ response: 1 })
  const normalStop = vi.fn()
  const lost = new AbortController()
  let alive = true
  const stop = vi.fn(async () => { alive = false })
  mock.launch.mockResolvedValueOnce({ alive: () => true, supervisionLost: new AbortController().signal, stop: normalStop })
    .mockResolvedValueOnce({ alive: () => alive, supervisionLost: lost.signal, stop })
  const late = deferred<ApiResult<SubscriptionPayload>>()
  mock.loader.mockReturnValueOnce(late.promise)
  await import('../../../src/main/index.js')
  await ready()
  const updating = invoke(IPC_CHANNELS.updateSubscriptions, { expectedRevision: 0, id: id(1) })
  try {
    await vi.waitFor(() => expect(mock.loader).toHaveBeenCalledTimes(1))
    lost.abort(new Error('synthetic supervision diagnostic'))
    expect(mock.loader.mock.calls[0][1].aborted).toBe(true)
    const failed = await updating
    expect(failed).toMatchObject({ ok: false, error: { code: 'SUBSCRIPTION_NODE' } })
    expect(JSON.stringify(failed)).not.toContain('synthetic supervision diagnostic')
  } finally { late.resolve({ ok: true, value: payload }) }
  expect(stop).toHaveBeenCalledTimes(1)
  expect(normalStop).not.toHaveBeenCalled()
  expect(mock.loader).toHaveBeenCalledTimes(1)
  expect(mock.saveState).not.toHaveBeenCalled()
  expect(await invoke(IPC_CHANNELS.getStandalone, {})).toMatchObject({ ok: true, value: { phase: 'running', ports: [21001] } })
})

it('measures a single node directly through trusted desktop IPC without a native dialog', async () => {
  mock.preferences = { core, closeToTray: false }
  mock.state = seed()
  let alive = true
  const stop = vi.fn(async () => { alive = false })
  mock.launch.mockResolvedValueOnce({ alive: () => alive, supervisionLost: new AbortController().signal, stop })
  mock.probe.mockResolvedValueOnce({ status: 'ok', delayMs: 31, totalMs: 53 })
  await import('../../../src/main/index.js')
  await ready()
  const handler = mock.handlers.get(IPC_CHANNELS.pingNodes)!
  const { sender, senderFrame } = eventFor(mock.windows[0])
  const rejected = { ok: false, error: { code: 'INVALID_REQUEST' } }
  expect(await handler({ sender, senderFrame: { url: senderFrame.url } }, ping)).toMatchObject(rejected)
  expect(await handler({ sender: { mainFrame: senderFrame }, senderFrame }, ping)).toMatchObject(rejected)
  senderFrame.url += '#untrusted'
  expect(await handler({ sender, senderFrame }, ping)).toMatchObject(rejected)
  senderFrame.url = pathToFileURL(rendererPath).href
  expect(await invoke(IPC_CHANNELS.pingNodes, { ...ping, port: 21001 })).toMatchObject(rejected)
  expect(mock.launch).not.toHaveBeenCalled()
  expect(mock.probe).not.toHaveBeenCalled()

  expect(await invoke(IPC_CHANNELS.pingNodes, ping)).toEqual({ ok: true, value: { results: [
    { nodeId: id(2), status: 'ok', delayMs: 31, totalMs: 53 },
  ] } })
  expect(mock.showMessageBox).not.toHaveBeenCalled()
  expect(mock.showOpenDialog).not.toHaveBeenCalled()
  expect(mock.launch).toHaveBeenCalledExactlyOnceWith(core, expect.objectContaining({ ports: [expect.any(Number)] }), expect.any(AbortSignal))
  expect(mock.probe).toHaveBeenCalledExactlyOnceWith(
    mock.launch.mock.calls[0][1].ports[0], expect.any(AbortSignal),
    {
      authority: 'www.gstatic.com:443', host: 'www.gstatic.com', hostname: 'www.gstatic.com',
      servername: 'www.gstatic.com', pathname: '/generate_204', preset: true,
    },
  )
  expect(stop).toHaveBeenCalledTimes(1)
  expect(alive).toBe(false)
  expect(mock.saveState).not.toHaveBeenCalled()
})

it('forwards the fast node over desktop IPC before the slow sibling or final promise has completed', async () => {
  mock.preferences = { core, closeToTray: false }
  mock.state = seed()
  const slow = deferred<ProbeReply>()
  let alive = true
  const stop = vi.fn(async () => { alive = false })
  mock.launch.mockResolvedValueOnce({ alive: () => alive, supervisionLost: new AbortController().signal, stop })
  mock.probe.mockReturnValueOnce(slow.promise).mockResolvedValueOnce({ status: 'timeout', delayMs: null })
  await import('../../../src/main/index.js')
  await ready()
  const requestId = id(9)
  const send = mock.windows[0].webContents.mainFrame.send
  const settled = vi.fn()
  const pending = invoke(PING_NODES_PROGRESS_IPC.invoke, { requestId, request: { ...ping, nodeIds: [id(2), id(3)] } })
    .then(reply => { settled(); return reply })
  const fast = { nodeId: id(3), status: 'timeout', delayMs: null }
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith(PING_NODES_PROGRESS_IPC.result, { requestId, result: fast }))
    expect(settled).not.toHaveBeenCalled()
    expect(stop).not.toHaveBeenCalled()
    expect(await invoke(IPC_CHANNELS.pingNodes, ping)).toMatchObject({ ok: false, error: { code: 'BUSY' } })
  } finally { slow.resolve({ status: 'ok', delayMs: 34, totalMs: 57 }) }
  const slowRow = { nodeId: id(2), status: 'ok', delayMs: 34, totalMs: 57 }
  expect(await pending).toEqual({ ok: true, value: { results: [slowRow, fast] } })
  expect(send.mock.calls).toEqual([
    [PING_NODES_PROGRESS_IPC.result, { requestId, result: fast }],
    [PING_NODES_PROGRESS_IPC.result, { requestId, result: slowRow }],
  ])
  expect(stop).toHaveBeenCalledOnce()
})

it('cancels an in-flight Ping on tray close and never returns its late result to the reopened renderer', async () => {
  mock.preferences = { core, closeToTray: true }
  mock.state = seed()
  const late = deferred<ProbeReply>()
  const cleanup = deferred<void>()
  let alive = true
  const stop = vi.fn(async () => { await cleanup.promise; alive = false })
  mock.launch.mockResolvedValueOnce({ alive: () => alive, supervisionLost: new AbortController().signal, stop })
  mock.probe.mockReturnValueOnce(late.promise)
  await import('../../../src/main/index.js')
  await ready()
  const initial = mock.windows[0]
  const settled = vi.fn()
  const measuring = invoke(PING_NODES_PROGRESS_IPC.invoke, { requestId: id(8), request: ping }).then(reply => { settled(); return reply })
  try {
    await vi.waitFor(() => expect(mock.probe).toHaveBeenCalledTimes(1))
    const signal: AbortSignal = mock.probe.mock.calls[0][1]
    initial.close()
    expect(initial.isDestroyed()).toBe(true)
    expect(signal.aborted).toBe(true)
    expect(mock.handlers.size).toBe(0)
    mock.events.get('activate')?.()
    expect(mock.windows).toHaveLength(2)
    expect(await invoke(IPC_CHANNELS.pingNodes, ping, initial)).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(1))
    expect(settled).not.toHaveBeenCalled()
    expect(await invoke(IPC_CHANNELS.pingNodes, ping)).toMatchObject({ ok: false, error: { code: 'BUSY' } })
    cleanup.resolve(undefined)
    expect(await measuring).toMatchObject(cancelled)
    expect(alive).toBe(false)

    let reopenedAlive = true
    const reopenedStop = vi.fn(async () => { reopenedAlive = false })
    mock.launch.mockResolvedValueOnce({ alive: () => reopenedAlive, supervisionLost: new AbortController().signal, stop: reopenedStop })
    mock.probe.mockResolvedValueOnce({ status: 'ok', delayMs: 42, totalMs: 65 })
    const reopenedId = id(9)
    const reopened = invoke(PING_NODES_PROGRESS_IPC.invoke, { requestId: reopenedId, request: ping })
    late.resolve({ status: 'ok', delayMs: 399, totalMs: 421 })
    const result = { nodeId: id(2), status: 'ok', delayMs: 42, totalMs: 65 }
    expect(await reopened).toEqual({ ok: true, value: { results: [result] } })
    expect(initial.webContents.mainFrame.send).not.toHaveBeenCalled()
    expect(mock.windows[1].webContents.mainFrame.send).toHaveBeenCalledExactlyOnceWith(PING_NODES_PROGRESS_IPC.result, { requestId: reopenedId, result })
    expect(reopenedStop).toHaveBeenCalledTimes(1)
    expect(settled).toHaveBeenCalledTimes(1)
  } finally { cleanup.resolve(undefined); late.resolve({ status: 'ok', delayMs: 399, totalMs: 421 }) }
  expect(mock.showMessageBox).not.toHaveBeenCalled()
  expect(mock.saveState).not.toHaveBeenCalled()
  expect(mock.quit).not.toHaveBeenCalled()
})
