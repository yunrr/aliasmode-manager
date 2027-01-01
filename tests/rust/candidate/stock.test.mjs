import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync, createReadStream, mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, realpathSync,
  rmdirSync, statSync, writeFileSync,
} from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { pipeline } from 'node:stream/promises'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createGunzip, createInflateRaw } from 'node:zlib'
import { installedStockRoot, verifyStock } from '../../../scripts/rust/stock-electron.mjs'

const stockModule = new URL('../../../scripts/rust/stock-electron.mjs', import.meta.url)
const embedScript = new URL('../../../scripts/rust/embed-electron.mjs', import.meta.url)
const manager = fileURLToPath(new URL('../../../src-tauri/manager/', import.meta.url))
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

function runEmbed(script, outDir) {
  return spawnSync(process.execPath, [script], {
    cwd: manager,
    env: { ...process.env, OUT_DIR: outDir },
    encoding: 'utf8',
    timeout: 120_000,
  })
}

function assertEmbedFailed(result) {
  assert.ifError(result.error)
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /^ELECTRON_STOCK_EMBED_FAILED\r?\n$/)
}

test('embedding rejects altered stock with a redacted error and publishes no outputs', () => {
  const fixture = stockFixture()
  try {
    const scripts = join(fixture.path, 'scripts', 'rust')
    const script = join(scripts, 'embed-electron.mjs')
    const resources = join(fixture.path, 'node_modules', 'electron', 'dist', 'resources')
    const out = join(fixture.path, 'out')
    mkdirSync(scripts, { recursive: true })
    mkdirSync(resources, { recursive: true })
    mkdirSync(out)
    copyFileSync(stockModule, join(scripts, 'stock-electron.mjs'))
    copyFileSync(embedScript, script)
    writeFileSync(join(resources, 'default_app.asar'), 'placeholder')
    writeFileSync(join(resources, '..', 'electron.exe'), 'placeholder')
    writeFileSync(join(resources, '..', 'version'), 'v45.8.2\n')
    assertEmbedFailed(runEmbed(script, out))
    assert.deepEqual(readdirSync(out), [])
  } finally {
    fixture.remove()
  }
})

function* stockEntries(root) {
  for (const name of readdirSync(root).sort()) {
    const path = join(root, name)
    const entry = statSync(path)
    if (entry.isDirectory()) {
      yield [name, null]
      for (const [child, size] of stockEntries(path)) yield [`${name}/${child}`, size]
    } else {
      yield [name, entry.size]
    }
  }
}

async function digest(source) {
  const hash = createHash('sha256')
  let size = 0
  for await (const chunk of source) {
    size += chunk.length
    hash.update(chunk)
  }
  return { size, hash: hash.digest('hex') }
}

test('Windows x64 stock embeds a complete ordered single gzip after a failed publication', {
  skip: process.platform !== 'win32' || process.arch !== 'x64',
}, async () => {
  const root = installedStockRoot()
  assert.ok(root && isAbsolute(root))
  const installed = fileURLToPath(new URL('../../../node_modules/electron/dist', import.meta.url))
  assert.equal(root, realpathSync(installed))
  assert.equal(verifyStock(root), 375_096_692)

  const fixture = stockFixture()
  try {
    const archive = join(fixture.path, 'stock.gz')
    const manifest = join(fixture.path, 'stock.json')
    mkdirSync(archive)
    writeFileSync(manifest, '[]')
    assertEmbedFailed(runEmbed(fileURLToPath(embedScript), fixture.path))
    assert.deepEqual(readdirSync(fixture.path), ['stock.gz'])

    rmdirSync(archive)
    const result = runEmbed(fileURLToPath(embedScript), fixture.path)
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, '')
    assert.deepEqual(readdirSync(fixture.path).sort(), ['stock.gz', 'stock.json'])

    const expected = Array.from(stockEntries(root))
    assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')), expected)
    const stockPath = relative(manager, root).replaceAll('\\', '/')
    assert.deepEqual(result.stdout.trimEnd().split(/\r?\n/), [
      `cargo:rerun-if-changed=${stockPath}`,
      ...expected.map(([path]) => `cargo:rerun-if-changed=${stockPath}/${path}`),
    ])

    async function* expectedContents() {
      for (const [path, size] of expected) {
        if (size !== null) yield* createReadStream(join(root, path))
      }
    }
    const decoded = await pipeline(createReadStream(archive), createGunzip(), digest)
    assert.deepEqual(decoded, await digest(expectedContents()))
    assert.equal(decoded.size, 375_096_692)

    // Node's default gzip header is 10 bytes. Raw inflate stops after the first member's DEFLATE data.
    const deflate = createInflateRaw()
    await pipeline(createReadStream(archive, { start: 10 }), deflate, async source => {
      for await (const chunk of source) assert.ok(chunk.length > 0)
    })
    assert.equal(statSync(archive).size, 10 + deflate.bytesWritten + 8)
  } finally {
    fixture.remove()
  }
})
