/* global URL, __dirname, module, require */
/* eslint @typescript-eslint/no-require-imports: "off" -- Load the fixture while the synchronous TypeScript hooks are registered. */
'use strict'

const { readFileSync } = require('node:fs')
const { registerHooks } = require('node:module')
const { resolve } = require('node:path')
const { pathToFileURL } = require('node:url')
const ts = require('typescript')

const source = pathToFileURL(resolve(__dirname, '../../../src')).href + '/'
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(source) && specifier.startsWith('.') && specifier.endsWith('.js')) {
      specifier = specifier.slice(0, -3) + '.ts'
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (!url.startsWith(source) || !url.endsWith('.ts')) return nextLoad(url, context)
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    })
    return { format: 'module', shortCircuit: true, source: outputText }
  },
})

const { AppStateSchema, createInitialAppState } = require('../../../src/shared/state.ts')
const { StandalonePreferencesSchema } = require('../../../src/main/standalone/preferences.ts')
const { AtomicEncryptedStore } = require('../../../src/main/storage/atomic-encrypted-store.ts')
const { SUBSCRIPTIONS_STATE_FILENAME } = require('../../../src/main/storage/state-repository.ts')
hooks.deregister()

const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const state = AppStateSchema.parse({
  schemaVersion: 2,
  revision: 37,
  sources: [2, 1].map(n => ({
    id: id(n),
    subscriptionName: '示例订阅 ' + n,
    url: 'https://example.invalid/list?token=fixture-m1-' + n,
    lastReadAt: '2026-01-02T03:04:05.000Z',
    groups: [{ name: '入口', type: 'select', proxies: ['节点 ' + (10 + n)] }],
    skippedCount: n,
    usage: { upload: n, download: 3 * n, total: 1000 },
    autoUpdateMinutes: 15 * n,
  })),
  nodes: [11, 12].map(n => ({
    id: id(n),
    sourceId: id(n - 10),
    name: '节点 ' + n,
    sourceStatus: n === 11 ? 'missing' : 'present',
    rawMapping: {
      name: '节点 ' + n, type: 'ss', server: 'example.invalid', port: 443,
      cipher: 'aes-128-gcm', password: 'fixture-m1-node-' + n,
      nested: { flags: [true, null, 2] },
    },
  })),
  portBindings: [
    { id: id(21), port: 10809, label: '备用', description: '保留的绑定', group: '工作', nodeId: id(12) },
    { id: id(22), port: 10808, label: '原节点', description: '', group: '工作', nodeId: id(11) },
    { id: id(23), port: 10810, label: '待选', nodeId: null },
  ],
  subscriptionRoute: { mode: 'node', nodeId: id(99) },
  pingUrl: 'https://example.com/generate_204',
  pingTargetId: id(42),
})
const preferences = StandalonePreferencesSchema.parse({
  core: { path: 'Z:\\M1 synthetic\\fixture.exe', sha256: 'ab'.repeat(32) },
  closeToTray: true,
})

module.exports = {
  AtomicEncryptedStore,
  records: [
    { field: 'state', name: SUBSCRIPTIONS_STATE_FILENAME, schema: AppStateSchema, value: state, initial: createInitialAppState() },
    { field: 'preferences', name: 'standalone-v1.bin', schema: StandalonePreferencesSchema,
      value: preferences, initial: { core: null, closeToTray: false } },
  ],
}
