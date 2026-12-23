import { describe, expect, it } from 'vitest'
import { parseShareLink } from '../../../src/main/subscriptions/share-link.js'

const hy2 = 'hy2://fictional@node.example.test:443'
const escapedHy2 = 'hy2://fictional%3A%E5%AF%86%25@node.example.test:443'
const hexHy2 = 'hy2://ab%3Asynthetic-only@node.example.test:443'
const percentHy2 = 'hy2://ab%2525%3Asynthetic-only@node.example.test:443'
const uuid = 'de000000-0000-4000-8000-000000000001'
const vless = `vless://${uuid}@node.example.test:443`
const ws = `${vless}?encryption=none&type=ws&security=tls`
const fakeKey = Buffer.alloc(32, 7).toString('base64url')
const reality = `${vless}?encryption=none&type=tcp&security=reality&pbk=${fakeKey}`
const parse = parseShareLink
const b64 = (value: string) => Buffer.from(value).toString('base64')
const b64url = (value: string) => Buffer.from(value).toString('base64url')
const vmessLink = (fields: Record<string, unknown>) => `vmess://${b64(JSON.stringify({ add: 'edge.example.test', id: uuid, ...fields }))}`
const ss = `ss://${b64url('aes-128-gcm:synthetic+pass')}@edge.example.test:8388`
const ssr = `ssr://${b64url(`[2001:db8::1]:8388:auth_aes128_sha1:aes-128-cfb:tls1.2_ticket_auth:${b64url('synth%auth')}/?remarks=${b64url('SSR edge')}&obfsparam=${b64url('front.example.test')}&protoparam=${b64url('123:synthetic-auth')}&group=${b64url('Example group')}`)}`

function rejects(line: string) {
  expect(() => parse(line)).toThrow(/^SUBSCRIPTION_FORMAT$/)
}

describe('inline share-link conversion', () => {
  it('preserves both explicit VMess boolean settings from Base64 JSON', () => {
    expect(parse(vmessLink({ 'authenticated-length': true, 'global-padding': true }))).toMatchObject({
      type: 'vmess', 'authenticated-length': true, 'global-padding': true,
    })
  })

  it('preserves explicit false, resolves equivalent aliases, and keeps gRPC/TLS settings', () => {
    expect(parse(vmessLink({
      authenticatedLength: false, authenticated_length: '0', globalPadding: 0, 'global-padding': 'false',
      net: 'grpc', serviceName: 'edge.v1', tls: 'tls', sni: 'front.example.test', alpn: ['h2'], fp: 'chrome',
    }))).toMatchObject({
      'authenticated-length': false, 'global-padding': false, network: 'grpc', 'grpc-opts': { 'grpc-service-name': 'edge.v1' },
      tls: true, servername: 'front.example.test', alpn: ['h2'], 'client-fingerprint': 'chrome', 'skip-cert-verify': false,
    })
  })

  it('does not add either VMess boolean when absent and still ignores unrelated metadata', () => {
    const proxy = parse(vmessLink({ ps: 'Fixture', clientNote: 'synthetic-only', tls: 'tls', allowInsecure: '' }))
    expect(proxy).toMatchObject({ name: 'Fixture', tls: true, 'skip-cert-verify': false })
    for (const field of ['authenticated-length', 'global-padding', 'clientNote']) expect(proxy).not.toHaveProperty(field)
  })

  it.each(['', 'yes', 2, null, [], { enabled: true }].map(value => ({ value })))('rejects invalid explicit VMess boolean $value', ({ value }) => {
    rejects(vmessLink({ authenticatedLength: value }))
    rejects(vmessLink({ 'global-padding': value }))
  })

  it.each([
    ['conflicting authenticated-length aliases', vmessLink({ 'authenticated-length': true, authenticatedLength: '0' })],
    ['conflicting global-padding aliases', vmessLink({ global_padding: false, globalPadding: '1' })],
    ['unmapped flag spelling', vmessLink({ 'authenticated.length': true })],
    ['empty flag under an unmapped spelling', vmessLink({ 'global.padding': '' })],
    ['flag outside the VMess JSON document', `${vmessLink({})}?globalPadding=true`],
    ['VMess flag in a VLESS link', `${ws}&authenticatedLength=true#Fixture`],
    ['unsupported VMess TLS settings', vmessLink({ tls: 'tls', tlsSettings: { minVersion: '1.3' } })],
    ['unsupported VMess transport options', vmessLink({ net: 'grpc', grpcOpts: { mode: 'multi' } })],
    ['unsupported VMess transport header', vmessLink({ net: 'ws', headers: { Host: 'front.example.test' } })],
    ['unsupported VMess gRPC user-agent alias', vmessLink({ net: 'grpc', grpcUserAgent: 'synthetic-agent' })],
  ])('does not silently ignore %s', (_case, link) => rejects(link))
  it('accepts SIP002 with IPv6, a literal plus and an unrelated importer tag', () => {
    const user = Buffer.from('aes-128-gcm:synthetic+pass').toString('base64url')
    expect(parse(` \tss://${user}@[2001:db8::1]:8388/?importer-tag=lab#Edge A `)).toEqual({
      name: 'Edge A', type: 'ss', server: '2001:db8::1', port: 8388, cipher: 'aes-128-gcm', password: 'synthetic+pass',
    })
  })

  it('converts a VLESS gRPC/TLS link without dropping verification, ALPN or service name', () => {
    expect(parse(`${vless}?type=grpc&security=tls&serviceName=edge.v1&sni=front.example.test&alpn=h2&allowInsecure=0&skip-cert-verify=false#RPC`))
      .toMatchObject({
        name: 'RPC', type: 'vless', uuid, network: 'grpc', tls: true, 'skip-cert-verify': false,
        servername: 'front.example.test', alpn: ['h2'], 'grpc-opts': { 'grpc-service-name': 'edge.v1' },
      })
  })

  it('defaults the missing Hysteria2 port and gives nameless links a stable redacted name', () => {
    const link = 'hy2://synthetic-password@edge.example.test'
    const proxy = parse(link)
    expect(proxy).toMatchObject({ type: 'hysteria2', port: 443, 'skip-cert-verify': false })
    expect(proxy.name).toBe(parse(`${link}:443#%20`).name)
    expect(proxy.name).toBe(parse(`${link}:443#`).name)
    expect(proxy.name).toBe(parse('hysteria2://rotated-password@EDGE.example.test:443').name)
    expect(proxy.name).not.toMatch(/synthetic-password|edge\.example\.test/)
  })

  it.each([
    { kind: 'legacy SS with a literal percent and @ in its password', link: `ss://${b64('chacha20-ietf-poly1305:synth%25@auth@edge.example.test:8388')}#Legacy`,
      want: { type: 'ss', name: 'Legacy', password: 'synth%25@auth', cipher: 'chacha20-ietf-poly1305', port: 8388 } },
    { kind: 'plain SIP002 credentials with an inline simple-obfs plugin', link: `ss://aes-128-gcm:synthetic%3Akey@edge.example.test:8388/?plugin=${encodeURIComponent('obfs-local;obfs=http;obfs-host=front.example.test')}#Obfs`,
      want: { type: 'ss', name: 'Obfs', password: 'synthetic:key', plugin: 'obfs', 'plugin-opts': { mode: 'http', host: 'front.example.test' } } },
    { kind: 'SIP002 v2ray-plugin with TLS and an early metadata flag', link: `${ss}/?plugin=${encodeURIComponent('v2ray-plugin;tls;host=front.example.test;path=/we%20b;mux=0')}&imported#Web`,
      want: { type: 'ss', name: 'Web', plugin: 'v2ray-plugin', 'plugin-opts': { mode: 'websocket', tls: true, host: 'front.example.test', path: '/we%20b', mux: false } } },
    { kind: 'SSR with IPv6 and nested Base64 fields', link: ssr,
      want: { type: 'ssr', name: 'SSR edge', port: 8388, server: '2001:db8::1', cipher: 'aes-128-cfb', obfs: 'tls1.2_ticket_auth', protocol: 'auth_aes128_sha1',
        password: 'synth%auth', 'obfs-param': 'front.example.test', 'protocol-param': '123:synthetic-auth' } },
    { kind: 'VMess WS TLS JSON with optional string and array fields', link: vmessLink({ v: 2, ps: 'VMess edge', add: '2001:db8::2', port: '8443', aid: '0', scy: 'auto', net: 'ws',
      type: 'none', path: '/payload?ed=1024&fixture=ok', host: 'front.example.test', tls: 'tls', fp: 'firefox', alpn: ['http/1.1'], region: { name: 'Fixture' } }),
      want: { type: 'vmess', name: 'VMess edge', port: 8443, server: '2001:db8::2', uuid, alterId: 0, cipher: 'auto', network: 'ws', tls: true,
        'client-fingerprint': 'firefox', alpn: ['http/1.1'], 'ws-opts': { path: '/payload?fixture=ok', 'max-early-data': 1024, headers: { Host: 'front.example.test' } } } },
    { kind: 'VMess gRPC with the VMess-specific header and service aliases', link: vmessLink({ v: '2', ps: 'VMess RPC', net: 'grpc', type: 'gun', path: '/edge.v1', tls: '' }),
      want: { type: 'vmess', name: 'VMess RPC', port: 443, network: 'grpc', tls: false, 'grpc-opts': { 'grpc-service-name': 'edge.v1' } } },
    { kind: 'VLESS WS with explicit plaintext and typed early data', link: `${vless}?type=ws&security=none&insecure=0&path=%2Fedge&ed=2048&eh=Sec-WebSocket-Protocol#WS`,
      want: { type: 'vless', name: 'WS', encryption: 'none', network: 'ws', tls: false, 'ws-opts': { path: '/edge', 'max-early-data': 2048, 'early-data-header-name': 'Sec-WebSocket-Protocol' } } },
    { kind: 'VLESS Raw Reality with the neutral spider template', link: `${vless}?type=raw&security=reality&flow=xtls-rprx-vision&pbk=${fakeKey}&sid=00ab&spx=%2F&fp=chrome#Raw`,
      want: { type: 'vless', name: 'Raw', network: 'tcp', tls: true, flow: 'xtls-rprx-vision', 'reality-opts': { 'public-key': fakeKey, 'short-id': '00ab' } } },
    { kind: 'Trojan with implicit TLS over WS', link: 'trojan://synthetic%3Aauth@edge.example.test?type=ws&host=front.example.test&path=%2Fws&peer=front.example.test#Trojan',
      want: { type: 'trojan', name: 'Trojan', port: 443, password: 'synthetic:auth', tls: true, sni: 'front.example.test', network: 'ws', 'ws-opts': { path: '/ws', headers: { Host: 'front.example.test' } } } },
    { kind: 'Trojan gRPC Reality', link: `trojan://synthetic-auth@edge.example.test:8443?type=grpc&security=reality&pbk=${fakeKey}&serviceName=edge.v1#RPC`,
      want: { type: 'trojan', network: 'grpc', tls: true, 'reality-opts': { 'public-key': fakeKey, 'short-id': '' }, 'grpc-opts': { 'grpc-service-name': 'edge.v1' } } },
    { kind: 'Hysteria2 port list in authority with obfuscation and explicit verification bypass', link: 'hy2://synthetic-user:synthetic-password@[2001:db8::1]:443,2000-2004/?protocol=udp&obfs=salamander&obfs-password=synth%2Bmist&allowInsecure=true#Hop',
      want: { type: 'hysteria2', name: 'Hop', server: '2001:db8::1', port: 443, ports: '443,2000-2004', password: 'synthetic-user:synthetic-password',
        obfs: 'salamander', 'obfs-password': 'synth+mist', 'skip-cert-verify': true } },
    { kind: 'Hysteria1 auth, protocol and bandwidth', link: 'hysteria://edge.example.test?auth=synth%25auth&peer=front.example.test&protocol=wechat-video&upmbps=20&down=80Mbps&obfs=synthetic-obfs#Legacy',
      want: { type: 'hysteria', name: 'Legacy', port: 443, 'auth-str': 'synth%auth', sni: 'front.example.test', protocol: 'wechat-video', up: '20 Mbps', down: '80 Mbps', obfs: 'synthetic-obfs' } },
    { kind: 'TUIC v5 with client aliases', link: `tuic://${uuid}:synthetic%40auth@edge.example.test?congestion_control=bbr&udp_relay_mode=native&alpn=h3&reduce_rtt=1&disable_sni=0&heartbeat_interval=10000#TUIC`,
      want: { type: 'tuic', name: 'TUIC', uuid, password: 'synthetic@auth', port: 443, 'congestion-controller': 'bbr', 'udp-relay-mode': 'native', alpn: ['h3'],
        'reduce-rtt': true, 'disable-sni': false, 'heartbeat-interval': 10_000 } },
    { kind: 'AnyTLS with idle-session options', link: 'anytls://synthetic-auth@edge.example.test?security=tls&sni=front.example.test&idle_session_timeout=30&min_idle_session=0#AnyTLS',
      want: { type: 'anytls', name: 'AnyTLS', password: 'synthetic-auth', sni: 'front.example.test', port: 443, 'idle-session-timeout': 30, 'min-idle-session': 0 } },
    { kind: 'SOCKS5 with explicit login and a default port', link: 'socks5://synth-user:synth%3Aauth@edge.example.test#SOCKS',
      want: { type: 'socks5', name: 'SOCKS', username: 'synth-user', password: 'synth:auth', port: 1080 } },
    { kind: 'authenticated HTTPS proxy with an explicit port', link: 'https://synth-user:synth-auth@edge.example.test:8443#HTTP',
      want: { type: 'http', name: 'HTTP', username: 'synth-user', password: 'synth-auth', port: 8443, tls: true, 'skip-cert-verify': false } },
    { kind: 'unambiguous unauthenticated HTTP proxy', link: 'http-proxy://edge.example.test#Proxy',
      want: { type: 'http', name: 'Proxy', port: 80 } },
  ])('retains the confirmed inline fields for $kind', ({ link, want }) => expect(parse(link)).toMatchObject(want))

  it('does not forward ignored extensions or add options from other protocols', () => {
    expect(parse(`${ss}?client-label=synthetic&meter=1&flag#Edge`)).toEqual({
      name: 'Edge', type: 'ss', server: 'edge.example.test', port: 8388, cipher: 'aes-128-gcm', password: 'synthetic+pass',
    })
  })
  it.each([
    ['Hysteria2 password alone', `${hy2}#fictional`],
    ['Hysteria2 password inside a label', `${hy2}#Edge%20fictional%20east`],
    ['decoded Hysteria2 password', `${escapedHy2}#${encodeURIComponent('Edge fictional:密% east')}`],
    ['encoded Hysteria2 spelling with lower-case escapes', `${escapedHy2}#${encodeURIComponent('Edge fictional%3a%e5%af%86%25 east')}`],
    ['percent-encoded password next to an unrelated percent', `${hy2}#${encodeURIComponent('Edge 20% %FF%66ictional east')}`],
    ['VLESS uppercase UUID inside a label', `${ws}#Edge%20${uuid.toUpperCase()}%20east`],
    ['VLESS percent-encoded UUID inside a label', `${ws}#${encodeURIComponent(`Edge %64E${uuid.slice(2)} east`)}`],
  ])('rejects a label containing its own complete %s', (_label, line) => rejects(line))

  it.each([
    ['Hysteria2 escape with a neighboring percent', hexHy2, '%ab%3Asynthetic-only'],
    ['mixed Hysteria2 spelling with neighboring fragments', hexHy2, 'Before %ab%3asyn%74hetic%2donly%f after'],
    ['literal percent followed by hex bytes within the password', percentHy2, 'Before %ab%25%3Asynthetic-only%f after'],
    ['escaped percent followed by hex bytes within the password', percentHy2, 'Before %ab%2525%3Asynthetic-only%f after'],
    ['mixed-case percent-adjacent UUID', ws, `Before %DE%30${uuid.slice(3)}%f after`],
  ])('rejects a complete credential in a label with %s', (_label, link, name) => {
    rejects(`${link}#${encodeURIComponent(name)}`)
  })

  it.each([
    ['a literal authority separator', 'hy2://fixture:synthetic-only@node.example.test', 'synthetic-only'],
    ['an escaped authority separator and mixed label escapes', escapedHy2.replace('hy2:', 'hysteria2:'), 'Before 密%25 after'],
    ['query auth', 'hysteria2://node.example.test?auth=fixture%3Apart%3Asynthetic%2B%25', 'Before part%3Asynthetic+%25 after'],
    ['query password', 'hy2://node.example.test?password=fixture%3Asynthetic-only', 'synthetic-only'],
    ['a nonmatching user prefix', hexHy2, 'Before %AB%3Asynthetic-only%f after'],
    ['a nested escape outside the password', hexHy2, 'Before %ab%253Asynthetic-only%f after'],
  ])('rejects a label containing its Hysteria2 password component with %s', (_label, link, name) => {
    rejects(`${link}#${encodeURIComponent(name)}`)
  })

  it.each([
    ['truncated password', hexHy2, 'Before %ab%3Asynthetic-onl%f after'],
    ['ordinary percent', hexHy2, 'Before 20% / %ab%3A after'],
    ['case difference within the password', hexHy2, 'Before %ab%3ASynthetic-only%f after'],
    ['password spelling that would require recursive unescaping', hexHy2, 'Before %ab%3Asyn%2574hetic-only%f after'],
    ['truncated UUID', ws, `Before %DE%30${uuid.slice(3, -1)}%f after`],
  ])('preserves a safe label with %s', (_label, link, name) => {
    expect(parse(`${link}#${encodeURIComponent(name)}`).name).toBe(name)
  })

  it('uses the first separator for display checks without changing the authentication value', () => {
    const auth = 'fixture:part:synthetic+%'
    const name = 'Before synthetic+% after'
    const proxy = parse(`hy2://node.example.test?auth=${encodeURIComponent(auth)}#${encodeURIComponent(name)}`)
    expect(proxy.name === name).toBe(true)
    expect(proxy.password === auth).toBe(true)
  })

  it('keeps a colon in a Trojan password opaque to the display check', () => {
    const name = 'Fixture east'
    const proxy = parse(`trojan://${encodeURIComponent(`fixture:${name}`)}@node.example.test#${encodeURIComponent(name)}`)
    expect(proxy.name === name).toBe(true)
  })

  it('keeps safe labels literal even when they contain credential substrings or a percent sign', () => {
    const name = ' 20% fictio / %2F '
    expect(parse(`${hy2}#${encodeURIComponent(name)}`).name).toBe(name)
    expect(parse(`${ws}#Edge%20${uuid.slice(0, -1)}`).name).toBe(`Edge ${uuid.slice(0, -1)}`)
  })

  it('permits a neutral Hysteria2 header template without projecting it, but rejects an active value', () => {
    expect(parse(`${hy2}?headerType=none#Fixture`)).toEqual({
      name: 'Fixture', type: 'hysteria2', server: 'node.example.test', port: 443,
      password: 'fictional', 'skip-cert-verify': false,
    })
    rejects(`${hy2}?headerType=http#Fixture`)
  })

  it('preserves IPv4, bracketed IPv6, one decode of names and credentials and both port endpoints', () => {
    const syntheticPin = Array.from({ length: 32 }, () => 'AB').join('%3A')
    expect(parse(`hy2://fictional+%2540@[2001:db8::1]:65535?pinSHA256=${syntheticPin}&insecure=1&mport=1-65535#n%2520`)).toEqual({
      server: '2001:db8::1', port: 65_535, name: 'n%20', type: 'hysteria2', password: 'fictional+%40',
      fingerprint: 'ab'.repeat(32), 'skip-cert-verify': true, ports: '1-65535',
    })
    expect(parse('hysteria2://fictional@192.0.2.1:1/?flag=benign#%20合成%20')).toEqual({
      server: '192.0.2.1', port: 1, name: ' 合成 ', type: 'hysteria2', password: 'fictional', 'skip-cert-verify': false,
    })
  })

  it.each([
    ['empty authority user', 'hy2://@node.example.test:443#n'],
    ['invalid URI delimiter in userinfo', 'hy2://user/pass@node.example.test:443#n'],
    ['multiple authority separators', 'hy2://fictional@@node.example.test:443#n'],
    ['invalid credential escape', 'hy2://fixture%xy@node.example.test:443#n'],
    ['non-ASCII scheme confusable', 'hyſteria2://fictional@node.example.test:443#n'],
    ['non-ASCII query key confusable', `${hy2}?fixture%E2%84%AA=1#n`],
    ['noncanonical IPv4', 'hy2://fictional@192.000.2.1:443#n'],
    ['invalid DNS label', 'hy2://fictional@x-.example.test:443#n'],
    ['scoped IPv6', 'hy2://fictional@[2001:db8::1%25zone]:443#n'],
    ['unbracketed IPv6', 'hy2://fictional@2001:db8::1:443#n'],
    ['port zero', 'hy2://fictional@node.example.test:0#n'],
    ['port overflow', 'hy2://fictional@node.example.test:65536#n'],
    ['URI path instead of query path', `${hy2}/unexpected#n`],
    ['bad percent UTF-8 in fragment', `${hy2}#%E0%A4`],
    ['line injection in fragment', `${hy2}#n%0Asynthetic`],
    ['duplicate decoded key', `${hy2}?insecure=0&%49nsecure=1#n`],
    ['prototype key', `${hy2}?%5f%5fproto%5f%5f=#n`],
    ['constructor key', `${hy2}?constructor=synthetic#n`],
    ['merge key', `${hy2}?%3C%3C=synthetic#n`],
    ['non-boolean insecure', `${hy2}?insecure=yes#n`],
    ['malformed SHA256 pin', `${hy2}?pinSHA256=00#n`],
    ['unsupported obfuscation', `${hy2}?obfs=salamander#n`],
    ['additional chain', `${hy2}?dialer_proxy=synthetic#n`],
    ['conflicting TLS bypass aliases', `${hy2}?insecure=0&allowInsecure=true#n`],
    ['custom certificate verification', `${hy2}?pinnedPeerCertificateChainSha256=synthetic#n`],
    ['ambiguous TLS name', `${hy2}?sni=node.example.test%3A443#n`],
  ])('rejects %s', (_label, line) => rejects(line))

  it.each(['443', '443,444', '443-444,445-446'])('preserves canonical hopping specification %s as sent', ports => {
    expect(parse(`${hy2}?mport=${ports}#n`)).toMatchObject({ port: 443, ports })
  })

  it.each(['0-443', '443-65536', '443-440', '0443-444', '443,', ',443', '443,0', '443,444-443', '443,,444'])('rejects unsupported port specification %s', (ports) => {
    rejects(`${hy2}?mport=${ports}#n`)
  })

  it.each([
    ['unsupported transport', `${vless}?encryption=none&type=xhttp&security=tls#n`],
    ['unsupported TLS mode', `${vless}?encryption=none&type=ws&security=custom#n`],
    ['invalid uuid', 'vless://fictional@node.example.test:443?encryption=none&type=ws&security=tls#n'],
    ['unsupported encryption', `${vless}?encryption=custom&type=ws&security=tls#n`],
    ['nonempty gRPC option', `${ws}&serviceName=synthetic#n`],
    ['header obfuscation', `${ws}&headerType=http#n`],
    ['QUIC transport option', `${ws}&quicSecurity=synthetic#n`],
    ['nonempty QUIC key', `${ws}&key=synthetic#n`],
    ['QUIC key on a neutral template', `${reality}&quicSecurity=none&key=synthetic#n`],
    ['nonempty mKCP seed', `${reality}&seed=synthetic#n`],
    ['malformed ALPN list', `${ws}&alpn=h2,,http%2F1.1#n`],
    ['TLS certificate limit', `${ws}&pinnedPeerCertificateChainSha256=synthetic#n`],
    ['reality short id on TLS', `${ws}&sid=0001#n`],
    ['Vision flow on WS', `${ws}&flow=xtls-rprx-vision#n`],
    ['invalid WS Host', `${ws}&host=node.example.test%0d%0aFixture%3A1#n`],
    ['multiple WS Hosts', `${ws}&host=node.example.test%2Cpeer.example.test#n`],
    ['WS path as alternate authority', `${ws}&path=%2F%2Fnode.example.test%2F#n`],
    ['WS option on TCP', `${reality}&path=%2Ffixture#n`],
    ['unsupported Reality spin-up option', `${reality}&spx=%2Ffixture#n`],
    ['non-byte Reality short ID', `${reality}&sid=001#n`],
    ['Reality public key missing', `${vless}?encryption=none&type=tcp&security=reality#n`],
    ['Reality public key malformed', `${vless}?encryption=none&type=tcp&security=reality&pbk=fictional#n`],
    ['unknown TLS fingerprint', `${ws}&fp=fictional#n`],
  ])('rejects VLESS %s rather than dropping the option', (_label, line) => rejects(line))

  it.each([
    ['ordinary HTTP website', 'http://edge.example.test:8080#Example'],
    ['ordinary HTTPS website', 'https://edge.example.test:443/?fixture=ok#Example'],
    ['authenticated web path', 'https://synth-user:synth-auth@edge.example.test:443/report#Example'],
    ['ambiguous credentials without a proxy port', 'https://synth-user:synth-auth@edge.example.test#Example'],
    ['unsupported scheme', 'ssh://private-token@edge.example.test:22#Fixture'],
    ['plugin command', `${ss}?plugin=synthetic.exe%3Btls#Fixture`],
    ['ambiguous plugin settings', `${ss}?plugin=${encodeURIComponent('v2ray-plugin;tls;cert=./synthetic.pem')}#Fixture`],
    ['TLS-only options on plaintext', `${vless}?type=ws&security=none&fp=chrome#Fixture`],
    ['conflicting transport aliases', `${vless}?network=ws&transport=grpc&security=tls#Fixture`],
    ['unsupported security namespace', `${vless}?tls.min-version=1.3&security=tls#Fixture`],
    ['unmapped alternate TLS settings', `${vless}?tlsSettings=unmapped&security=tls#Fixture`],
    ['unsupported active gRPC mode', `${vless}?type=grpc&mode=multi&security=tls#Fixture`],
    ['Trojan without its required security', 'trojan://synthetic-auth@edge.example.test?security=none#Fixture'],
    ['Trojan Reality on a WS link', `trojan://synthetic-auth@edge.example.test?type=ws&security=reality&pbk=${fakeKey}#Fixture`],
    ['TUIC v4 token', 'tuic://synthetic-token@edge.example.test?version=4#Fixture'],
    ['undefined relay mode', `tuic://${uuid}:synthetic-auth@edge.example.test?udp_relay_mode=other#Fixture`],
    ['AnyTLS transport conflict', 'anytls://synthetic-auth@edge.example.test?type=grpc#Fixture'],
    ['conflicting hopping lists', 'hy2://synthetic@edge.example.test:443,444?ports=443,445#Fixture'],
    ['Base64 with noncanonical tail bits', 'vmess://YR==#Fixture'],
    ['invalid Base64 UTF-8', `vmess://${Buffer.from([0xc3, 0x28]).toString('base64')}#Fixture`],
    ['duplicate decoded VMess key', `vmess://${b64(`{"id":"${uuid}","add":"node.example.test","tls":"tls","\\u0074ls":"none"}`)}`],
    ['VMess password-like label revealing UUID', vmessLink({ ps: `edge ${uuid.toUpperCase()}` })],
    ['SS Base64 userinfo in label', `${ss}#${b64url('aes-128-gcm:synthetic+pass')}`],
    ['SSR credential in fragment', `${ssr}#Edge%20synth%25auth`],
    ['SSR protocol password in fragment', `${ssr}#Edge%20synthetic-auth`],
    ['TUIC password in name', `tuic://${uuid}:synthetic-auth@edge.example.test#synthetic-auth`],
    ['HTTPS proxy login in name', 'https://synth-user:synth-auth@edge.example.test:8443#synth-user'],
    ['Hysteria2 obfuscation secret in name', `${hy2}?obfs=salamander&obfs-password=synthetic-obfs#synthetic-obfs`],
  ])('rejects %s without exposing input in the error', (_label, link) => rejects(link))

  it('distinguishes the standalone URI and field budgets from malformed links', () => {
    const prefix = `${hy2}?fixture=`
    const max = `${prefix}${'x'.repeat(8_192 - prefix.length - 2)}#n`
    expect(parse(max).name).toBe('n')
    const fields = Array.from({ length: 65 }, (_, i) => `fixture${i}=`).join('&')
    for (const link of [max + 'x', `${hy2}?${fields}#n`, `${hy2}#${'界'.repeat(1_025)}`]) {
      expect(() => parse(link)).toThrow(/^SUBSCRIPTION_LIMIT$/)
    }
  })
})
