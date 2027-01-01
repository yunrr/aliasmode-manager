import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const project = realpathSync(fileURLToPath(new URL('../../', import.meta.url)))
const args = process.argv.slice(2)
const buildOnly = args.length === 1 && args[0] === '--build-only'
const longTray = args.length === 1 && args[0] === '--long-tray'
const samples = longTray ? 1 : args.length === 0 ? 10 : Number(/^--samples=([1-9]\d?)$/.exec(args[0])?.[1])
assert(buildOnly || (args.length <= 1 && Number.isInteger(samples)), 'Use --build-only, --long-tray, or --samples=N (1–99)')

function localEntry(path) {
  const entry = lstatSync(path)
  assert(!entry.isSymbolicLink() && (entry.isDirectory() || entry.isFile()) &&
    relative(path, realpathSync(path)) === '', 'Unsafe performance path')
  return entry
}

function directory(path) {
  mkdirSync(path, { recursive: true })
  assert(localEntry(path).isDirectory(), 'Unsafe performance output directory')
  return path
}

function checkLocalTree(path) {
  if (localEntry(path).isDirectory()) {
    for (const name of readdirSync(path)) checkLocalTree(join(path, name))
  }
}

const runtime = directory(join(directory(join(project, '.runtime')), 'performance'))
const run = mkdtempSync(join(runtime, buildOnly ? 'build-' : 'run-'))
const site = directory(join(buildOnly ? runtime : run, 'renderer'))

async function buildRenderer() {
  checkLocalTree(site)
  process.env.NODE_ENV = 'production'
  const { build } = await import('vite')
  await build({
    mode: 'synthetic-preview',
    configFile: join(project, 'src/renderer/preview.vite.config.ts'),
    configLoader: 'native',
    envDir: false,
    cacheDir: join(run, 'vite-cache'),
    build: { outDir: site, emptyOutDir: false },
    logLevel: 'warn',
  })
  assert(lstatSync(join(site, 'index.html')).isFile(), 'Synthetic preview did not emit index.html')
}

function launch(executable, profile) {
  const windows = process.env.SystemRoot
  assert(windows && isAbsolute(windows), 'Missing SystemRoot')
  const system32 = join(windows, 'System32')
  const temp = directory(join(profile, 'temp'))
  const userData = directory(join(profile, 'userData'))
  const env = {
    SystemRoot: windows, WINDIR: windows, PATH: system32,
    APPDATA: directory(join(profile, 'appData')), LOCALAPPDATA: directory(join(profile, 'localAppData')),
    USERPROFILE: directory(join(profile, 'home')), TMP: temp, TEMP: temp, TMPDIR: temp,
    PERFORMANCE_PROFILE: profile, PERFORMANCE_SITE: site,
    PERFORMANCE_START_MS: String(performance.timeOrigin + performance.now()),
    ...(longTray && { PERFORMANCE_LONG_TRAY: '1' }),
  }
  const child = spawn(executable, [
    fileURLToPath(new URL('./electron.cjs', import.meta.url)),
    '--user-data-dir=' + userData, '--disable-background-networking', '--disable-component-update',
    '--disable-crashpad-for-testing', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  ], { cwd: profile, env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })

  return new Promise((resolveSample, reject) => {
    let stdout = ''
    let timedOut = false
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
    const timeout = setTimeout(() => {
      timedOut = true
      if (child.exitCode === null && child.signalCode === null) child.kill()
    }, longTray ? 45_000 : 30_000)
    child.once('error', error => { clearTimeout(timeout); reject(error) })
    child.once('close', code => {
      clearTimeout(timeout)
      if (timedOut || code !== 0) {
        const status = stdout.trim()
        const stage = /^(?:setup|startup|(?:open|tray)-idle(?: rejected \d+ intervals)?|close|restore|quit|shell-startup|shell-shutdown)$/.test(status) ? status : 'process'
        reject(new Error(timedOut ? 'Electron sample timed out' : 'Electron sample failed at ' + stage + ' (exit ' + code + ')'))
        return
      }
      try {
        const result = JSON.parse(stdout)
        assert(Number.isFinite(result.quitRequestedMs), 'Missing explicit quit marker')
        if (longTray) assert.equal(result.traySettleMs, 15_000, 'Invalid long-tray settle time')
        result.quitToExitMs = performance.timeOrigin + performance.now() - result.quitRequestedMs
        delete result.quitRequestedMs
        resolveSample(result)
      } catch (error) { reject(error) }
    })
  })
}

function summarize(values) {
  assert(values.length && values.every(value => Number.isFinite(value) && value >= 0), 'Missing or invalid sample')
  const sorted = values.toSorted((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
  const round = value => Number(value.toFixed(2))
  return { median: round(median), min: round(sorted[0]), max: round(sorted.at(-1)) }
}

if (buildOnly) {
  await buildRenderer()
  console.log(relative(project, site))
} else {
  assert(process.platform === 'win32' && process.arch === 'x64', 'Performance sampling requires Windows x64')
  // Resolve pnpm's package link without invoking Electron's npm launcher.
  const modules = join(project, 'node_modules')
  assert(localEntry(modules).isDirectory(), 'Missing workspace node_modules')
  const electron = realpathSync(join(modules, 'electron'))
  const dependencyPath = relative(modules, electron)
  assert(dependencyPath && !isAbsolute(dependencyPath) && dependencyPath !== '..' &&
    !dependencyPath.startsWith('..' + sep), 'Electron package must be inside workspace node_modules')

  const dist = join(electron, 'dist')
  const resources = join(dist, 'resources')
  assert(localEntry(dist).isDirectory() && localEntry(resources).isDirectory(), 'Missing stock Electron directories')
  for (const name of ['app', 'app.asar']) assert(!lstatSync(join(resources, name), { throwIfNoEntry: false }), 'Unexpected application in Electron distribution')
  checkLocalTree(dist)
  const executable = join(dist, 'electron.exe')
  const version = join(dist, 'version')
  assert(localEntry(executable).isFile() && localEntry(version).isFile() &&
    localEntry(join(resources, 'default_app.asar')).isFile(), 'Missing stock Electron files')
  assert.equal(readFileSync(version, 'utf8').trim().replace(/^v/, ''), '45.8.2')

  await buildRenderer()
  const runs = []
  for (let index = 0; index < samples; index++) {
    runs.push(await launch(executable, mkdtempSync(join(run, 'profile-'))))
  }
  const timings = ['startupMs', 'closeToTrayMs', 'restoreMs', 'quitToExitMs']
  const metrics = ['privateMiB', 'idleCpuPercentOfOneCore', 'renderers']
  console.log(JSON.stringify({
    samples,
    idleSettleMs: 1000,
    ...(longTray && { traySettleMs: runs[0].traySettleMs }),
    idleIntervalMs: 1250,
    elapsed: Object.fromEntries(timings.map(key => [key, summarize(runs.map(result => result[key]))])),
    ...Object.fromEntries(['open', 'tray'].map(state => [
      state, {
        ...Object.fromEntries(metrics.map(key => [key, summarize(runs.map(result => result[state][key]))])),
        rejectedIntervals: runs.reduce((total, result) => total + result[state].rejectedIntervals, 0),
      },
    ])),
  }, null, 2))
}
