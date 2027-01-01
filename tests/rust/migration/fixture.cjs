/* global Buffer, process, require */
/* eslint @typescript-eslint/no-require-imports: "off" -- Test-only Electron main process entry. */
'use strict'

const { app, safeStorage } = require('electron')
const { createHash } = require('node:crypto')
const { fstatSync, readSync, writeFileSync, writeSync } = require('node:fs')
const { join, relative } = require('node:path')
const { isatty } = require('node:tty')
const { isDeepStrictEqual } = require('node:util')

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  }
  return value
}

async function test() {
  if ([0, 1].some(fd => isatty(fd) || fstatSync(fd).isFile())) throw new Error()
  const request = Buffer.alloc(15)
  let length = 0
  while (length < request.length) {
    const count = readSync(0, request, length, request.length - length, null)
    if (!count) break
    length += count
  }
  if (request.toString('ascii', 0, length) !== 'AM-LEGACY-V1\n') throw new Error()

  const root = process.cwd()
  const profile = join(root, 'roaming', 'aliasmode-manager')
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  app.setPath('logs', join(root, 'logs'))
  app.setPath('crashDumps', join(root, 'crashes'))
  app.disableHardwareAcceleration()
  await app.whenReady()
  if (['userData', 'sessionData'].some(key => relative(profile, app.getPath(key)) !== '')) throw new Error()
  const { AtomicEncryptedStore, records } = require(process.env.ALIASMODE_SYNTHETIC_ORACLE)
  const crypto = {
    isAsyncEncryptionAvailable: () => safeStorage.isAsyncEncryptionAvailable(),
    encryptStringAsync: value => safeStorage.encryptStringAsync(value),
    decryptStringAsync: bytes => safeStorage.decryptStringAsync(Buffer.from(bytes)),
  }
  const mode = process.env.ALIASMODE_SYNTHETIC_MODE
  if (mode === 'seed') {
    for (const record of records) {
      await new AtomicEncryptedStore(join(profile, record.name), record.schema, crypto).save(record.value)
    }
    const [state, preferences] = records
    const badState = { ...state.value, nodes: [] }
    const badPreferences = { ...preferences.value, closeToTray: 'invalid' }
    for (const [filename, value] of [['bad-state.bin', badState], ['bad-preferences.bin', badPreferences]]) {
      writeFileSync(join(root, filename), await crypto.encryptStringAsync(JSON.stringify(value)), { flag: 'wx' })
    }
  } else if (mode === 'rollback') {
    for (const record of records) {
      const loaded = await new AtomicEncryptedStore(join(profile, record.name), record.schema, crypto).load()
      if (!isDeepStrictEqual(loaded, record.value)) throw new Error()
    }
  } else {
    throw new Error()
  }
  const value = canonical(Object.fromEntries(records.map(record => [record.field, record.value])))
  const digest = createHash('sha256').update(JSON.stringify(value)).digest()
  const response = Buffer.concat([Buffer.from('AM-LEGACY-REPLY-V1\n', 'ascii'), digest])
  if (writeSync(1, response) !== response.length) throw new Error()
}

test().then(() => app.quit()).catch(() => app.exit(24))
