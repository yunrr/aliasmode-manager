import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, safeStorage, Tray } from 'electron'
import { AsyncLocalStorage } from 'node:async_hooks'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { safeError, type ManagerApi } from '../shared/contracts.js'
import { AppStateSchema, createInitialAppState, type AppState } from '../shared/state.js'
import { AtomicEncryptedStore, EncryptedStoreError, type AsyncCryptoProvider } from './storage/atomic-encrypted-store.js'
import { StateRepository, SUBSCRIPTIONS_STATE_FILENAME } from './storage/state-repository.js'
import { createCommittedRepository, createManagerApi } from './bindings/manager-api.js'
import { registerManagerIpc } from './ipc.js'
import { createStandaloneController } from './standalone/controller.js'
import { StandalonePreferencesSchema, type StandalonePreferences } from './standalone/preferences.js'
import { installDesktopShell, type DesktopApplication } from './standalone/shell.js'
import { createWindowsHost } from './standalone/windows.js'
import { loadSubscription } from './subscriptions/import.js'

type DialogOrigin = { window: BrowserWindow; signal: AbortSignal }
const dialogOrigin = new AsyncLocalStorage<DialogOrigin>()
const iconPath = () => app.isPackaged ? join(process.resourcesPath, 'icon.ico') : join(app.getAppPath(), 'resources', 'icon.ico')

function loadTrayImage() {
  const path = iconPath()
  try {
    const ico = nativeImage.createFromPath(path)
    if (!ico.isEmpty()) return ico
  } catch { /* Try the bundled PNG when native ICO decoding fails. */ }
  const png = nativeImage.createFromPath(join(dirname(path), 'tray.png'))
  if (png.isEmpty()) throw new Error('Tray icon unavailable')
  return png
}

// Keep the originating renderer's lifetime across reads, validation and native dialogs.
async function withWindowDialog<T>(cancelled: T, run: (origin: DialogOrigin) => Promise<T>): Promise<T> {
  const origin = dialogOrigin.getStore()
  if (!origin || origin.signal.aborted || origin.window.isDestroyed()) return cancelled
  const { signal } = origin
  let cancel!: () => void
  const closed = new Promise<T>(resolve => { cancel = () => resolve(cancelled) })
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const result = await Promise.race([closed, run(origin)])
    return signal.aborted ? cancelled : result
  } catch (error) {
    if (signal.aborted) return cancelled
    throw error
  } finally { signal.removeEventListener('abort', cancel) }
}

async function initializeDesktop(setTray: (enabled: boolean) => boolean, onTrayRestoreSettled: () => void): Promise<DesktopApplication> {
  const desktopPath = app.getAppPath()
  const rendererPath = join(desktopPath, 'out/renderer/index.html')
  const developmentUrl = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL
  const url = developmentUrl ? new URL(developmentUrl) : pathToFileURL(rendererPath)
  if (developmentUrl && (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password)) {
    throw new Error('Renderer development URL is not loopback')
  }
  const expectedRendererUrl = url.href
  const display = (api?: ManagerApi) => ({
    createWindow: () => new BrowserWindow({
      width: 1280, height: 800, minWidth: 900, minHeight: 620, show: false, icon: iconPath(),
      webPreferences: {
        preload: join(desktopPath, 'out/preload/index.cjs'),
        contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true,
        allowRunningInsecureContent: false, webviewTag: false, devTools: !app.isPackaged,
      },
    }),
    async mountWindow(window: BrowserWindow, signal: AbortSignal) {
      const sender = window.webContents
      sender.setWindowOpenHandler(() => ({ action: 'deny' }))
      sender.on('will-navigate', (event, targetUrl) => { if (targetUrl !== expectedRendererUrl) event.preventDefault() })
      sender.on('will-redirect', (event, targetUrl) => { if (targetUrl !== expectedRendererUrl) event.preventDefault() })
      if (api) {
        const dispose = registerManagerIpc({
          handle: (channel, handler) => ipcMain.handle(channel, async (event, request) => {
            if (signal.aborted || window.isDestroyed()) {
              return { ok: false, error: safeError('INVALID_REQUEST', 'ipc', '') }
            }
            return dialogOrigin.run({ window, signal }, () => handler(event, request))
          }),
          removeHandler: channel => ipcMain.removeHandler(channel),
        }, api, expectedRendererUrl, sender)
        signal.addEventListener('abort', dispose, { once: true })
      }
      if (developmentUrl) await window.loadURL(expectedRendererUrl)
      else await window.loadFile(rendererPath)
    },
  })

  // An explicit synthetic renderer must not create real services or use native IPC.
  if (url.searchParams.get('demo') === '1') {
    return { ...display(), boot: async () => onTrayRestoreSettled(), shutdown: () => Promise.resolve() }
  }

  const home = app.getPath('userData')
  const crypto: AsyncCryptoProvider = {
    isAsyncEncryptionAvailable: () => safeStorage.isAsyncEncryptionAvailable(),
    encryptStringAsync: value => safeStorage.encryptStringAsync(value),
    decryptStringAsync: value => safeStorage.decryptStringAsync(Buffer.from(value)),
  }
  const backingStore = new StateRepository(new AtomicEncryptedStore<AppState>(join(home, SUBSCRIPTIONS_STATE_FILENAME), AppStateSchema, crypto))
  const repository = createCommittedRepository(backingStore, await backingStore.initialize(createInitialAppState))
  const getWindowSignal = () => dialogOrigin.getStore()?.signal
  const controller = createStandaloneController({
    repository,
    store: new AtomicEncryptedStore<StandalonePreferences>(join(home, 'standalone-v1.bin'), StandalonePreferencesSchema, crypto),
    host: createWindowsHost(join(home, 'standalone')),
    setTray, onTrayRestoreSettled, getWindowSignal,
    pickCore: () => withWindowDialog<string | null>(null, async ({ window }) => {
      const { canceled, filePaths } = await dialog.showOpenDialog(window, {
        title: '选择本机兼容的 Mihomo 可执行文件', properties: ['openFile'],
        filters: [{ name: '可执行文件', extensions: ['exe'] }],
      })
      return canceled ? null : filePaths[0] ?? null
    }),
    confirmTrust: core => withWindowDialog(false, async ({ window, signal }) => {
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning', title: 'AliasMode Manager · 内核信任', message: '确认信任并允许运行这个本机内核？',
        detail: `本地路径：${core.path}\nSHA-256：${core.sha256}\n\n确认后，Manager 将使用已保存的端口绑定启动此程序；以后每次启动 Manager 时也会自动尝试启动。没有可用绑定时不会运行。仅与 Manager 同时运行，并非系统开机自启。`,
        buttons: ['取消', '信任并允许运行'], defaultId: 0, cancelId: 0, noLink: true, signal,
      })
      return response === 1
    }),
    confirmPing: count => withWindowDialog(false, async ({ window, signal }) => {
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning', title: 'AliasMode Manager · 节点测速', message: `确认测量 ${count} 个节点的代理延迟？`,
        detail: '将使用已信任的临时独立内核实例和本地临时端口，经节点请求固定测试地址 https://www.gstatic.com/generate_204。不会改变正在运行的端口，可能消耗订阅流量。',
        buttons: ['取消', '开始测速'], defaultId: 0, cancelId: 0, noLink: true, signal,
      })
      return response === 1
    }),
    confirmSubscriptionNode: () => withWindowDialog(false, async ({ window, signal }) => {
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning', title: 'AliasMode Manager · 订阅下载', message: '确认使用已选节点拉取本次订阅？',
        detail: '将启动一个已信任的临时独立内核，通过本地临时端口读取本次订阅，可能消耗流量。不会修改正在运行的端口，失败不会回退到直连。',
        buttons: ['取消', '使用节点拉取'], defaultId: 0, cancelId: 0, noLink: true, signal,
      })
      return response === 1
    }),
  })
  const { api, boot, shutdown } = createManagerApi({ repository, loadSubscription, standalone: controller, getWindowSignal })
  return { ...display(api), boot, shutdown }
}

const startupStorageGuidance: Record<EncryptedStoreError['code'], string> = {
  STORAGE_ENCRYPTION_UNAVAILABLE: '请确认当前 Windows 账户可使用系统加密后重试，或联系系统管理员。',
  STORAGE_READ_FAILED: '请检查当前 Windows 账户对订阅数据文件的读取权限，确认文件未被占用后重试。',
  STORAGE_DECRYPT_FAILED: '请保留原文件，勿删除；在原电脑使用原 Windows 账户重试，或在保留原文件的前提下从可用备份恢复。',
  STORAGE_CORRUPT: '请保留原文件，勿删除；如需恢复，请使用可用的备份。',
  STORAGE_WRITE_FAILED: '请检查订阅数据目录的写入权限和可用空间后重试。',
}

function startupErrorMessage(error: unknown): string {
  if (error instanceof EncryptedStoreError) {
    const { code } = error
    if (typeof code === 'string' && Object.hasOwn(startupStorageGuidance, code)) {
      return `${safeError(code, 'storage', '').safeMessage}\n错误码：${code}\n${startupStorageGuidance[code]}\n应用将退出。`
    }
  }
  return '无法完成安全启动，应用将退出。'
}

installDesktopShell({
  app, initialize: initializeDesktop,
  createTray: ({ show, quit }) => {
    const tray = new Tray(loadTrayImage())
    try {
      tray.setToolTip('AliasMode Manager')
      tray.setContextMenu(Menu.buildFromTemplate([{ label: '显示 Manager', click: show }, { label: '退出', click: quit }]))
      tray.on('click', show)
      tray.on('double-click', show)
      return tray
    } catch (error) {
      tray.destroy()
      throw error
    }
  },
  showStartupError: error => dialog.showErrorBox('AliasMode Manager', startupErrorMessage(error)),
  async offerShutdownRetry(canDefer) {
    const message = '未能确认独立内核已停止，Manager 未退出。'
    try {
      const { response } = await dialog.showMessageBox({
        type: 'error', title: 'AliasMode Manager', message, detail: '请重试退出以再次清理 Manager 启动的内核。',
        buttons: canDefer ? ['稍后重试', '重试退出'] : ['重试退出'], defaultId: 0, cancelId: 0, noLink: true,
      })
      return response === (canDefer ? 1 : 0)
    } catch {
      dialog.showErrorBox('AliasMode Manager', `${message}请再次退出以重试。`)
      return false
    }
  },
})
