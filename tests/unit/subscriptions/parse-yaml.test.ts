import { describe, expect, it, vi } from 'vitest'
import { parseSubscription } from '../../../src/main/subscriptions/parse-subscription.js'
import { parseSubscriptionYaml } from '../../../src/main/subscriptions/parse-yaml.js'
import { MAX_NODES_PER_SOURCE } from '../../../src/shared/contracts.js'

const ss = { type: 'ss', server: 'node.example.test', port: 443, cipher: 'aes-128-gcm', password: 'fictional' }
const uuid = 'de000000-0000-4000-8000-000000000001'
const minimalProxy = { name: 'fixture', ...ss }
const minimal = `proxies: [${JSON.stringify(minimalProxy)}]\n`

describe('strict subscription YAML', () => {
  it('projects only proxies and groups from a complete Clash/Mihomo config without rewriting the values', () => {
    expect(parseSubscriptionYaml(`
---
mixed-port: 7890
external-controller: 127.0.0.1:9090
proxies:
  - name: ' 前置节点 '
    type: ss
    server: relay.example.net
    port: 443
    cipher: aes-128-gcm
    password: placeholder
    udp: false
  - name: Exit
    type: vless
    dialer-proxy: Fixed
    server: exit.example.net
    port: 443
    uuid: ${uuid}
    tls: true
    reality-opts:
      short-id: !!str 1234
  - {name: Future, type: unknown-protocol, optional: null}
proxy-groups:
  - name: Fixed
    type: select
    proxies: [' 前置节点 ']
rule-providers:
  ignored: {type: file, path: inert-example.yaml}
script: {code: inert-text}
dns: {enable: true}
rules: ['MATCH,Fixed']
...
`)).toEqual({
      proxies: [
        { name: ' 前置节点 ', type: 'ss', server: 'relay.example.net', port: 443, cipher: 'aes-128-gcm', password: 'placeholder', udp: false },
        { name: 'Exit', type: 'vless', 'dialer-proxy': 'Fixed', server: 'exit.example.net', port: 443, uuid, tls: true, 'reality-opts': { 'short-id': '1234' } },
        { name: 'Future', type: 'unknown-protocol', optional: null },
      ],
      groups: [{ name: 'Fixed', type: 'select', proxies: [' 前置节点 '] }],
    })
  })

  it('preserves duplicate node names for catalog ambiguity handling, not YAML duplicate keys', () => {
    const proxies = [{ name: 'same', ...ss }, { name: 'same', type: 'vless', server: 'other.example.test', port: 443, uuid }]
    const payload = parseSubscriptionYaml(`proxies: ${JSON.stringify(proxies)}\nproxy-groups: []`)
    expect(payload).toEqual({ proxies, groups: [] })
    expect(parseSubscriptionYaml(minimal).groups).toEqual([])
  })

  it.each(['', ' null', ' ~'])('treats blank/null proxy-groups (%j) as an empty list at the entry point', (empty) => {
    const yaml = `${minimal}proxy-groups:${empty}\n`
    const expected = { proxies: [minimalProxy], groups: [] }
    expect(parseSubscription(yaml)).toEqual(expected)
    expect(parseSubscription(Buffer.from(yaml).toString('base64'))).toEqual(expected)
  })

  it.each(['', ' null', ' ~'])('accepts a usable provider with blank/null proxies (%j)', (empty) => {
    const url = 'https://providers.example.net/fixture'
    const remote = `proxies:${empty}\nproxy-providers: {remote: {type: http, url: ${url}}}\nproxy-groups:\n`
    expect(parseSubscription(remote)).toEqual({ proxies: [], groups: [], providerUrls: [url] })
    const proxies = [{ name: 'Inline', ...ss }]
    const inline = `proxies:${empty}\nproxy-providers: {inline: {type: inline, payload: ${JSON.stringify(proxies)}}}\n`
    expect(parseSubscription(inline)).toEqual({ proxies, groups: [] })
  })

  it('still requires a usable node or provider and rejects malformed lists and explicit null provider definitions', () => {
    expect(() => parseSubscription('proxies:\nproxy-groups: null')).toThrow(/^SUBSCRIPTION_FORMAT$/)
    expect(() => parseSubscription('proxies: null\nproxy-providers: {}')).toThrow(/^SUBSCRIPTION_EMPTY$/)
    expect(() => parseSubscription('proxies:\nproxy-providers:')).toThrow(/^SUBSCRIPTION_PROVIDER$/)
    expect(() => parseSubscription(`${minimal}proxy-groups:\nproxy-providers: null`)).toThrow(/^SUBSCRIPTION_PROVIDER$/)
    const remote = 'proxy-providers: {remote: {type: http, url: https://providers.example.net/fixture}}\n'
    expect(() => parseSubscription(`${remote}proxies: {name: malformed, type: ss}`)).toThrow(/^SUBSCRIPTION_FORMAT$/)
    expect(() => parseSubscription(`${remote}proxy-groups: {name: malformed, type: select}`)).toThrow(/^SUBSCRIPTION_FORMAT$/)
  })

  it('resolves aliases and merges with explicit keys winning and earlier sources taking precedence', () => {
    expect(parseSubscriptionYaml(`
shared: &shared {type: ss, server: first.example.net, port: 443, cipher: aes-128-gcm, password: fictional}
spare: &spare {server: second.example.net, port: 8443, udp: true}
root-defaults: &defaults
  proxies:
    - {name: First, <<: [*shared, *spare], port: 444}
    - &second {<<: ${JSON.stringify(ss)}, name: &other Second}
    - *second
<<: *defaults
proxy-groups: [{name: Fixed, type: select, proxies: [*other]}]
`)).toEqual({
      proxies: [
        { name: 'First', ...ss, server: 'first.example.net', port: 444, udp: true },
        { name: 'Second', ...ss },
        { name: 'Second', ...ss },
      ],
      groups: [{ name: 'Fixed', type: 'select', proxies: ['Second'] }],
    })
  })

  it.each([
    'proxies: []', 'proxies: [placeholder, null, {name: fixture}]',
    'proxies: [{name: "  ", type: ss}, {name: 55, type: ss}]',
    `proxies: [{name: ${'x'.repeat(1025)}, type: ss}]`,
    `proxies: [{name: fixture, type: ${'x'.repeat(129)}}]`,
    'proxy-providers: {}', 'proxy-providers: {inline: {type: inline, payload: []}}',
  ])('reports a recognized list without a usable candidate as empty', (yaml) => {
    expect(() => parseSubscriptionYaml(yaml)).toThrow(/^SUBSCRIPTION_EMPTY$/)
  })

  it('combines direct and inline payloads and counts both lists’ bad rows', () => {
    const direct = { name: 'Direct', ...ss }
    expect(parseSubscriptionYaml(`
proxies: [${JSON.stringify(direct)}, null, {name: no-type}]
proxy-providers:
  local-data: {type: inline, payload: [{name: Inline, type: future-protocol}, not-a-map]}
`)).toEqual({
      proxies: [direct, { name: 'Inline', type: 'future-protocol' }],
      groups: [], skippedCount: 3,
    })
  })

  it.each([
    ['HTTP without server', { type: 'http', server: undefined }],
    ['SOCKS5 with an invalid port', { type: 'socks5', port: 65_536 }],
    ['Trojan without a port', { type: 'trojan', password: 'fictional', port: undefined }],
    ['Trojan with a blank password', { type: 'trojan', password: ' ' }],
    ['SS without a cipher', { type: 'ss', password: 'fictional' }],
    ['SS with an empty password for a protected cipher', { type: 'ss', cipher: 'aes-128-gcm', password: '' }],
    ['SSR without a password', { type: 'ssr', cipher: 'aes-128-cfb' }],
    ['VMess without a UUID', { type: 'vmess' }],
    ['VLESS with a non-string UUID', { type: 'vless', uuid: 1 }],
    ['Hysteria2 without a password', { type: 'hysteria2' }],
    ['Hysteria2 with an out-of-range hopping segment', { type: 'hysteria2', password: 'fictional', ports: '443,8443-65536' }],
    ['Hysteria2 with a descending hopping segment', { type: 'hysteria2', password: 'fictional', ports: '443,8445-8443' }],
    ['Hysteria2 with explicit null ports', { type: 'hysteria2', password: 'fictional', ports: null }],
    ['AnyTLS without a password', { type: 'anytls' }],
    ['Snell without a PSK', { type: 'snell' }],
    ['SSH without authentication', { type: 'ssh', username: 'fixture' }],
    ['TUIC with only a UUID', { type: 'tuic', uuid }],
    ['WireGuard without credentials', { type: 'wireguard' }],
    ['Mieru without a password', { type: 'mieru', username: 'fixture' }],
  ] as const)('counts %s as a bad row in direct and inline YAML', (_problem, fields) => {
    const bad = JSON.stringify({ name: 'Bad', server: ss.server, port: ss.port, ...fields })
    const inline = `proxy-providers: {fixture: {type: inline, payload: [${bad}]}}`
    const { skippedCount, ...parsed } = parseSubscriptionYaml(`proxies: [${JSON.stringify(minimalProxy)}, ${bad}]\n${inline}`)
    expect(skippedCount).toBe(2)
    expect(parsed).toEqual({ proxies: [minimalProxy], groups: [] })
    expect(() => parseSubscriptionYaml(`proxies: [${bad}]\n${inline}`)).toThrow(/^SUBSCRIPTION_EMPTY$/)
  })

  it('preserves supported credential alternatives and noncanonical endpoints without rewriting them', () => {
    const host = { server: 'node.example.test' }
    const endpoint = { ...host, port: 443 }
    const key = Buffer.alloc(32).toString('base64')
    const proxies = [
      { name: 'Unauthenticated HTTP', type: 'http', ...endpoint },
      { name: 'Unauthenticated Hysteria', type: 'hysteria', ...endpoint },
      { name: 'Hysteria auth', type: 'hysteria', ...endpoint, auth: 'fictional' },
      { name: 'Hysteria auth-str', type: 'hysteria', ...endpoint, 'auth-str': 'fictional' },
      { name: 'Hysteria2 base only', type: 'hysteria2', ...endpoint, password: 'fictional' },
      { name: 'Hysteria2 base and ranges', type: 'hysteria2', ...endpoint, ports: '443,8443-8445', password: 'fictional' },
      { name: 'Hysteria2 ranges', type: 'hysteria2', ...host, ports: '443,8443-8445', password: 'fictional' },
      { name: 'SS none', type: 'ss', ...endpoint, cipher: 'none', password: '' },
      { name: 'TUIC token', type: 'tuic', ...endpoint, token: 'fictional' },
      { name: 'SSH private key', type: 'ssh', ...endpoint, username: 'fixture', 'private-key': 'fixture-key' },
      { name: 'WireGuard peers', type: 'wireguard', ip: '192.0.2.1', 'private-key': key, peers: [{ ...endpoint, 'public-key': key }] },
      { name: 'Mieru range', type: 'mieru', ...host, 'port-range': '443-445', username: 'fixture', password: 'fictional' },
    ]
    expect(parseSubscriptionYaml(`proxies: ${JSON.stringify(proxies)}`)).toEqual({ proxies, groups: [] })
  })

  it('accepts provider-only output, deduplicates canonical HTTPS URLs and never returns the cache path or health metadata', () => {
    expect(parseSubscriptionYaml(`
proxy-providers:
  one: &source
    type: http
    url: https://providers.example.net:443/fixture?token=fictional
    path: ./proxy_providers/fixture.yaml
    interval: 3600
    health-check: {enable: true, url: https://check.example.net/204, interval: 300, lazy: true}
  two: *source
  three: {<<: *source, url: 'https://PROVIDERS.example.net/fixture?token=fictional'}
  four: {type: http, url: https://other.example.net/fixture}
`)).toEqual({
      proxies: [], groups: [],
      providerUrls: ['https://providers.example.net:443/fixture?token=fictional', 'https://other.example.net/fixture'],
    })
  })

  it.each([
    'null', '[]', '{bad: false}', '{bad: {type: file, path: ./fixture.yaml}}',
    '{bad: {type: http, url: http://providers.example.net/fixture}}',
    '{bad: {type: http, url: "https://fixture:private@providers.example.net/fixture"}}',
    '{bad: {type: http, url: "https://providers.example.net/fixture#private"}}',
    '{bad: {type: http, url: https://127.0.0.1/fixture}}',
    '{bad: {type: http, url: https://providers.example.net, path: ../fixture.yaml}}',
    '{bad: {type: http, url: https://providers.example.net, path: /tmp/fixture.yaml}}',
    '{bad: {type: http, url: https://providers.example.net, path: "C:/fixture.yaml"}}',
    '{bad: {type: http, url: https://providers.example.net, header: {Authorization: fictional}}}',
    '{bad: {type: http, url: https://providers.example.net, headers: {Cookie: fictional}}}',
    '{bad: {type: http, url: https://providers.example.net, filter: fictional}}',
    '{bad: {type: http, url: https://providers.example.net, override: {udp: false}}}',
    '{bad: {type: http, url: https://providers.example.net, proxy: DIRECT}}',
    '{bad: {type: http, url: https://providers.example.net, payload: []}}',
    '{bad: {type: inline, url: https://providers.example.net, payload: []}}',
    '{bad: {type: inline, payload: {name: fixture, type: ss}}}',
  ])('rejects unsupported provider settings even alongside a valid proxy', (providers) => {
    expect(() => parseSubscriptionYaml(`${minimal}proxy-providers: ${providers}`)).toThrow(/^SUBSCRIPTION_PROVIDER$/)
  })

  it('never hides an invalid provider behind a canonically equivalent valid URL', () => {
    const providers = `proxy-providers:
  one: {type: http, url: https://providers.example.net/fixture}
  two: {type: http, url: https://%70roviders.example.net/fixture}
`
    expect(() => parseSubscriptionYaml(`${minimal}${providers}`)).toThrow(/^SUBSCRIPTION_PROVIDER$/)
  })

  it('allows eight unique remote providers, but no ninth even with a direct fallback', () => {
    const providers = 'proxy-providers:\n' + Array.from({ length: 8 }, (_, i) =>
      `  p${i}: {type: http, url: https://providers.example.net/fixture${i}}\n`).join('')
    expect(parseSubscriptionYaml(providers).providerUrls).toHaveLength(8)
    expect(() => parseSubscriptionYaml(`${minimal}${providers}  extra: {type: http, url: https://providers.example.net/extra}`))
      .toThrow(/^SUBSCRIPTION_LIMIT$/)
  })

  it.each([
    ['empty', ''], ['comment only', '# empty'], ['top-level sequence', '[]'],
    ['no proxy or provider field', 'proxy-groups: []'], ['proxy map instead of list', 'proxies: {name: test, type: ss}'],
    ['bad group type', `${minimal}proxy-groups: {}`],
    ['bad group member', `${minimal}proxy-groups: [null]`],
    ['incomplete group mapping', `${minimal}proxy-groups: [{name: fixture}]`],
    ['duplicate root key', `${minimal}proxies: [{name: other, type: ss}]`],
    ['duplicate node key', 'proxies: [{name: fixture, "name": other, type: ss}]'],
    ['duplicate ignored key', `${minimal}ignored: {a: 1, 'a': 2}`],
    ['dangerous key', 'proxies: [{name: fixture, type: ss, extra: {__proto__: x}}]'],
    ['constructor key', `${minimal}ignored: {constructor: text}`], ['prototype key', `${minimal}ignored: {prototype: text}`],
    ['malformed merge source', `${minimal}ignored: {<<: [false]}`],
    ['quoted merge key', `${minimal}ignored: {'<<': {arbitrary: true}}`],
    ['duplicate merge keys', `${minimal}ignored: {<<: {}, <<: {}}`],
    ['pollution in a merge source', `${minimal}ignored: {<<: {__proto__: pollution}}`],
    ['recursive alias', `${minimal}ignored: &ref [*ref]`], ['unresolved alias', `${minimal}ignored: *ref`],
    ['recursive merge', `${minimal}ignored: &ref {<<: *ref}`],
    ['forward alias', `${minimal}ignored: [*ref, &ref {name: fixture}]`],
    ['custom tag', `${minimal}ignored: !custom fixture`], ['unsupported core extension', `${minimal}ignored: !!timestamp 2020-01-02`],
    ['non-string map keys', `${minimal}ignored: {12: foo, '12': bar}`],
    ['non-finite scalar', `${minimal}ignored: .inf`], ['malformed', 'proxies: [{name: fixture, type: ss}'],
    ['raw control', `${minimal}ignored: a\u0000b`], ['second document', `${minimal}---\n${minimal}`],
  ])('rejects %s without returning the remaining nodes', (_label, yaml) => {
    expect(() => parseSubscriptionYaml(yaml)).toThrow('SUBSCRIPTION_FORMAT')
  })

  it.each(['LOG_TOKENS', 'LOG_STREAM'])('never prints a subscription even when YAML debug %s is enabled', (flag) => {
    vi.stubEnv(flag, '1')
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const dir = vi.spyOn(console, 'dir').mockImplementation(() => {})
    try {
      expect(() => parseSubscriptionYaml(minimal)).toThrow('SUBSCRIPTION_FETCH')
      expect(log).not.toHaveBeenCalled()
      expect(dir).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
      log.mockRestore()
      dir.mockRestore()
    }
    expect(parseSubscriptionYaml(minimal).proxies).toHaveLength(1)
  })

  it('limits proxy count, including duplicate names', () => {
    const yaml = `proxies:\n${`  - ${JSON.stringify(minimalProxy)}\n`.repeat(MAX_NODES_PER_SOURCE + 1)}`
    expect(() => parseSubscriptionYaml(yaml)).toThrow('SUBSCRIPTION_LIMIT')
  })

  it.each([36, 90])('limits nested syntax and tree depth at depth %i', (depth) => {
    const yaml = `${minimal}ignored: ${'['.repeat(depth)}0${']'.repeat(depth)}`
    expect(() => parseSubscriptionYaml(yaml)).toThrow('SUBSCRIPTION_LIMIT')
  })

  it('caps total direct and inline candidates even when most would be skipped', () => {
    const inline = 'proxy-providers: {p: {type: inline, payload: [' + 'null,'.repeat(MAX_NODES_PER_SOURCE - 1)
    expect(parseSubscriptionYaml(`${minimal}${inline}]}}`).skippedCount).toBe(MAX_NODES_PER_SOURCE - 1)
    expect(() => parseSubscriptionYaml(`${minimal}${inline}null]}}`)).toThrow(/^SUBSCRIPTION_LIMIT$/)
  })

  it('limits lexemes independently of the body byte limit', () => {
    expect(() => parseSubscriptionYaml(`${minimal}ignored: [${'x,'.repeat(225_000)}x]`)).toThrow('SUBSCRIPTION_LIMIT')
  })

  it('limits exponential alias expansion in ignored data', () => {
    const chain = Array.from({ length: 7 }, (_, i) => `a${i + 1}: &a${i + 1} [${Array(8).fill(`*a${i}`).join(', ')}]`).join('\n')
    expect(() => parseSubscriptionYaml(`${minimal}a0: &a0 [0]\n${chain}`)).toThrow(/^SUBSCRIPTION_LIMIT$/)
  })

  it('limits expanded depth even for shallow YAML syntax', () => {
    const chain = Array.from({ length: 34 }, (_, i) => `a${i + 1}: &a${i + 1} [*a${i}]`).join('\n')
    expect(() => parseSubscriptionYaml(`${minimal}a0: &a0 0\n${chain}`)).toThrow(/^SUBSCRIPTION_LIMIT$/)
  })

  it('limits expanded scalar volume separately from the node limit', () => {
    const yaml = `${minimal}scalar: &s ${'x'.repeat(1_000_000)}\nignored: [${Array(24).fill('*s').join(',')}]`
    expect(() => parseSubscriptionYaml(yaml)).toThrow(/^SUBSCRIPTION_LIMIT$/)
  })

  it('propagates an exception from a processing checkpoint without reclassifying it', () => {
    const stop = new Error('synthetic checkpoint')
    let calls = 0
    const checkpoint = () => { if (++calls === 2) throw stop }
    expect(() => parseSubscriptionYaml(`${minimal}ignored: [${'x,'.repeat(5_000)}x]`, checkpoint)).toThrow(stop)
  })
})
