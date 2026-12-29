import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ZodType } from 'zod'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { safeError, SafeErrorSchema, type ErrorCode } from '../../../src/shared/contracts.js'
import { IPC_CHANNELS, type ManagerMethod } from '../../../src/shared/ipc-channels.js'
import { AppStateSchema } from '../../../src/shared/state.js'
import type { AsyncCryptoProvider, EncryptedFilePort } from '../../../src/main/storage/atomic-encrypted-store.js'
import type { StandalonePreferences } from '../../../src/main/standalone/preferences.js'
import type { OwnedCore, PingHost } from '../../../src/main/standalone/windows.js'
import type { probeProxyDelay } from '../../../src/main/standalone/ping-probe.js'
import { deferred, id, seed } from './fixture.js'

type SyntheticWindow = { webContents: { mainFrame: { url: string } }; close(): void; isDestroyed(): boolean }
type SyntheticTray = { isDestroyed(): boolean; emit(event: string): boolean }
type AppEvent = (event?: { preventDefault(): void }) => void
type Invoke = (event: { sender: unknown; senderFrame: unknown }, request: unknown) => Promise<unknown>

const host = vi.hoisted(() => ({
  windows: [] as SyntheticWindow[], trays: [] as SyntheticTray[],
  appEvents: new Map<string, AppEvent>(), handlers: new Map<string, Invoke>(),
  files: new Map<string, Uint8Array>(), read: vi.fn<EncryptedFilePort['read']>(), write: vi.fn<EncryptedFilePort['writeAtomic']>(),
  readImage: vi.fn<(path: string) => { isEmpty(): boolean }>(() => ({ isEmpty: () => false })),
  exited: vi.fn(), startupError: vi.fn(),
  dialog: vi.fn<(window: SyntheticWindow, options: { signal: AbortSignal }) => Promise<{ response: number }>>(),
  inspect: vi.fn<PingHost['inspect']>(), launch: vi.fn<PingHost['launch']>(),
  check: vi.fn<NonNullable<PingHost['checkPingConfig']>>(), probe: vi.fn<typeof probeProxyDelay>(),
  download: vi.fn(),
}))

const appPath = resolve('fixtures', 'synthetic-tray-ping')
const resourcesPath = join(appPath, 'resources')
const icoPath = join(resourcesPath, 'icon.ico')
const pngPath = join(resourcesPath, 'tray.png')
const originalResourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
const rendererUrl = pathToFileURL(join(appPath, 'out', 'renderer', 'index.html')).href
const preferencesFile = 'standalone-v1.bin'
const catalogFile = 'subscriptions-v2.bin'
const core = { path: 'C:\\synthetic\\mihomo.exe', sha256: 'a'.repeat(64) }
const normalPort = 21001
const ping = { expectedRevision: 0, nodeIds: [id(3), id(2)] }
const diagnostic = 'synthetic host diagnostic'

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  return {
    app: {
      isPackaged: true,
      requestSingleInstanceLock: () => true,
      whenReady: async () => undefined,
      getAppPath: () => appPath,
      getPath: () => appPath,
      on: (name: string, fn: AppEvent) => host.appEvents.set(name, fn),
      quit: () => {
        const preventDefault = vi.fn()
        host.appEvents.get('before-quit')?.({ preventDefault })
        if (!preventDefault.mock.calls.length) host.exited()
      },
    },
    BrowserWindow: class extends EventEmitter {
      webContents = Object.assign(new EventEmitter(), { mainFrame: { url: rendererUrl }, setWindowOpenHandler() {} })
      private destroyed = false
      constructor() { super(); host.windows.push(this) }
      isDestroyed() { return this.destroyed }
      isMinimized() { return false }
      show() { /* synthetic */ }
      focus() { /* synthetic */ }
      async loadFile() { this.emit('ready-to-show') }
      close() { this.emit('close', { preventDefault() {} }) }
      destroy() {
        this.destroyed = true
        this.emit('closed')
        if (host.windows.every(window => window.isDestroyed())) host.appEvents.get('window-all-closed')?.()
      }
    },
    Tray: class extends EventEmitter {
      private destroyed = false
      constructor(image: { isEmpty(): boolean }) {
        super()
        if (image.isEmpty()) throw new Error('Synthetic tray requires a nonempty image')
        host.trays.push(this)
      }
      setToolTip() { /* synthetic */ }
      setContextMenu() { /* synthetic */ }
      isDestroyed() { return this.destroyed }
      destroy() { this.destroyed = true }
    },
    nativeImage: { createFromPath: host.readImage },
    Menu: { buildFromTemplate: (menu: unknown) => menu, setApplicationMenu: vi.fn() },
    dialog: { showMessageBox: host.dialog, showErrorBox: host.startupError },
    ipcMain: {
      handle(channel: string, handler: Invoke) {
        if (host.handlers.has(channel)) throw new Error('Duplicate synthetic handler')
        host.handlers.set(channel, handler)
      },
      removeHandler: (channel: string) => host.handlers.delete(channel),
    },
    // Identity encoding is a test double for the OS service, not encryption.
    safeStorage: {
      isAsyncEncryptionAvailable: async () => true,
      encryptStringAsync: async (value: string) => Buffer.from(value),
      decryptStringAsync: async (value: Buffer) => ({ result: value.toString(), shouldReEncrypt: false }),
    },
  }
})

vi.mock('../../../src/main/storage/atomic-encrypted-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/storage/atomic-encrypted-store.js')>()
  return {
    ...actual,
    AtomicEncryptedStore: class<T> extends actual.AtomicEncryptedStore<T> {
      constructor(path: string, schema: ZodType<T>, crypto: AsyncCryptoProvider) {
        super(path, schema, crypto, { read: host.read, writeAtomic: host.write })
      }
    },
  }
})
vi.mock('../../../src/main/standalone/windows.js', () => ({
  createWindowsHost: (): PingHost => ({ inspect: host.inspect, launch: host.launch, checkPingConfig: host.check }),
}))
vi.mock('../../../src/main/standalone/ping-probe.js', () => ({ probeProxyDelay: host.probe }))
vi.mock('../../../src/main/subscriptions/import.js', () => ({ loadSubscription: host.download }))

function invoke(method: ManagerMethod, request: unknown = {}, window = host.windows.at(-1)!) {
  const handler = host.handlers.get(IPC_CHANNELS[method])
  if (!handler || !window) throw new Error('Synthetic window or IPC handler missing')
  return handler({ sender: window.webContents, senderFrame: window.webContents.mainFrame }, request)
}

const setTray = (enabled: boolean) => invoke('manageStandalone', { action: 'setTray', enabled })
const getStatus = () => invoke('getStandalone')
const assertPingError = (reply: unknown, code: ErrorCode) => {
  expect(reply).toEqual({ ok: false, error: safeError(code, 'ping', '', true) })
}

function seedPreferences(value: StandalonePreferences) {
  host.files.set(preferencesFile, Buffer.from(JSON.stringify(value)))
}

function expectSavedPreferences(value: StandalonePreferences) {
  const saved = host.files.get(preferencesFile)
  expect(saved && JSON.parse(Buffer.from(saved).toString())).toEqual(value)
}

function owned() {
  const supervision = new AbortController()
  let alive = true
  const exit = () => { alive = false; supervision.abort() }
  return { supervision, exit, alive: () => alive, supervisionLost: supervision.signal, stop: vi.fn(async () => exit()) } satisfies OwnedCore & {
    supervision: AbortController; exit(): void
  }
}

function seedBoundPort() {
  const state = seed()
  state.portBindings = [{ id: id(9), nodeId: id(4), port: normalPort, label: 'Synthetic binding' }]
  host.files.set(catalogFile, Buffer.from(JSON.stringify(state)))
}

async function boot() {
  await import('../../../src/main/index.js')
  await vi.waitFor(async () => {
    expect(host.handlers.has(IPC_CHANNELS.getStandalone)).toBe(true)
    expect(await getStatus()).toMatchObject({ ok: true })
  })
}

beforeEach(() => {
  vi.resetModules()
  vi.resetAllMocks()
  host.windows.length = 0
  host.trays.length = 0
  host.appEvents.clear()
  host.handlers.clear()
  host.files.clear()
  host.files.set(catalogFile, Buffer.from(JSON.stringify(seed())))
  host.read.mockImplementation(async path => {
    const bytes = host.files.get(basename(path))
    if (!bytes) throw Object.assign(new Error('Synthetic file absent'), { code: 'ENOENT' })
    return bytes
  })
  host.write.mockImplementation(async (path, bytes) => {
    const name = basename(path)
    if (name !== preferencesFile && name !== catalogFile) throw new Error('Unexpected synthetic file write')
    host.files.set(name, Uint8Array.from(bytes))
  })
  host.inspect.mockResolvedValue(core)
  host.launch.mockRejectedValue(new Error(diagnostic))
  host.check.mockResolvedValue('valid')
  host.probe.mockRejectedValue(new Error(diagnostic))
  Object.defineProperty(process, 'resourcesPath', { configurable: true, value: resourcesPath })
})

afterEach(() => {
  vi.restoreAllMocks()
  if (originalResourcesPath) Object.defineProperty(process, 'resourcesPath', originalResourcesPath)
  else Reflect.deleteProperty(process, 'resourcesPath')
})

it.each([
  ['read', 'STORAGE_READ_FAILED', '无法读取本地数据；未覆盖原有文件。'],
  ['decrypt', 'STORAGE_DECRYPT_FAILED', '无法解密本地数据；未覆盖原有文件。'],
] as const)('classifies a %s failure at the encrypted store without changing the file', async (step, code, safeMessage) => {
  const { AtomicEncryptedStore } = await import('../../../src/main/storage/atomic-encrypted-store.js')
  const path = join(appPath, catalogFile)
  host.files.set(catalogFile, Buffer.from('synthetic ciphertext'))
  if (step === 'read') host.read.mockRejectedValueOnce(Object.assign(new Error(`ENOENT ${diagnostic}`), { code: 'EACCES' }))
  const encryptStringAsync = vi.fn<AsyncCryptoProvider['encryptStringAsync']>()
  const decryptStringAsync = vi.fn<AsyncCryptoProvider['decryptStringAsync']>()
    .mockRejectedValue(Object.assign(new Error(diagnostic), { code: 'ENOENT' }))
  const store = new AtomicEncryptedStore(path, AppStateSchema, {
    isAsyncEncryptionAvailable: async () => true, encryptStringAsync, decryptStringAsync,
  })

  await expect(store.load()).rejects.toMatchObject({ name: 'EncryptedStoreError', code, message: code })
  expect(host.read).toHaveBeenCalledExactlyOnceWith(path)
  expect(decryptStringAsync).toHaveBeenCalledTimes(step === 'read' ? 0 : 1)
  expect(encryptStringAsync).not.toHaveBeenCalled()
  expect(host.write).not.toHaveBeenCalled()
  expect(host.files.get(catalogFile)).toEqual(Buffer.from('synthetic ciphertext'))
  expect(SafeErrorSchema.safeParse({ code, stage: 'storage', retryable: false, safeMessage }).success).toBe(true)
})

it.each(['unconfigured', 'running', 'launch refused'] as const)('persists, restores and disables the working tray without restarting the core (%s)', async (mode) => {
  const selected = mode === 'unconfigured' ? null : core
  const normal = owned()
  seedPreferences({ core: selected, closeToTray: false })
  if (selected) seedBoundPort()
  if (mode === 'running') host.launch.mockResolvedValueOnce(normal)
  await boot()
  const phase = mode === 'launch refused' ? 'error' : mode
  expect(await getStatus()).toMatchObject({ ok: true, value: { configured: !!selected, phase, closeToTray: false } })
  expect(await setTray(true)).toMatchObject({ ok: true, value: { phase, closeToTray: true } })
  expect(host.readImage).toHaveBeenCalledExactlyOnceWith(icoPath)
  expectSavedPreferences({ core: selected, closeToTray: true })
  expect(await getStatus()).toMatchObject({ ok: true, value: { phase, closeToTray: true } })

  const first = host.windows[0]
  first.close()
  expect(first.isDestroyed()).toBe(true)
  expect(host.handlers.size).toBe(0)
  expect(host.exited).not.toHaveBeenCalled()
  expect(host.trays[0].isDestroyed()).toBe(false)
  expect(host.trays[0].emit('click')).toBe(true)
  expect(host.windows).toHaveLength(2)
  expect(await getStatus()).toMatchObject({ ok: true, value: { phase, closeToTray: true } })
  expect(await setTray(false)).toMatchObject({ ok: true, value: { phase, closeToTray: false } })
  expectSavedPreferences({ core: selected, closeToTray: false })
  expect(host.trays[0].isDestroyed()).toBe(true)
  expect(host.write.mock.calls.map(([file]) => basename(file))).toEqual([preferencesFile, preferencesFile])
  expect(host.launch).toHaveBeenCalledTimes(selected ? 1 : 0)
  expect(host.inspect).toHaveBeenCalledTimes(selected ? 1 : 0)
  expect(normal.stop).not.toHaveBeenCalled()
})

it.each(['empty', 'throws'] as const)('persists a usable PNG tray when the packaged ICO cannot be used (%s)', async (mode) => {
  seedPreferences({ core: null, closeToTray: false })
  host.readImage.mockImplementation(path => {
    if (path === icoPath && mode === 'throws') throw new Error(diagnostic)
    return { isEmpty: () => path !== pngPath }
  })
  await boot()
  expect(await setTray(true)).toMatchObject({ ok: true, value: { closeToTray: true, issue: null } })
  expect(host.readImage.mock.calls).toEqual([[icoPath], [pngPath]])
  expectSavedPreferences({ core: null, closeToTray: true })
  const first = host.windows[0]
  first.close()
  expect(first.isDestroyed()).toBe(true)
  expect(host.trays[0].emit('click')).toBe(true)
  expect(host.windows).toHaveLength(2)
  expect(await getStatus()).toMatchObject({ ok: true, value: { closeToTray: true } })
  expect(host.trays).toHaveLength(1)
  expect(host.exited).not.toHaveBeenCalled()
  expect(host.write.mock.calls.map(([file]) => basename(file))).toEqual([preferencesFile])
  expect(host.launch).not.toHaveBeenCalled()
})

it('rejects empty ICO and PNG without leaving the app unreachable or preventing quit', async () => {
  seedPreferences({ core: null, closeToTray: false })
  host.readImage.mockReturnValue({ isEmpty: () => true })
  await boot()
  expect(await setTray(true)).toMatchObject({ ok: true, value: { closeToTray: false, issue: 'tray' } })
  expectSavedPreferences({ core: null, closeToTray: false })
  expect(host.trays).toHaveLength(0)
  expect(host.write).not.toHaveBeenCalled()
  const window = host.windows[0]
  expect(window.isDestroyed()).toBe(false)
  window.close()
  await vi.waitFor(() => expect(host.exited).toHaveBeenCalledTimes(1))
  expect(window.isDestroyed()).toBe(true)
  expect(host.handlers.size).toBe(0)
  expect(host.readImage.mock.calls).toEqual([[icoPath], [pngPath]])
})

it.each(['tray', 'storage'] as const)('distinguishes %s refusal from a prior launch failure and stays reachable', async (cause) => {
  seedPreferences({ core, closeToTray: false })
  seedBoundPort()
  await boot()
  expect(await getStatus()).toMatchObject({ ok: true, value: { issue: 'launchFailed' } })
  if (cause === 'tray') host.readImage.mockReturnValue({ isEmpty: () => true })
  else host.write.mockRejectedValueOnce(new Error(diagnostic))

  expect(await setTray(true)).toMatchObject({ ok: true, value: { closeToTray: false, issue: cause } })
  expectSavedPreferences({ core, closeToTray: false })
  expect(host.windows[0].isDestroyed()).toBe(false)
  expect(host.trays.map(tray => tray.isDestroyed())).toEqual(cause === 'tray' ? [] : [true])
  expect(host.write).toHaveBeenCalledTimes(cause === 'tray' ? 0 : 1)
  // The read still describes the unrelated, ongoing core failure, not the last command.
  expect(await getStatus()).toMatchObject({ ok: true, value: { closeToTray: false, issue: 'launchFailed' } })
  if (cause === 'tray') host.readImage.mockReturnValue({ isEmpty: () => false })
  expect(await setTray(true)).toMatchObject({ ok: true, value: { closeToTray: true } })
  expectSavedPreferences({ core, closeToTray: true })
  expect(host.launch).toHaveBeenCalledTimes(1)
})

it('restores the persisted native tray on a failed disable, without an engine or business data write', async () => {
  seedPreferences({ core: null, closeToTray: true })
  await boot()
  expect(await getStatus()).toMatchObject({ ok: true, value: { closeToTray: true } })
  host.write.mockRejectedValueOnce(new Error(diagnostic))
  expect(await setTray(false)).toMatchObject({ ok: true, value: { closeToTray: true, issue: 'storage' } })
  expectSavedPreferences({ core: null, closeToTray: true })
  expect(host.trays.map(tray => tray.isDestroyed())).toEqual([true, false])
  host.windows[0].close()
  expect(host.trays[1].emit('click')).toBe(true)
  expect(host.windows).toHaveLength(2)
  expect(host.exited).not.toHaveBeenCalled()
  expect(await getStatus()).toMatchObject({ ok: true, value: { closeToTray: true } })
  expect(host.write.mock.calls.map(([file]) => basename(file))).toEqual([preferencesFile])
  expect(host.launch).not.toHaveBeenCalled()
})

it.each(['tray', 'storage'] as const)('returns the %s action refusal even while ordinary core supervision is lost', async (cause) => {
  seedPreferences({ core, closeToTray: false })
  seedBoundPort()
  const normal = owned()
  host.launch.mockResolvedValueOnce(normal)
  await boot()
  expect(await getStatus()).toMatchObject({ ok: true, value: { phase: 'running', ports: [normalPort] } })
  normal.supervision.abort(new Error(diagnostic))
  const lost = { ok: true, value: { phase: 'error', issue: 'stopFailed', ports: [], closeToTray: false } }
  expect(await getStatus()).toMatchObject(lost)
  assertPingError(await invoke('pingNodes', ping), 'PING_FAILED')
  expect(host.dialog).not.toHaveBeenCalled()

  if (cause === 'tray') host.readImage.mockReturnValue({ isEmpty: () => true })
  else host.write.mockRejectedValueOnce(new Error(diagnostic))
  const response = await setTray(true)
  expectSavedPreferences({ core, closeToTray: false })
  expect(host.trays.map(tray => tray.isDestroyed())).toEqual(cause === 'tray' ? [] : [true])
  expect(host.windows[0].isDestroyed()).toBe(false)
  expect(await getStatus()).toMatchObject(lost)
  expect(normal.alive()).toBe(true)
  expect(normal.stop).not.toHaveBeenCalled()
  expect(host.launch).toHaveBeenCalledTimes(1)
  // The request should identify which part of setTray failed, not merely repeat getStandalone.
  expect(response).toMatchObject({ ok: true, value: { phase: 'error', ports: [], closeToTray: false, issue: cause } })

  if (cause === 'tray') host.readImage.mockReturnValue({ isEmpty: () => false })
  expect(await setTray(true)).toMatchObject({ ok: true, value: { ...lost.value, closeToTray: true } })
  expect(await invoke('manageStandalone', { action: 'stop' })).toMatchObject({
    ok: true, value: { phase: 'stopped', ports: [], closeToTray: true },
  })
  expect(normal.stop).toHaveBeenCalledTimes(1)
  expect(normal.alive()).toBe(false)
})

it('measures an unbound Ping batch directly and returns ordered results only after isolated cleanup, despite a prior normal launch failure', async () => {
  seedPreferences({ core, closeToTray: false })
  seedBoundPort()
  const temporary = owned()
  const cleanup = deferred<void>()
  temporary.stop.mockImplementationOnce(async () => { await cleanup.promise; temporary.exit() })
  host.launch.mockRejectedValueOnce(new Error(diagnostic)).mockResolvedValueOnce(temporary)
  host.probe.mockResolvedValueOnce({ status: 'ok', delayMs: 21, totalMs: 84 }).mockResolvedValueOnce({ status: 'timeout', delayMs: null })
  await boot()
  expect(await getStatus()).toMatchObject({ ok: true, value: { issue: 'launchFailed' } })
  const settled = vi.fn()
  const reply = invoke('pingNodes', ping).then(result => { settled(); return result })
  try {
    await vi.waitFor(() => expect(temporary.stop).toHaveBeenCalledTimes(1))
    expect(host.probe).toHaveBeenCalledTimes(2)
    expect(settled).not.toHaveBeenCalled()
  } finally { cleanup.resolve(undefined) }
  expect(await reply).toEqual({ ok: true, value: { results: [
    { nodeId: id(3), status: 'ok', delayMs: 21, totalMs: 84 }, { nodeId: id(2), status: 'timeout', delayMs: null },
  ] } })
  const { config, ports } = host.launch.mock.calls[1][1]
  expect(new Set(ports).size).toBe(2)
  expect(ports).not.toContain(normalPort)
  expect(host.check).toHaveBeenCalledTimes(1)
  expect(host.check.mock.calls[0][1].ports).toEqual(ports)
  // The compiler sorts listeners by port, but probes follow the requested nodes.
  const { listeners } = JSON.parse(config) as { listeners: { port: number; proxy: string }[] }
  expect(host.probe.mock.calls.map(([port]) => port)).toEqual(
    ping.nodeIds.map(nodeId => listeners.find(listener => listener.proxy === `am_node_${nodeId}`)?.port),
  )
  expect(host.launch).toHaveBeenCalledTimes(2)
  expect(temporary.alive()).toBe(false)
  expect(host.dialog).not.toHaveBeenCalled()
  expect(host.write).not.toHaveBeenCalled()
  expect(host.download).not.toHaveBeenCalled()
})

it.each([
  { kind: 'untrusted', code: 'NOT_READY', checks: 0, launches: 0 },
  { kind: 'stale', code: 'REVISION_CONFLICT', checks: 0, launches: 0 },
  { kind: 'temporary image changed', code: 'CORE_SEMANTICS_UNVERIFIED', checks: 1, launches: 0 },
  { kind: 'temporary startup', code: 'PING_FAILED', checks: 1, launches: 1 },
  { kind: 'deadline', code: 'PING_FAILED', checks: 1, launches: 0 },
] as const)('returns a safe terminal Ping error ($kind), never a fallback probe', async ({ kind, code, checks, launches }) => {
  seedPreferences({ core: kind === 'untrusted' ? null : core, closeToTray: false })
  await boot()
  const request = kind === 'stale' ? { ...ping, expectedRevision: 1 } : ping
  if (kind === 'temporary image changed') host.check.mockRejectedValueOnce(new Error('coreChanged'))
  if (kind === 'deadline') {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    host.check.mockImplementationOnce(async () => { clock.mockReturnValue(90_001); return 'valid' })
  }

  assertPingError(await invoke('pingNodes', request), code)
  expect(host.dialog).not.toHaveBeenCalled()
  expect(host.check).toHaveBeenCalledTimes(checks)
  expect(host.launch).toHaveBeenCalledTimes(launches)
  if (kind === 'deadline') expect(host.check.mock.calls[0][2].aborted).toBe(true)
  expect(host.probe).not.toHaveBeenCalled()
  expect(host.download).not.toHaveBeenCalled()
  expect(host.write).not.toHaveBeenCalled()
})

it('returns only unavailable rows without a dialog or temporary core when no requested node is eligible', async () => {
  seedPreferences({ core, closeToTray: false })
  await boot()
  const request = { ...ping, nodeIds: [id(98), id(99)] }
  expect(await invoke('pingNodes', request)).toEqual({ ok: true, value: { results: request.nodeIds.map(nodeId => ({
    nodeId, status: 'unavailable', delayMs: null,
  })) } })
  expect(host.dialog).not.toHaveBeenCalled()
  expect(host.check).not.toHaveBeenCalled()
  expect(host.launch).not.toHaveBeenCalled()
  expect(host.probe).not.toHaveBeenCalled()
})

it('returns per-node failures for conclusive temporary config rejection without launching a probe core', async () => {
  seedPreferences({ core, closeToTray: false })
  host.check.mockResolvedValue('rejected')
  await boot()
  expect(await invoke('pingNodes', ping)).toEqual({ ok: true, value: { results: ping.nodeIds.map(nodeId => ({
    nodeId, status: 'failed', delayMs: null,
  })) } })
  expect(host.dialog).not.toHaveBeenCalled()
  expect(host.check.mock.calls.map(([, plan]) => plan.ports.length)).toEqual([2, 1, 1])
  expect(host.launch).not.toHaveBeenCalled()
  expect(host.probe).not.toHaveBeenCalled()
  expect(host.download).not.toHaveBeenCalled()
})

it('rejects Ping on temporary supervision loss and cleans only the isolated owner', async () => {
  seedPreferences({ core, closeToTray: false })
  seedBoundPort()
  const normal = owned()
  const temporary = owned()
  host.launch.mockResolvedValueOnce(normal).mockResolvedValueOnce(temporary)
  const pendingProbe = deferred<{ status: 'ok'; delayMs: number; totalMs: number }>()
  host.probe.mockReturnValue(pendingProbe.promise)
  await boot()
  const reply = invoke('pingNodes', ping)
  try {
    await vi.waitFor(() => expect(host.probe).toHaveBeenCalledTimes(2))
    temporary.supervision.abort(new Error(diagnostic))
    expect(host.probe.mock.calls.every(([, signal]) => signal.aborted)).toBe(true)
    assertPingError(await reply, 'PING_FAILED')
  } finally { pendingProbe.resolve({ status: 'ok', delayMs: 16, totalMs: 64 }) }

  expect(temporary.stop).toHaveBeenCalledTimes(1)
  expect(normal.stop).not.toHaveBeenCalled()
  expect(await getStatus()).toMatchObject({ ok: true, value: { phase: 'running', ports: [normalPort] } })
  expect(host.probe).toHaveBeenCalledTimes(2)
  expect(host.launch).toHaveBeenCalledTimes(2)
  expect(host.write).not.toHaveBeenCalled()
})
