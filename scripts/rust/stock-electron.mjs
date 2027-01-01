import { createHash } from 'node:crypto'
import {
  closeSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync,
} from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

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

export function installedStockRoot() {
  const project = realpathSync(fileURLToPath(new URL('../../', import.meta.url)))
  const modules = localDirectory(join(project, 'node_modules'))
  const installedPackage = realpathSync(join(modules, 'electron'))
  const path = relative(modules, installedPackage)
  if (!path || isAbsolute(path) || path === '..' || path.startsWith('..' + sep)) throw new Error('escaped modules')
  const installed = join(localDirectory(installedPackage), 'dist')
  if (!lstatSync(installed, { throwIfNoEntry: false })) return null
  verifyStock(installed)
  return installed
}

export function verifyStock(root) {
  let bytes = 0
  for (const chunk of stockContents(root)) bytes += chunk.length
  return bytes
}

function* fileContents(path, info, hash) {
  const file = openSync(path, 'r')
  try {
    const opened = fstatSync(file)
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size) {
      throw new Error('stock file changed before reading')
    }

    let remaining = info.size
    while (remaining > 0) {
      const chunk = Buffer.allocUnsafe(Math.min(remaining, 64 * 1024))
      const count = readSync(file, chunk)
      if (count === 0) throw new Error('stock file truncated while reading')
      const contents = chunk.subarray(0, count)
      remaining -= count
      hash.update(contents)
      yield contents
    }
    if (readSync(file, Buffer.alloc(1)) !== 0) throw new Error('stock file grew while reading')
  } finally {
    closeSync(file)
  }
}

// Consume to completion to validate the exact file bytes emitted by this traversal.
export function* stockContents(root, entries) {
  localDirectory(root)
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
  function* visit(dir, parent) {
    for (const name of readdirSync(dir).sort()) {
      if (!/^[ -~]+$/.test(name) || /[<>:"/\\|?*]|[ .]$/.test(name)) throw new Error('unsafe stock name')
      const path = join(dir, name)
      const entryName = parent ? `${parent}/${name}` : name
      const info = localEntry(path)
      if (info.isDirectory()) {
        entries?.push([entryName, null])
        hash.update(JSON.stringify(['directory', entryName]) + '\n')
        yield* visit(path, entryName)
      } else {
        bytes += info.size
        if (bytes > 375_096_692) throw new Error('unapproved distribution')
        entries?.push([entryName, info.size])
        const fileHash = createHash('sha256')
        yield* fileContents(path, info, fileHash)
        hash.update(JSON.stringify(['file', entryName, fileHash.digest('hex')]) + '\n')
      }
    }
  }
  yield* visit(root, '')
  if (bytes !== 375_096_692 || hash.digest('hex') !== approved) throw new Error('unapproved distribution')
}
