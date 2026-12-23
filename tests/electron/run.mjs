import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const here = dirname(fileURLToPath(import.meta.url))
const project = realpathSync(join(here, '../..'))
const out = join(project, 'out')
const electronVersion = '45.8.2'
const steps = [
  'start security instance and verify sandboxed preload', 'skip content without breaking IPC', 'trusted document rejects navigation and popups',
  'close security instance', 'start and verify sandboxed preload', 'independent defaults have no startup effects',
  'create and edit a draft', 'invalid subscription is write-only and has no external effect', 'close first instance',
  'verify encrypted state file', 'restart and read persisted draft', 'restarts without subscription updates or core startup',
  'reject duplicate through real IPC', 'reject malformed requests before external effects', 'close restarted instance',
]

const navigationStep = 'trusted document rejects navigation and popups'
const navigationSubsteps = [
  'navigation.create-link', 'navigation.click-link', 'navigation.wait', 'navigation.assert-document',
  'popup.open', 'popup.wait', 'popup.assert-window-count', 'navigation-popup.assert-state', 'navigation-popup.assert-isolation',
]

function fixedStepDiagnostics(result, stepName, substepNames) {
  // Project only constants, never reporter titles, error text or arbitrary error fields.
  const diagnostic = {
    step: stepName, status: 'unavailable',
    substeps: Object.fromEntries(substepNames.map(name => [name, 'unavailable'])),
    failure: { status: 'unavailable', substep: 'unavailable', errorCategory: 'unavailable' },
  }
  if (!Array.isArray(result?.steps)) return diagnostic
  const parents = result.steps.filter(step => step?.title === stepName)
  if (parents.length !== 1) {
    diagnostic.status = parents.length ? 'ambiguous' : 'not_run'
    diagnostic.failure.status = parents.length ? 'ambiguous' : 'unavailable'
    return diagnostic
  }
  const parent = parents[0]
  if (!Array.isArray(parent.steps)) return diagnostic
  const children = parent.steps
  // Validate every direct entry before projecting: filtering by title would hide unknown entries.
  // The fixed direct children are leaf test.step entries; only their parent may contain nested steps.
  const malformed = [parent, ...children].some(step => !step || typeof step !== 'object' || Array.isArray(step) ||
    !Number.isFinite(step.duration) ||
    (step.steps !== undefined && (!Array.isArray(step.steps) || (step !== parent && step.steps.length !== 0))) ||
    (step.error !== undefined && (!step.error || typeof step.error !== 'object' || Array.isArray(step.error))))
  if (malformed || children.length > substepNames.length || children.some((step, index) =>
    step.title !== substepNames[index] || (index < children.length - 1 && step.error))) {
    diagnostic.status = 'ambiguous'
    diagnostic.failure.status = 'ambiguous'
    return diagnostic
  }
  const failed = children.length > 0 && children[children.length - 1].error !== undefined
  const complete = children.length === substepNames.length
  if ((!parent.error && failed) || (parent.error && complete && !failed)) {
    diagnostic.status = 'ambiguous'
    diagnostic.failure.status = 'ambiguous'
    return diagnostic
  }
  diagnostic.status = parent.error ? 'failed' : complete ? 'passed' : 'unavailable'
  for (const [index, name] of substepNames.entries()) {
    diagnostic.substeps[name] = index >= children.length ? 'not_run' : children[index].error ? 'failed' : 'passed'
  }
  if (parent.error && failed) {
    diagnostic.failure.status = 'identified'
    diagnostic.failure.substep = substepNames[children.length - 1]
  } else if (!parent.error && complete) {
    diagnostic.failure.status = 'none'
  }
  // JSON reporter errors have no required structured category; do not classify their message/stack.
  return diagnostic
}

function requireLocal(path, kind) {
  const stat = lstatSync(path)
  if (stat.isSymbolicLink() || relative(path, realpathSync(path)) !== '' || !stat[kind]()) throw new Error('unsafe path')
}

function* files(root, dir = root) {
  requireLocal(dir, 'isDirectory')
  for (const name of readdirSync(dir).sort()) {
    const file = join(dir, name)
    if (lstatSync(file).isDirectory()) yield* files(root, file)
    else {
      requireLocal(file, 'isFile')
      yield relative(root, file).replaceAll('\\', '/')
    }
  }
}

function outHash(root) {
  const hash = createHash('sha256')
  const paths = [...files(root)]
  for (const required of ['main/index.js', 'preload/index.cjs', 'renderer/index.html']) {
    if (!paths.includes(required)) throw new Error('incomplete out')
  }
  for (const name of paths) hash.update(`${name}\0${createHash('sha256').update(readFileSync(join(root, name))).digest('hex')}\n`)
  return hash.digest('hex')
}

function localDirectory(path) {
  try { mkdirSync(path) } catch (error) { if (error.code !== 'EEXIST') throw error }
  requireLocal(path, 'isDirectory')
  return path
}

function noEntry(path) {
  if (lstatSync(path, { throwIfNoEntry: false })) throw new Error('unexpected application in Electron distribution')
}

function validateStockDist(dist) {
  requireLocal(dist, 'isDirectory')
  for (const name of ['version', 'electron.exe', 'resources/default_app.asar']) requireLocal(join(dist, name), 'isFile')
  if (readFileSync(join(dist, 'version'), 'utf8').trim().replace(/^v/, '') !== electronVersion) throw new Error('wrong Electron version')
  noEntry(join(dist, 'resources/app'))
  noEntry(join(dist, 'resources/app.asar'))
  // Traverse before copying; reject linked files, junctions, or special devices anywhere in the stock tree.
  for (const path of files(dist)) void path
  return dist
}

function electronDistributionHash(dist, stagedApp) {
  requireLocal(dist, 'isDirectory')
  if (stagedApp) {
    if (stagedApp.path !== join(dist, 'resources', 'app')) throw new Error('invalid runtime exclusion')
    requireLocal(stagedApp.path, 'isDirectory')
    const stat = lstatSync(stagedApp.path, { bigint: true })
    if (stat.dev !== stagedApp.dev || stat.ino !== stagedApp.ino) throw new Error('runtime exclusion changed')
  }
  const hash = createHash('sha256')
  function visit(dir, excluded = false) {
    requireLocal(dir, 'isDirectory')
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      const entry = relative(dist, path).replaceAll('\\', '/')
      const skip = excluded || path === stagedApp?.path
      if (lstatSync(path).isDirectory()) {
        requireLocal(path, 'isDirectory')
        if (!skip) hash.update(`${JSON.stringify(['directory', entry])}\n`)
        visit(path, skip)
      } else {
        requireLocal(path, 'isFile')
        if (!skip) hash.update(`${JSON.stringify(['file', entry, createHash('sha256').update(readFileSync(path)).digest('hex')])}\n`)
      }
    }
  }
  // Excluded app contents are still traversed to reject links and special entries.
  visit(dist)
  return hash.digest('hex')
}

function findStockDist(runtime) {
  // Never import electron/index.js: a missing npm binary makes it auto-download.
  const installed = join(realpathSync(join(project, 'node_modules/electron')), 'dist')
  const rel = relative(join(project, 'node_modules'), installed)
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) throw new Error('dependency path escapes project')
  if (lstatSync(installed, { throwIfNoEntry: false })) return validateStockDist(installed)
  return validateStockDist(join(runtime, 'electron-45.8.2-win32-x64'))
}

async function run() {
  let phase = 'OUT_INVALID'
  try {
    const digest = outHash(out)
    if (process.argv.slice(2).join(' ') === '--print-out-sha256') { console.log(digest); return }
    phase = 'APPROVAL_REQUIRED'
    if (process.argv.length !== 2 || process.env.T08_APPROVED_OUT_SHA256 !== digest) throw new Error('unapproved out')
    phase = 'UNSAFE_HOST_OR_RUNTIME_PATH'
    // Playwright 1.58.2 launches Electron through a Windows shell internally.
    if (process.platform !== 'win32' || process.arch !== 'x64' || !/^[a-z]:[\\/]/i.test(project) || /[%!"&|<>^\r\n]/.test(project)) throw new Error('unsupported host')
    const runtime = localDirectory(join(localDirectory(join(project, '.runtime')), 'T08'))
    phase = 'STOCK_ELECTRON_MISSING_OR_INVALID'
    const dist = findStockDist(runtime)
    const electronDistributionSha256 = electronDistributionHash(dist)
    phase = 'STOCK_ELECTRON_APPROVAL_REQUIRED'
    if (process.env.T08_APPROVED_ELECTRON_DISTRIBUTION_SHA256 !== electronDistributionSha256) throw new Error('unapproved runtime')
    phase = 'STAGING_FAILED'
    const root = mkdtempSync(join(runtime, 'run-'))
    const electronRoot = join(root, 'electron')
    if (electronDistributionHash(dist) !== electronDistributionSha256) throw new Error('approved runtime changed')
    cpSync(dist, electronRoot, { recursive: true, errorOnExist: true, force: false })
    if (electronDistributionHash(electronRoot) !== electronDistributionSha256 || electronDistributionHash(dist) !== electronDistributionSha256) throw new Error('runtime copy differs')
    const app = join(electronRoot, 'resources', 'app')
    mkdirSync(app)
    const { dev, ino } = lstatSync(app, { bigint: true })
    const stagedApp = { path: app, dev, ino }
    cpSync(out, join(app, 'out'), { recursive: true, errorOnExist: true, force: false })
    if (outHash(join(app, 'out')) !== digest || outHash(out) !== digest) throw new Error('copy differs')
    const appName = `aliasmode-manager-t08-${root.slice(-6).toLowerCase()}`
    writeFileSync(join(app, 'package.json'), JSON.stringify({ name: appName, private: true, type: 'module', main: 'bootstrap.cjs' }), { flag: 'wx' })
    writeFileSync(join(app, 'bootstrap.cjs'), readFileSync(join(here, 'bootstrap.cjs')), { flag: 'wx' })
    for (const dir of ['user-data', 'session-data', 'logs', 'crashes', 'tmp', 'pw-cache', 'node-cache', 'home', 'roaming', 'local-app-data']) mkdirSync(join(root, dir))
    const windows = process.env.SystemRoot
    if (!windows || !/^[a-z]:[\\/]/i.test(windows)) throw new Error('missing SystemRoot')
    const system32 = join(windows, 'System32')
    const temp = join(root, 'tmp')
    const env = {
      SystemRoot: windows, WINDIR: windows, ComSpec: join(system32, 'cmd.exe'), PATH: system32,
      APPDATA: join(root, 'roaming'), LOCALAPPDATA: join(root, 'local-app-data'), USERPROFILE: join(root, 'home'),
      TMP: temp, TEMP: temp, TMPDIR: temp,
      PWTEST_CACHE_DIR: join(root, 'pw-cache'), NODE_COMPILE_CACHE: join(root, 'node-cache'),
      T08_RUN_ROOT: root,
    }
    if (electronDistributionHash(electronRoot, stagedApp) !== electronDistributionSha256 || electronDistributionHash(dist) !== electronDistributionSha256) throw new Error('staged runtime changed')
    phase = 'PLAYWRIGHT_FAILED'
    const play = await promisify(execFile)(process.execPath, [
      'node_modules/@playwright/test/cli.js', 'test', '--config', 'tests/electron/playwright.config.ts',
    ], { cwd: project, env, windowsHide: true }).then(
      result => ({ completed: true, stdout: result.stdout }),
      error => ({ completed: false, stdout: error.stdout }),
    )
    // JSON stays in memory: launch errors can include native paths, argv and debug endpoints.
    const report = JSON.parse(play.stdout)
    const result = report.suites?.[0]?.specs?.[0]?.tests?.[0]?.results?.[0]
    const reported = Array.isArray(result?.steps) ? result.steps : []
    const stepResults = Object.fromEntries(steps.map(name => {
      const matches = reported.filter(step => step?.title === name)
      const [item] = matches
      return [name, matches.length !== 1 ? item ? 'ambiguous' : 'not_run' :
        item.error !== undefined ? 'failed' : Number.isFinite(item.duration) ? 'passed' : 'ambiguous']
    }))
    const diagnostics = fixedStepDiagnostics(result, navigationStep, navigationSubsteps)
    const exactOrder = reported.length === steps.length && steps.every((name, index) => reported[index]?.title === name)
    const pass = play.completed && report.stats?.expected === 1 && result?.status === 'passed' && exactOrder &&
      Object.values(stepResults).every(value => value === 'passed') && diagnostics.status === 'passed'
    phase = 'POST_RUN_IDENTITY_MISMATCH'
    if (outHash(out) !== digest || outHash(join(app, 'out')) !== digest || electronDistributionHash(electronRoot, stagedApp) !== electronDistributionSha256 || electronDistributionHash(dist) !== electronDistributionSha256) throw new Error('tested identity changed')
    const evidence = {
      result: pass ? 'passed' : 'failed', outSha256: digest, electronDistributionSha256, copiedOutMatched: true,
      postRunIdentityMatched: true, postRunDistributionIdentityMatched: true, mainEffects: 'test-boundary-denied', realNetworkAndCore: 'not_tested',
      steps: stepResults, diagnostics,
    }
    writeFileSync(join(root, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`, { flag: 'wx' })
    console.log(JSON.stringify(evidence))
    if (!pass) process.exitCode = 1
  } catch {
    console.error(`T08 ${phase}`)
    process.exitCode = 1
  }
}

await run()
