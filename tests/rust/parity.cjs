/* global Buffer, URL, __dirname, process, require */
/* eslint @typescript-eslint/no-require-imports: "off" -- Load TypeScript while the synchronous hooks are registered. */
'use strict'

const { fstatSync, readFileSync, readSync } = require('node:fs')
const { registerHooks } = require('node:module')
const { resolve } = require('node:path')
const { isatty } = require('node:tty')
const { pathToFileURL } = require('node:url')
const { isDeepStrictEqual } = require('node:util')

function request() {
  // Windows anonymous pipes can report no file type. Reject terminals/devices and file redirects.
  if (process.argv.length !== 2 || [0, 1].some(fd => {
    const info = fstatSync(fd)
    return isatty(fd) || info.isFile() || info.isCharacterDevice() || info.isDirectory()
  })) return undefined

  const frame = Buffer.alloc(32)
  let length = 0
  while (length < frame.length) {
    const count = readSync(0, frame, length, frame.length - length, null)
    if (!count) break
    length += count
  }
  return frame.toString('utf8', 0, length)
}

function withTypeScript(run) {
  const ts = require('typescript')
  const roots = ['../../src', '../integration/performance'].map(path => pathToFileURL(resolve(__dirname, path)).href + '/')
  const isLocal = url => roots.some(root => url?.startsWith(root))
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (isLocal(context.parentURL) && specifier.startsWith('.') && specifier.endsWith('.js')) {
        specifier = specifier.slice(0, -3) + '.ts'
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (!isLocal(url) || !url.endsWith('.ts')) return nextLoad(url, context)
      const { outputText } = ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      })
      return { format: 'module', shortCircuit: true, source: outputText }
    },
  })
  try {
    return run()
  } finally {
    hooks.deregister()
  }
}

function stateCases() {
  const { AppStateSchema, createInitialAppState } = require('../../src/shared/state.ts')
  const { ManagerStateDtoSchema } = require('../../src/shared/contracts.ts')
  const { compileStandalone } = require('../../src/main/standalone/compiler.ts')
  const { toManagerStateDto } = require('../../src/main/bindings/state-dto.ts')
  const { createSmallState, createMixedState, createNearLimitState, createDamagedState } = require('../integration/performance/fixtures.ts')

  const mismatchedMapping = createSmallState()
  mismatchedMapping.nodes[0].rawMapping.name = 'Different synthetic name'
  const missingNullable = createSmallState()
  delete missingNullable.portBindings[1].nodeId
  const explicitNull = { ...createSmallState(), pingUrl: null }
  const forbiddenKey = createSmallState()
  forbiddenKey.nodes[0].rawMapping.constructor = 'Synthetic forbidden key'

  return [
    ['empty', createInitialAppState()],
    ['small', createSmallState()],
    ['mixed', createMixedState()],
    ['near-limit', createNearLimitState()],
    ['cross-source-dependency', createDamagedState('cross-source-dependency')],
    ['mismatched-mapping', mismatchedMapping],
    ['missing-source', createDamagedState('missing-source')],
    ['missing-binding-target', createDamagedState('missing-binding-target')],
    ['duplicate-port', createDamagedState('duplicate-port')],
    ['missing-nullable', missingNullable],
    ['explicit-null', explicitNull],
    ['forbidden-key', forbiddenKey],
  ].map(([name, input]) => {
    const result = AppStateSchema.safeParse(input)
    if (!result.success) return { name, input, output: { valid: false } }
    if (!isDeepStrictEqual(result.data, input)) throw new Error('state fixture changed during validation')
    return { name, input, output: {
      valid: true,
      dto: ManagerStateDtoSchema.parse(toManagerStateDto(result.data)),
      compiled: compileStandalone(result.data),
    } }
  })
}

function subscriptionCases() {
  const { MAX_NODES_PER_SOURCE } = require('../../src/shared/contracts.ts')
  const { parseSubscription } = require('../../src/main/subscriptions/parse-subscription.ts')
  const { SubscriptionFailure } = require('../../src/main/subscriptions/failure.ts')
  const key = 'de000000-0000-4000-8000-000000000001'
  const trojan = 'trojan://synthetic-auth@edge.example.invalid?type=grpc&serviceName=demo.v1#RPC'
  const vmess = Buffer.from(JSON.stringify({
    add: 'edge.example.invalid', id: key, port: 8443, aid: '0', net: 'ws', ps: 'VMess', type: 'none',
    tls: 'tls', path: '/demo?ed=1024&keep=1', host: 'front.example.invalid', authenticatedLength: false, globalPadding: true,
  })).toString('base64')
  const links = [
    '\uFEFF# Synthetic share links',
    'Socks list heading',
    'ss://aes-128-gcm:synthetic+auth@edge.example.invalid:8388?plugin=v2ray-plugin%3Btls%3Bpath%3D%2Fdemo#SS',
    `vmess://${vmess}`,
    `vless://${key}@edge.example.invalid?type=h2&host=front.example.invalid,peer.example.invalid&path=%2Fdemo#H2`,
    trojan,
    'hy2://synthetic-user:synthetic-auth@[2001:db8::1]:443,2000-2004/?obfs=salamander&obfs-password=synth%2Bmist#Hop',
    'socks5h://synth-user:synth%3Aauth@edge.example.invalid?udp=false#%E8%8A%82%E7%82%B9',
    'unknown://synthetic',
  ].join('\r\n')
  const yaml = `---
base: &base {type: ss, server: edge.example.invalid, port: 443, cipher: aes-128-gcm, password: synthetic-auth}
proxies:
  - {<<: *base, name: '示例'}
  - {name: Unusable, type: ss}
proxy-providers:
  z-first: {type: http, url: 'https://B.data.example.net:443/demo'}
  a-duplicate: {type: http, url: 'https://b.data.example.net/demo'}
  b-inline: {type: inline, payload: [{name: Inline, type: future-protocol, option: null}]}
  c-second: {type: http, url: 'https://a.data.example.net/demo'}
proxy-groups: [{name: Entry, type: select, proxies: ['示例', Inline]}]
`
  const envelope = Buffer.from(links).toString('base64url')
  const atLimit = 'unknown://synthetic\n'.repeat(MAX_NODES_PER_SOURCE - 1) + trojan
  return [
    ['yaml-providers', yaml],
    ['mixed-links', links],
    ['single-base64-envelope', `${envelope.slice(0, 17)}\r\n ${envelope.slice(17)}`],
    ['nested-base64-envelope', Buffer.from(envelope).toString('base64')],
    ['duplicate-yaml-key', 'proxies: []\nproxies: []'],
    ['forbidden-yaml-key', 'proxies: [{name: Unusable, type: future-protocol, constructor: denied}]'],
    ['private-provider', 'proxy-providers: {remote: {type: http, url: https://127.0.0.1/demo}}'],
    ['html-after-share-link', `${trojan}\n<!DOCTYPE html>`],
    ['only-skipped-links', 'unknown://synthetic'],
    ['candidate-limit', atLimit],
    ['candidate-limit-exceeded', `${atLimit}\nunknown://synthetic`],
  ].map(([name, input]) => {
    let output
    try {
      output = { ok: true, parsed: parseSubscription(input) }
    } catch (error) {
      if (!(error instanceof SubscriptionFailure)) throw error
      output = { ok: false, code: error.code }
    }
    return { name, input, output }
  })
}

function run() {
  const frame = request()
  if (frame !== 'states\n' && frame !== 'subscriptions\n') {
    process.exitCode = 20
    return
  }

  // Only the fixed synthetic corpus reaches this pipe, even if sent an invalid frame.
  const cases = withTypeScript(frame === 'states\n' ? stateCases : subscriptionCases)
  process.stdout.on('error', () => { process.exitCode = 22 })
  process.stdout.end(JSON.stringify(cases))
}

try {
  run()
} catch {
  // Do not print exceptions: a validator can include raw fixture values in its error.
  process.exitCode = 21
}
