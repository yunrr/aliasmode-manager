import { createWriteStream, mkdtempDisposableSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import { installedStockRoot, stockContents } from './stock-electron.mjs'

async function embedStock(outDir) {
  const root = installedStockRoot()
  if (!root || !outDir || !isAbsolute(outDir)) throw new Error('missing stock or build output')

  const stockPath = relative(process.cwd(), root).replaceAll('\\', '/')
  if (!stockPath || isAbsolute(stockPath) || /[\r\n]/.test(stockPath)) throw new Error('unsafe build input')

  const staging = mkdtempDisposableSync(join(outDir, 'electron-'))
  const entries = []
  try {
    const archive = join(staging.path, 'stock.gz')
    const manifest = join(staging.path, 'stock.json')
    await pipeline(Readable.from(stockContents(root, entries), { objectMode: false }),
      createGzip(), createWriteStream(archive, { flags: 'wx' }))
    writeFileSync(manifest, JSON.stringify(entries), { flag: 'wx' })

    // Invalidate the previous pair before replacing the archive. Publish the manifest last.
    const outputManifest = join(outDir, 'stock.json')
    try {
      unlinkSync(outputManifest)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    renameSync(archive, join(outDir, 'stock.gz'))
    renameSync(manifest, outputManifest)
  } finally {
    staging.remove()
  }

  for (const path of [stockPath, ...entries.map(([name]) => `${stockPath}/${name}`)]) {
    console.log(`cargo:rerun-if-changed=${path}`)
  }
}

try {
  await embedStock(process.env.OUT_DIR)
} catch {
  console.error('ELECTRON_STOCK_EMBED_FAILED')
  process.exitCode = 1
}
