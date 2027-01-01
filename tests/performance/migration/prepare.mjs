import { createHash } from 'node:crypto'
import { cpSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const project = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)))
const version = '45.8.2'
const approved = 'ebb796d619f77a8aea147caef01cde2f3dbcceb9b3deb7fee655afa9ca40d612'

function localEntry(path) {
  const entry = lstatSync(path)
  if (entry.isSymbolicLink() || relative(path, realpathSync(path)) !== '' ||
      !(entry.isDirectory() || entry.isFile())) throw new Error('unsafe entry')
  return entry
}

function localDirectory(path) {
  if (!localEntry(path).isDirectory()) throw new Error('expected directory')
  return path
}

function localFile(path) {
  if (!localEntry(path).isFile()) throw new Error('expected file')
  return path
}

function stockRoot(runtime) {
  const modules = localDirectory(join(project, 'node_modules'))
  const installedPackage = realpathSync(join(modules, 'electron'))
  const path = relative(modules, installedPackage)
  if (!path || isAbsolute(path) || path === '..' || path.startsWith('..' + sep)) throw new Error('escaped modules')
  const installed = join(installedPackage, 'dist')
  if (lstatSync(installed, { throwIfNoEntry: false })) return localDirectory(installed)
  return localDirectory(join(localDirectory(join(runtime, 'T08')), 'electron-' + version + '-win32-x64'))
}

function verifyStock(root) {
  const resources = localDirectory(join(root, 'resources'))
  localFile(join(resources, 'default_app.asar'))
  localFile(join(root, 'electron.exe'))
  if (readFileSync(localFile(join(root, 'version')), 'utf8').trim().replace(/^v/, '') !== version ||
      ['app', 'app.asar'].some(name => lstatSync(join(resources, name), { throwIfNoEntry: false }))) {
    throw new Error('unexpected distribution')
  }

  // Same complete distribution identity as tests/electron/run.mjs.
  const hash = createHash('sha256')
  let bytes = 0
  function visit(dir) {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name)
      const entryName = relative(root, path).replaceAll('\\', '/')
      const info = localEntry(path)
      if (info.isDirectory()) {
        hash.update(JSON.stringify(['directory', entryName]) + '\n')
        visit(path)
      } else {
        const file = readFileSync(path)
        bytes += file.length
        hash.update(JSON.stringify(['file', entryName, createHash('sha256').update(file).digest('hex')]) + '\n')
      }
    }
  }
  visit(root)
  if (hash.digest('hex') !== approved) throw new Error('unapproved distribution')
  return bytes
}

try {
  if (process.platform !== 'win32' || process.arch !== 'x64' || process.argv.length !== 2) throw new Error('unsupported launch')
  const runtime = localDirectory(join(project, '.runtime'))
  const parent = localDirectory(join(runtime, 'm1-migration'))
  const run = localDirectory(process.cwd())
  if (relative(parent, dirname(run)) !== '' || !/^run-[a-zA-Z0-9]+$/.test(basename(run))) throw new Error('invalid run')
  const source = stockRoot(runtime)
  const distributionBytes = verifyStock(source)
  const stock = join(run, 'electron')
  cpSync(source, stock, { recursive: true, errorOnExist: true, force: false })
  verifyStock(localDirectory(stock))
  process.stdout.write(JSON.stringify({ distributionBytes }))
} catch {
  process.exitCode = 1
}
