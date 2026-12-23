import type { App, BrowserWindow, Tray } from 'electron'

type TrayHandle = Pick<Tray, 'destroy' | 'isDestroyed'>
type WindowSession = { window: BrowserWindow; lifetime: AbortController; shown: boolean; closePending: boolean }
type Phase = 'open' | 'stopping' | 'retry' | 'closed'

export interface DesktopApplication {
  boot(): Promise<void>
  shutdown(): Promise<void>
  createWindow(): BrowserWindow
  mountWindow(window: BrowserWindow, signal: AbortSignal): Promise<void>
}

interface ShellOptions {
  app: Pick<App, 'requestSingleInstanceLock' | 'whenReady' | 'on' | 'quit'>
  initialize(setTray: (enabled: boolean) => boolean, onTrayRestoreSettled: () => void): Promise<DesktopApplication>
  createTray(actions: { show: () => void; quit: () => void }): TrayHandle
  showStartupError(error?: unknown): void
  offerShutdownRetry(canDefer: boolean): Promise<boolean>
}

export function installDesktopShell(options: ShellOptions): void {
  const { app } = options
  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return
  }

  let phase: Phase = 'open'
  let initializing: Promise<DesktopApplication> | undefined
  let desktop: DesktopApplication | undefined
  let current: WindowSession | undefined
  let tray: TrayHandle | undefined
  let trayRestoreSettled = false
  let retryDialog = false

  const hasTray = () => tray !== undefined && !tray.isDestroyed()
  const hasWindow = () => current !== undefined && !current.window.isDestroyed()
  const requestQuit = () => {
    if (phase === 'open' || (phase === 'retry' && !retryDialog)) app.quit()
  }
  const startupError = (error?: unknown) => {
    if (phase !== 'open') return
    options.showStartupError(error)
    requestQuit()
  }

  function closeWindow(session: WindowSession): void {
    if (phase === 'open' && !trayRestoreSettled) {
      session.closePending = true
      return
    }
    if (phase === 'open' && hasTray()) {
      // Do not keep a hidden renderer or allow a beforeunload handler to keep one alive.
      session.lifetime.abort()
      session.window.destroy()
    } else requestQuit()
  }

  function finishTrayRestore(): void {
    trayRestoreSettled = true
    if (phase === 'open' && current?.closePending) closeWindow(current)
  }

  function openWindow(): void {
    if (phase !== 'open' || !desktop) return
    if (current && !current.window.isDestroyed()) {
      if (!current.shown) return
      if (current.window.isMinimized()) current.window.restore()
      current.window.show()
      current.window.focus()
      return
    }

    try {
      const window = desktop.createWindow()
      const session: WindowSession = { window, lifetime: new AbortController(), shown: false, closePending: false }
      current = session
      window.once('closed', () => {
        if (current === session) current = undefined
        session.lifetime.abort()
      })
      window.on('close', (event) => {
        if (phase === 'closed') return
        event.preventDefault()
        closeWindow(session)
      })
      window.once('ready-to-show', () => {
        if (phase !== 'open' || current !== session || session.lifetime.signal.aborted) return
        session.shown = true
        window.show()
      })
      void desktop.mountWindow(window, session.lifetime.signal).catch(() => {
        if (current === session && !session.lifetime.signal.aborted) startupError()
      })
    } catch { startupError() }
  }

  function setTray(enabled: boolean): boolean {
    if (enabled) {
      if (phase !== 'open') return false
      if (hasTray()) return true
      try {
        tray = options.createTray({ show: openWindow, quit: requestQuit })
        if (hasTray()) return true
      } catch { /* The preference must not be enabled without a working tray. */ }
      if (tray && !hasWindow()) requestQuit()
      tray = undefined
      return false
    }
    const previous = tray
    tray = undefined
    if (previous && !previous.isDestroyed()) previous.destroy()
    if (previous && !hasWindow()) requestQuit()
    return true
  }

  async function stop(): Promise<void> {
    try {
      // A repository initialization failure cannot have started a core.
      const target = desktop ?? await initializing?.catch(() => undefined)
      await target?.shutdown()
    } catch {
      phase = 'retry'
      retryDialog = true
      let retry: boolean
      try { retry = await options.offerShutdownRetry(hasTray() || (current?.shown === true && hasWindow())) }
      finally { retryDialog = false }
      if (retry) requestQuit()
      return
    }
    phase = 'closed'
    setTray(false)
    if (current && !current.window.isDestroyed()) current.window.destroy()
    app.quit()
  }

  app.on('second-instance', openWindow)
  app.on('activate', openWindow)
  app.on('window-all-closed', () => { if (!hasTray()) requestQuit() })
  app.on('before-quit', (event) => {
    if (phase === 'closed') return
    if (!initializing) { phase = 'closed'; return }
    event.preventDefault()
    if (phase === 'stopping' || retryDialog) return
    phase = 'stopping'
    current?.lifetime.abort()
    void stop()
  })

  void app.whenReady().then(async () => {
    if (phase !== 'open') return
    initializing = options.initialize(setTray, finishTrayRestore)
    try { desktop = await initializing }
    catch (error) { startupError(error); return }
    if (phase !== 'open') return
    // Establish the controller boot fence before creating a renderer, without awaiting core startup.
    void desktop.boot().catch(() => startupError())
    openWindow()
  }).catch(() => startupError())
}
