/* global Buffer, __dirname, process, require */
/* eslint @typescript-eslint/no-require-imports: "off" -- Electron sets isolated paths synchronously before ready. */
'use strict'

const { app, safeStorage } = require('electron')
const { fstatSync, lstatSync, readFileSync, readSync, realpathSync, writeFileSync, writeSync } = require('node:fs')
const { basename, dirname, join, relative } = require('node:path')
const { isatty } = require('node:tty')
const { isDeepStrictEqual } = require('node:util')

const project = realpathSync(join(__dirname, '../..'))

function localDirectory(path) {
  const info = lstatSync(path)
  if (!info.isDirectory() || info.isSymbolicLink() || relative(path, realpathSync(path)) !== '') {
    throw new Error('unexpected directory')
  }
  return path
}

const failure = Object.freeze({ read: 21, decrypt: 22, schema: 23, setup: 25, paths: 26, unavailable: 27, fixture: 28, seed: 29, stdio: 30 })
const crypto = {
  isAsyncEncryptionAvailable: () => safeStorage.isAsyncEncryptionAvailable(),
  encryptStringAsync: value => safeStorage.encryptStringAsync(value),
  decryptStringAsync: bytes => safeStorage.decryptStringAsync(Buffer.from(bytes)),
}

async function readRecord(directory, record) {
  const path = join(directory, record.name)
  let info
  try {
    info = lstatSync(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return record.schema.parse(record.initial)
    throw failure.read
  }

  let bytes
  try {
    if (!info.isFile() || info.isSymbolicLink() || info.size > 128 * 1024 || relative(path, realpathSync(path)) !== '') {
      throw failure.read
    }
    bytes = readFileSync(path)
  } catch {
    throw failure.read
  }

  let plaintext
  try {
    // Keep the source read-only even when Electron recommends re-encryption.
    plaintext = (await crypto.decryptStringAsync(bytes)).result
  } catch {
    throw failure.decrypt
  }
  try {
    const value = record.schema.parse(JSON.parse(plaintext))
    if (!isDeepStrictEqual(value, record.value)) throw failure.schema
    return value
  } catch {
    throw failure.schema
  }
}

async function run() {
  let root
  let profile
  try {
    const runtime = localDirectory(join(localDirectory(join(project, '.runtime')), 'm1-migration'))
    root = localDirectory(process.cwd())
    if (relative(runtime, dirname(root)) !== '' || !/^run-[a-zA-Z0-9]+$/.test(basename(root))) throw failure.paths
    profile = localDirectory(join(root, 'user-data'))
    for (const name of ['userData', 'sessionData', 'logs', 'crashDumps']) {
      app.setPath(name, name === 'userData' ? profile : localDirectory(join(root, name)))
    }
  } catch {
    throw failure.paths
  }
  app.disableHardwareAcceleration()
  await app.whenReady()
  if (relative(profile, app.getPath('userData')) !== '' || !await crypto.isAsyncEncryptionAvailable()) {
    throw failure.unavailable
  }

  // Rust supplies pipes. Reject explicit file redirects and terminals before exporting.
  if ([0, 1].some(fd => isatty(fd) || fstatSync(fd).isFile())) throw failure.stdio
  const frame = Buffer.alloc(8)
  let length = 0
  while (length < frame.length) {
    const count = readSync(0, frame, length, frame.length - length, null)
    if (!count) break
    length += count
  }
  const request = frame.toString('ascii', 0, length)
  if (request !== 'seed\n' && request !== 'export\n') throw failure.setup

  let fixture
  try {
    fixture = require('./migration/fixture.cjs')
  } catch {
    throw failure.fixture
  }
  const { AtomicEncryptedStore, records } = fixture
  if (request === 'seed\n') {
    try {
      for (const { name, schema, value } of records) {
        const path = join(profile, name)
        if (lstatSync(path, { throwIfNoEntry: false })) throw failure.seed
        await new AtomicEncryptedStore(path, schema, crypto).save(value)
      }
    } catch {
      throw failure.seed
    }
    const [state] = records
    const rejected = localDirectory(join(root, 'rejected'))
    const invalid = [
      ['unknown-version.bin', JSON.stringify({ ...state.value, schemaVersion: 3 })],
      ['dangling-binding.bin', JSON.stringify({ ...state.value, nodes: [] })],
      ['malformed-json.bin', '{'],
    ]
    for (const [name, json] of invalid) {
      writeFileSync(join(rejected, name), await crypto.encryptStringAsync(json), { flag: 'wx' })
    }
    return Object.fromEntries(records.map(({ field, value }) => [field, value]))
  }

  const result = {}
  for (const record of records) result[record.field] = await readRecord(profile, record)
  return result
}

run().then(value => {
  const message = Buffer.from(JSON.stringify(value))
  for (let offset = 0; offset < message.length;) {
    const written = writeSync(1, message, offset, message.length - offset)
    if (written === 0) throw failure.setup
    offset += written
  }
  app.exit(0)
}).catch(error => app.exit(Object.values(failure).includes(error) ? error : failure.setup))
