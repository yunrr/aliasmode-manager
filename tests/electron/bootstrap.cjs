/* global __dirname, process, require, setTimeout */
/* eslint @typescript-eslint/no-require-imports: "off" -- Electron must load this CJS entry synchronously before ready. */
'use strict'

const { app, dialog, ipcMain, net: electronNet, safeStorage, session, shell } = require('electron')
const { syncBuiltinESMExports } = require('node:module')
const { lstatSync, readdirSync, realpathSync } = require('node:fs')
const { basename, dirname, join, relative, resolve } = require('node:path')
const { pathToFileURL } = require('node:url')

function check(ok) { if (!ok) throw new Error('T08 isolation check failed') }
function samePath(a, b) { return relative(a, b) === '' }
function directory(path) {
  check(lstatSync(path).isDirectory() && samePath(path, realpathSync(path)))
  return path
}

try {
  // This CJS entry is selected from the stock binary's resources/app/package.json.
  // Set every path synchronously before ready, the product import, or any instance lock.
  const root = directory(resolve(__dirname, '../../..'))
  check(process.platform === 'win32' && process.arch === 'x64' && process.versions.electron === '45.8.2')
  check(/^run-[a-z0-9]{6}$/i.test(basename(root)) && basename(dirname(root)) === 'T08' && basename(dirname(dirname(root))) === '.runtime')
  check(process.env.T08_RUN_ROOT && samePath(root, process.env.T08_RUN_ROOT) && samePath(root, process.cwd()))
  check(samePath(app.getAppPath(), directory(join(root, 'electron/resources/app'))))
  check(!app.isReady() && !app.hasSingleInstanceLock() && !process.env.ELECTRON_RENDERER_URL)
  check(!app.commandLine.hasSwitch('no-sandbox') && !app.commandLine.hasSwitch('disable-setuid-sandbox'))
  const name = `aliasmode-manager-t08-${root.slice(-6).toLowerCase()}`
  check(app.getName() === name)
  app.setName(name)
  const paths = { userData: 'user-data', sessionData: 'session-data', temp: 'tmp', crashDumps: 'crashes', appData: 'roaming' }
  for (const [key, folder] of Object.entries(paths)) app.setPath(key, directory(join(root, folder)))
  app.setAppLogsPath(directory(join(root, 'logs')))
  const verifyPaths = () => {
    for (const [key, folder] of Object.entries({ ...paths, logs: 'logs' })) {
      check(samePath(app.getPath(key), directory(join(root, folder))))
    }
  }
  verifyPaths()
  check(!app.isReady())

  const allowedFiles = new Set()
  const collectAssets = (folder) => {
    for (const name of readdirSync(directory(folder))) {
      const path = join(folder, name)
      const stat = lstatSync(path)
      check(!stat.isSymbolicLink() && samePath(path, realpathSync(path)))
      if (stat.isDirectory()) collectAssets(path)
      else if (stat.isFile()) allowedFiles.add(pathToFileURL(path).href)
      else check(false)
    }
  }
  collectAssets(join(__dirname, 'out/renderer'))
  const evidence = {
    pathsBeforeReady: true, sessionGuard: false, safeStorage: false, deniedRequests: 0,
    mainGuardBeforeImport: false, builtinExportsSynced: false, guardSelfChecks: 0, productImported: false,
    denied: { fetch: 0, nodeNetwork: 0, childProcess: 0, electronNetwork: 0, nativeUi: 0 },
  }
  const allowedChannels = new Set([
    'get-state', 'get-standalone', 'manage-standalone', 'save-binding', 'select-node', 'delete-binding',
    'wait-binding-apply', 'rename-binding-group', 'set-ping-url', 'move-binding', 'ping-nodes',
    'save-subscription', 'delete-subscription', 'update-subscriptions', 'set-subscription-route',
    'ping-nodes-with-progress',
  ].map(name => `manager:${name}`))
  const observedChannels = new Set()
  // TEST BOUNDARY ONLY, not network or core integration evidence or a production test hook.
  // Session webRequest cannot see Node fetch, DNS/HTTPS, CONNECT/TLS or OS queries.
  // Deny these effects before the untouched main imports/captures their builtin exports.
  // Never inspect arguments, forward a request, fake a response, or grant native consent.
  const guards = []
  let selfChecking = true
  const blocked = new Error('T08 test boundary denied an effect')
  const block = (target, names, category) => {
    for (const name of names) {
      check(typeof target[name] === 'function')
      const deny = function () {
        if (selfChecking) evidence.guardSelfChecks++
        else evidence.denied[category]++
        throw blocked
      }
      Object.defineProperty(target, name, { value: deny, writable: false, configurable: false })
      guards.push(() => check(target[name] === deny))
      let refused = false
      try { target[name]() } catch (error) { refused = error === blocked }
      check(refused)
    }
  }
  block(globalThis, ['fetch'], 'fetch')
  if (typeof globalThis.WebSocket === 'function') block(globalThis, ['WebSocket'], 'nodeNetwork')
  const http = require('node:http'), https = require('node:https'), net = require('node:net'), tls = require('node:tls')
  const childProcess = require('node:child_process'), dns = require('node:dns')
  for (const transport of [http, https]) block(transport, ['request', 'get'], 'nodeNetwork')
  block(net, ['connect', 'createConnection'], 'nodeNetwork')
  block(net.Socket.prototype, ['connect'], 'nodeNetwork')
  block(net.Server.prototype, ['listen'], 'nodeNetwork')
  block(tls, ['connect'], 'nodeNetwork')
  block(require('node:http2'), ['connect', 'createServer', 'createSecureServer'], 'nodeNetwork')
  block(require('node:dgram'), ['createSocket'], 'nodeNetwork')
  for (const target of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
    block(target, ['resolve', 'resolve4', 'resolve6', 'reverse'], 'nodeNetwork')
  }
  for (const target of [dns, dns.promises]) block(target, ['lookup', 'lookupService'], 'nodeNetwork')
  block(childProcess, ['exec', 'execFile', 'execSync', 'execFileSync', 'spawn', 'spawnSync', 'fork'], 'childProcess')
  block(electronNet, ['request', 'fetch'], 'electronNetwork')
  block(shell, ['openExternal', 'openPath', 'showItemInFolder'], 'nativeUi')
  block(dialog, ['showOpenDialog', 'showOpenDialogSync', 'showMessageBox', 'showMessageBoxSync', 'showErrorBox'], 'nativeUi')
  selfChecking = false
  syncBuiltinESMExports()
  // Check registrations without changing requests, sender frames, validation or responses.
  const handle = ipcMain.handle
  const observedHandle = function (channel, listener) {
    check(allowedChannels.has(channel))
    const result = handle.call(this, channel, listener)
    observedChannels.add(channel)
    return result
  }
  Object.defineProperty(ipcMain, 'handle', { value: observedHandle, writable: false, configurable: false })
  guards.push(() => check(ipcMain.handle === observedHandle))
  const verifyGuards = () => { for (const verify of guards) verify() }
  verifyGuards()
  check(!app.isReady() && !app.hasSingleInstanceLock())
  evidence.mainGuardBeforeImport = true
  Object.defineProperty(globalThis, 't08Isolation', { get: () => {
    verifyGuards()
    check(observedChannels.size === allowedChannels.size)
    return { ...evidence, denied: { ...evidence.denied } }
  } })
  const guarded = new WeakSet()
  const installGuard = (ses) => {
    if (guarded.has(ses)) return
    ses.webRequest.onBeforeRequest((details, decide) => {
      const cancel = details.method !== 'GET' || !allowedFiles.has(details.url)
      if (cancel) evidence.deniedRequests++
      decide({ cancel })
    })
    ses.on('will-download', (event) => event.preventDefault())
    guarded.add(ses)
  }
  app.on('session-created', installGuard)
  // A watchdog can only exit this synthetic instance; no host process enumeration.
  setTimeout(() => app.exit(1), 60_000).unref()
  void app.whenReady().then(async () => {
    verifyPaths()
    check(!app.hasSingleInstanceLock())
    const ses = session.defaultSession
    installGuard(ses)
    const sessionPath = ses.getStoragePath()
    check(sessionPath && samePath(sessionPath, join(root, paths.sessionData)))
    evidence.sessionGuard = true
    check(await safeStorage.isAsyncEncryptionAvailable())
    evidence.safeStorage = true
    // Assert ESM named imports see the same deny functions, not the original CJS exports.
    check((await import('node:http')).request === http.request)
    check((await import('node:https')).request === https.request)
    check((await import('node:dns/promises')).lookup === dns.promises.lookup)
    check((await import('node:tls')).connect === tls.connect)
    check((await import('node:net')).connect === net.connect)
    check((await import('node:child_process')).execFile === childProcess.execFile)
    evidence.builtinExportsSynced = true
    verifyGuards()
    // The original main acquires its own lock and constructs the real safeStorage/IPC/window.
    // Only external effect primitives above are intercepted; no product bytes or API replies change.
    await import('./out/main/index.js')
    verifyGuards()
    evidence.productImported = true
  }).catch(() => app.exit(1))
} catch {
  app.exit(1)
}
