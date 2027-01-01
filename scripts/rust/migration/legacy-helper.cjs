/* global Buffer, process, require */
/* eslint @typescript-eslint/no-require-imports: "off" -- Embedded Electron main process entry. */
'use strict'

const { app, safeStorage } = require('electron')
const { fstatSync, readFileSync, readSync, writeSync } = require('node:fs')
const { basename, join, relative } = require('node:path')
const { isatty } = require('node:tty')

const recordLimits = [['subscriptions-v2.bin', 512 * 1024 * 1024], ['standalone-v1.bin', 256 * 1024]]

function writeAll(bytes) {
  for (let offset = 0; offset < bytes.length;) {
    const wrote = writeSync(1, bytes, offset, bytes.length - offset, null)
    if (wrote === 0) throw 24
    offset += wrote
  }
}

async function inspect(name, limit, profile) {
  let ciphertext
  try {
    ciphertext = readFileSync(join(profile, name))
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw 21
  }
  if (ciphertext.length === 0 || ciphertext.length > limit) throw 21
  let cleartext
  try {
    // The Electron API owns legacy format and key handling. Never honor shouldReEncrypt.
    cleartext = (await safeStorage.decryptStringAsync(ciphertext)).result
  } catch {
    throw 22
  }
  if (typeof cleartext !== 'string' || !cleartext.length || Buffer.byteLength(cleartext) > limit) throw 23
  return Buffer.from(cleartext, 'utf8')
}

async function run() {
  // Accept only the parent's fixed request on its private pipes. The app has no CLI export mode.
  if ([0, 1].some(fd => isatty(fd) || fstatSync(fd).isFile())) throw 24
  const request = Buffer.alloc(15)
  let length = 0
  while (length < request.length) {
    const count = readSync(0, request, length, request.length - length, null)
    if (!count) break
    length += count
  }
  if (request.toString('ascii', 0, length) !== 'AM-LEGACY-V1\n') throw 24

  const root = process.cwd()
  if (!/^aliasmode-import-[a-zA-Z0-9]+$/.test(basename(root))) throw 24
  const profile = join(root, 'profile')
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  app.setPath('logs', join(root, 'logs'))
  app.setPath('crashDumps', join(root, 'crashes'))
  app.on('session-created', session => {
    session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (_request, reply) => reply({ cancel: true }))
  })
  app.disableHardwareAcceleration()
  await app.whenReady()
  if (['userData', 'sessionData'].some(key => relative(profile, app.getPath(key)) !== '')) throw 24
  if (!await safeStorage.isAsyncEncryptionAvailable()) throw 25

  writeAll(Buffer.from('AM-LEGACY-REPLY-V1\n', 'ascii'))
  const header = Buffer.alloc(4)
  for (const [name, limit] of recordLimits) {
    const cleartext = await inspect(name, limit, profile)
    try {
      header.writeUInt32LE(cleartext?.length ?? 0)
      writeAll(header)
      if (cleartext) writeAll(cleartext)
    } finally {
      cleartext?.fill(0)
    }
  }
}

run().then(() => app.exit(0)).catch(error => {
  app.exit(typeof error === 'number' && error >= 21 && error <= 25 ? error : 24)
})
