import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempDisposableSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { installedStockRoot, verifyStock } from '../../../scripts/rust/stock-electron.mjs'

const stockModule = new URL('../../../scripts/rust/stock-electron.mjs', import.meta.url)
const fixtureBase = fileURLToPath(new URL('../../../.runtime/rust-full/stock-tests/', import.meta.url))

function stockFixture() {
  mkdirSync(fixtureBase, { recursive: true })
  return mkdtempDisposableSync(join(fixtureBase, 'stock-'))
}

test('stock locator imports without an installation and only falls back for missing dist', async () => {
  const fixture = stockFixture()
  try {
    const scripts = join(fixture.path, 'scripts', 'rust')
    const entry = join(scripts, 'stock-electron.mjs')
    mkdirSync(scripts, { recursive: true })
    copyFileSync(stockModule, entry)

    const stock = await import(pathToFileURL(entry).href)
    assert.throws(() => stock.installedStockRoot(), { code: 'ENOENT' })
    const installed = join(fixture.path, 'node_modules', 'electron')
    mkdirSync(installed, { recursive: true })
    assert.equal(stock.installedStockRoot(), null)
    writeFileSync(join(installed, 'dist'), '')
    assert.throws(() => stock.installedStockRoot(), /expected directory/)
  } finally {
    fixture.remove()
  }
})

test('stock verifier rejects matching versions with altered files or app overrides', () => {
  const fixture = stockFixture()
  try {
    const resources = join(fixture.path, 'resources')
    mkdirSync(resources)
    writeFileSync(join(resources, 'default_app.asar'), 'placeholder')
    writeFileSync(join(fixture.path, 'electron.exe'), 'placeholder')
    writeFileSync(join(fixture.path, 'version'), 'v45.8.2\n')
    assert.throws(() => verifyStock(fixture.path), /unapproved distribution/)
    writeFileSync(join(resources, 'app.asar'), 'placeholder')
    assert.throws(() => verifyStock(fixture.path), /unexpected distribution/)
  } finally {
    fixture.remove()
  }
})

test('pinned Windows x64 Electron resolves to the canonical stock directory and byte count', {
  skip: process.platform !== 'win32' || process.arch !== 'x64',
}, () => {
  const root = installedStockRoot()
  assert.ok(root && isAbsolute(root))
  const installed = fileURLToPath(new URL('../../../node_modules/electron/dist', import.meta.url))
  assert.equal(root, realpathSync(installed))
  assert.equal(verifyStock(root), 375_096_692)
})
