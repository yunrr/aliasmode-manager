import { cpSync, lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installedStockRoot, verifyStock } from '../../../scripts/rust/stock-electron.mjs'

const project = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)))

function localDirectory(path) {
  if (!lstatSync(path).isDirectory() || relative(path, realpathSync(path)) !== '') throw new Error('expected directory')
  return path
}

try {
  if (process.platform !== 'win32' || process.arch !== 'x64' || process.argv.length !== 2) throw new Error('unsupported launch')
  const runtime = localDirectory(join(project, '.runtime'))
  const parent = localDirectory(join(runtime, 'm1-migration'))
  const run = localDirectory(process.cwd())
  if (relative(parent, dirname(run)) !== '' || !/^run-[a-zA-Z0-9]+$/.test(basename(run))) throw new Error('invalid run')
  let source = installedStockRoot()
  if (source === null) {
    source = join(localDirectory(join(runtime, 'T08')), 'electron-45.8.2-win32-x64')
    verifyStock(source)
  }
  const stock = join(run, 'electron')
  cpSync(source, stock, { recursive: true, errorOnExist: true, force: false })
  const distributionBytes = verifyStock(stock)
  process.stdout.write(JSON.stringify({ distributionBytes }))
} catch {
  process.exitCode = 1
}
