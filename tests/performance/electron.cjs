/* global __dirname, document, MutationObserver, performance, process, requestAnimationFrame, require, Response, URL */
/* eslint @typescript-eslint/no-require-imports: "off" -- Electron initializes this entry synchronously before ready. */
'use strict'

const assert = require('node:assert/strict')
const { EventEmitter, once } = require('node:events')
const { mkdirSync, readFileSync, writeSync } = require('node:fs')
const { stripTypeScriptTypes } = require('node:module')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { app, BrowserWindow, protocol, session } = require('electron')

const origin = 'benchmark://renderer'
const page = origin + '/index.html?demo=1'
const csp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
const assets = /^\/assets\/[\w.-]+\.(?:css|js)$/
const maxIdleAttempts = 4
const idleExhausted = new Error('No valid idle interval')
let phase = 'setup'
let blocked = 0

function fail(stage) {
  process.stdout.write(stage + '\n', () => app.exit(1))
}

function allows(method, url) {
  return method === 'GET' && (url === page ||
    (url.startsWith(origin) && assets.test(url.slice(origin.length))))
}

function servePreview(site) {
  const isolated = session.defaultSession
  isolated.webRequest.onBeforeRequest(({ method, url }, done) => {
    const cancel = !allows(method, url)
    if (cancel) blocked++
    done({ cancel })
  })
  isolated.setPermissionRequestHandler((_contents, _permission, done) => done(false))
  isolated.setPermissionCheckHandler(() => false)
  isolated.protocol.handle('benchmark', request => {
    if (!allows(request.method, request.url)) {
      blocked++
      return new Response(null, { status: 403 })
    }
    const path = new URL(request.url).pathname.slice(1)
    const mime = path.endsWith('.css') ? 'text/css' : path.endsWith('.js') ? 'text/javascript' : 'text/html'
    return new Response(readFileSync(join(site, path)), {
      headers: { 'Content-Type': mime + '; charset=utf-8', 'Content-Security-Policy': csp, 'Cache-Control': 'no-store' },
    })
  })
}

async function ready([window]) {
  await window.webContents.executeJavaScript('(' + (() => {
    const rendered = () => document.querySelector('tr[data-port="10808"] .port-number .mono')?.textContent === '10808'
    return new Promise((resolve, reject) => {
      const observer = new MutationObserver(check)
      observer.observe(document, { subtree: true, childList: true, characterData: true })
      check()

      function check() {
        if (!rendered()) return
        observer.disconnect()
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (rendered() && window.innerWidth === 1280 && window.innerHeight === 800 && !('managerApi' in window)) resolve()
          else reject(new Error('Wrong synthetic viewport, shell content, or bridge'))
        }))
      }
    })
  }).toString() + ')()')
  assert(window.isVisible() && !window.isFocused() && window.webContents.getURL() === page, 'Preview not visible or isolated')
  return window
}

function tree() {
  const processes = app.getAppMetrics()
  assert(processes.some(metric => metric.pid === process.pid && metric.type === 'Browser'), 'Missing Electron browser process')
  for (const processMetric of processes) {
    assert(Number.isFinite(processMetric.cpu.cumulativeCPUUsage) && processMetric.cpu.cumulativeCPUUsage >= 0, 'Missing process CPU time')
    assert(Number.isFinite(processMetric.memory.privateBytes) && processMetric.memory.privateBytes > 0, 'Missing process private memory')
  }
  return new Map(processes.map(metric => [metric.pid + ':' + metric.creationTime, metric]))
}

async function idle(settleMs = 1000) {
  await delay(settleMs)
  for (let rejectedIntervals = 0; rejectedIntervals < maxIdleAttempts; rejectedIntervals++) {
    const before = tree()
    const start = performance.now()
    await delay(1250)
    const after = tree()
    const interval = performance.now() - start
    // A decrease in any Windows process counter invalidates the whole interval.
    if (before.size !== after.size || [...before].some(([key, previous]) => {
      const current = after.get(key)
      return !current || current.cpu.cumulativeCPUUsage < previous.cpu.cumulativeCPUUsage
    })) continue

    let privateKiB = 0
    let cpuSeconds = 0
    let renderers = 0
    for (const [key, metric] of after) {
      privateKiB += metric.memory.privateBytes
      cpuSeconds += metric.cpu.cumulativeCPUUsage - before.get(key).cpu.cumulativeCPUUsage
      if (metric.type === 'Tab') renderers++
    }
    return { privateMiB: privateKiB / 1024, idleCpuPercentOfOneCore: cpuSeconds * 100_000 / interval, renderers, rejectedIntervals }
  }
  throw idleExhausted
}

async function run() {
  // Never use default Electron or Windows profile directories in this runner.
  const { PERFORMANCE_PROFILE: profile, PERFORMANCE_SITE: site, PERFORMANCE_START_MS: started } = process.env
  assert(profile && site && Number.isFinite(Number(started)) && !app.isReady())
  for (const name of ['home', 'appData', 'userData', 'sessionData', 'temp', 'crashDumps', 'logs', 'desktop', 'documents', 'downloads', 'music', 'pictures', 'videos', 'recent']) {
    const path = join(profile, name)
    mkdirSync(path, { recursive: true })
    if (name === 'logs') app.setAppLogsPath(path)
    else app.setPath(name, path)
  }
  app.enableSandbox()
  protocol.registerSchemesAsPrivileged([{ scheme: 'benchmark', privileges: { standard: true, secure: true } }])
  const source = readFileSync(join(__dirname, '../../src/main/standalone/shell.ts'), 'utf8')
  const { installDesktopShell } = await import('data:text/javascript,' + encodeURIComponent(stripTypeScriptTypes(source)))
  const windows = new EventEmitter()
  let tray
  let trayDestroyed = false
  let shutdowns = 0

  phase = 'startup'
  const firstShow = once(windows, 'show')
  installDesktopShell({
    app,
    async initialize(setTray, finishTrayRestore) {
      servePreview(site)
      assert(setTray(true))
      finishTrayRestore()
      return {
        async boot() {},
        async shutdown() { shutdowns++ },
        createWindow() {
          const window = new BrowserWindow({
            width: 1280, height: 800, useContentSize: true, frame: false, show: false, opacity: 0,
            focusable: false, skipTaskbar: true,
            webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
          })
          window.setIgnoreMouseEvents(true)
          // Windows can clamp the initial size to the current display work area.
          window.setContentSize(1280, 800)
          window.on('show', () => windows.emit('show', window))
          window.on('hide', () => windows.emit('concealed'))
          window.on('closed', () => windows.emit('concealed'))
          for (const event of ['will-navigate', 'will-frame-navigate', 'will-redirect', 'will-attach-webview']) {
            window.webContents.on(event, event => { blocked++; event.preventDefault() })
          }
          window.webContents.setWindowOpenHandler(() => { blocked++; return { action: 'deny' } })
          return window
        },
        async mountWindow(window) { await window.loadURL(page) },
      }
    },
    createTray(actions) {
      tray = actions
      return { isDestroyed: () => trayDestroyed, destroy: () => { trayDestroyed = true } }
    },
    showStartupError() { fail('shell-startup') },
    async offerShutdownRetry() { fail('shell-shutdown'); return false },
  })
  const initial = await ready(await firstShow)
  const startupMs = performance.timeOrigin + performance.now() - Number(started)

  phase = 'open-idle'
  const open = await idle()
  assert(open.renderers >= 1, 'Open preview has no renderer')

  phase = 'close'
  const concealed = once(windows, 'concealed')
  const closeStarted = performance.now()
  initial.close()
  await concealed
  const closeToTrayMs = performance.now() - closeStarted
  assert(!trayDestroyed && shutdowns === 0 && !BrowserWindow.getAllWindows().some(window => window.isVisible()), 'Window did not close to tray')

  phase = 'tray-idle'
  const traySettleMs = process.env.PERFORMANCE_LONG_TRAY === '1' ? 15_000 : undefined
  const trayIdle = await idle(traySettleMs)

  phase = 'restore'
  const restored = once(windows, 'show')
  const restoreStarted = performance.now()
  tray.show()
  await ready(await restored)
  const restoreMs = performance.now() - restoreStarted
  assert(app.getAppMetrics().some(metric => metric.type === 'Tab'), 'Restored preview has no renderer')
  assert.equal(blocked, 0, 'Unexpected navigation, request, or popup')

  phase = 'quit'
  const quitRequestedMs = performance.timeOrigin + performance.now()
  app.once('quit', () => {
    if (shutdowns !== 1 || !trayDestroyed || BrowserWindow.getAllWindows().length || blocked !== 0) {
      process.exitCode = 1
      return
    }
    writeSync(1, JSON.stringify({ startupMs, closeToTrayMs, restoreMs, quitRequestedMs, open, tray: trayIdle, traySettleMs }) + '\n')
  })
  tray.quit()
}

run().catch(error => fail(error === idleExhausted ? phase + ' rejected ' + maxIdleAttempts + ' intervals' : phase))
