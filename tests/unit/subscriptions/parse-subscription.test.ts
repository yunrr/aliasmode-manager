import { describe, expect, it, vi } from 'vitest'
import { parseSubscription } from '../../../src/main/subscriptions/parse-subscription.js'

const endpoint = 'hy2://test@node.example.test:443'
const one = `${endpoint}#合成`
const encode = (text: string) => Buffer.from(text).toString('base64')
// Align the synthetic UTF-8 bytes so both non-alphanumeric alphabet symbols and padding are exercised.
const unicodeName = 'AA🧾BB🧿x'
const standard = encode(`${endpoint}#${unicodeName}`)
const urlSafe = Buffer.from(`${endpoint}#${unicodeName}`).toString('base64url')

describe('subscription content selection and envelope', () => {
  it('accepts both distinct alphabets, optional correct padding and ASCII wrapping', () => {
    expect(standard).toMatch(/\+.*\/.*==$/)
    expect(urlSafe).toMatch(/-.*_/)
    for (const encoded of [standard, standard.slice(0, -2), urlSafe, `${urlSafe}==`]) {
      const wrapped = ` \t${encoded.slice(0, 10)}\r\n${encoded.slice(10)}\n`
      expect(parseSubscription(wrapped).proxies.map(({ name }) => name)).toEqual([unicodeName])
    }
  })

  it.each([
    ['mixed alphabets', standard.replace('+', '-')],
    ['bad character', `${standard.slice(0, 5)}!${standard.slice(5)}`],
    ['nonzero unused tail bits', standard.replace(/A==$/, 'B==')],
    ['too much padding', `${standard}=`],
    ['partial padding', standard.slice(0, -1)],
    ['padding in the middle', `${standard.slice(0, 5)}=${standard.slice(5)}`],
    ['impossible data length', 'A'],
    ['empty payload', '\t\r\n '],
    ['no links after decoding', encode('\r\n \n')],
    ['nested Base64', encode(encode(one))],
    ['malformed UTF-8', Buffer.concat([Buffer.from(one), Buffer.from([0xc3, 0x28])]).toString('base64')],
    ['arbitrary text', 'not a subscription'],
    ['JSON error with a URI in the text', JSON.stringify({ message: 'Unauthorized', example: one })],
    ['YAML scalar that happens to contain a URI line', `notice: |\n  ${one}`],
    ['authentication text with a sample URI', `HTTP/1.1 403 Forbidden\n${one}`],
    ['ambiguous mixed documents', `${one}\nproxy-providers: {bad: {type: file, path: local.yaml}}`],
    ['ambiguous quoted YAML key', `${one}\n"proxy-\\u0070roviders": {bad: {type: file, path: local.yaml}}`],
  ])('rejects %s without content-dependent diagnostics', (_label, text) => {
    expect(() => parseSubscription(text)).toThrow(/^SUBSCRIPTION_FORMAT$/)
  })

  it('imports a plain or wrapped URI list with BOM, CRLF, comments and counted bad rows', () => {
    const list = `\uFEFF \r\n# synthetic comment\r\nunknown://fixture\r\n\t${one} \t\r\nbad row\r\n${endpoint}#other\r\nhy2://\r\n`
    for (const text of [list, encode(list), Buffer.from(list).toString('base64url')]) {
      const result = parseSubscription(text)
      expect(result.proxies.map(({ name }) => name)).toEqual(['合成', 'other'])
      expect(result.groups).toEqual([])
      expect(result.skippedCount).toBe(3)
      expect(result).not.toHaveProperty('providerUrls')
    }
    expect(parseSubscription(one)).not.toHaveProperty('skippedCount')
    expect(parseSubscription(`\uFEFF${encode(one)}`).proxies).toHaveLength(1)
  })

  it.each([
    'unknown://fixture\nhy2://',
    'https://example.net/ordinary-web-page',
  ])('classifies a URI list with no recognizable nodes as empty (%s)', (list) => {
    for (const text of [list, encode(list)]) expect(() => parseSubscription(text)).toThrow(/^SUBSCRIPTION_EMPTY$/)
  })

  it.each([
    `\uFEFF\r\n<!-- synthetic auth page -->\r\n<!DOCTYPE html>\r\n${one}\r\n</html>`,
    `<form action="/login">\n${one}\n</form>`,
    `Please authenticate <form action="/login">\n${one}\nContinue here </form>`,
    `${one}\n<HTML><BODY>Sign in</BODY></HTML>`,
    `${one}\r<!DOCTYPE HTML>\n${one}`,
  ])('rejects HTML even when a valid URI is on its own line', (html) => {
    for (const text of [html, encode(html)]) expect(() => parseSubscription(text)).toThrow(/^SUBSCRIPTION_HTML$/)
  })

  it('uses one YAML/JSON path, also inside Base64, without falling back after a YAML error', () => {
    const proxies = [{ name: 'Example', type: 'ss', server: 'node.example.test', port: 443, cipher: 'aes-128-gcm', password: 'fictional' }]
    const expected = { proxies, groups: [] }
    const yaml = `\uFEFF# synthetic\r\nnotice: "<form>only a scalar</form>"\r\nproxies: ${JSON.stringify(proxies)}`
    const json = JSON.stringify({ notice: '<form>only a scalar</form>', proxies })
    for (const text of [yaml, json, encode(yaml), encode(json)]) expect(parseSubscription(text)).toEqual(expected)
    const broken = `proxies: ${JSON.stringify(proxies)}\n${one}\nignored: [broken`
    for (const text of [broken, encode(broken)]) expect(() => parseSubscription(text)).toThrow(/^SUBSCRIPTION_FORMAT$/)
  })

  it('counts bad rows and duplicate names towards the 5000-candidate limit', () => {
    const maximum = `${one}\n`.repeat(3) + 'unknown://fixture\n'.repeat(4_997) + '# not a candidate\n'
    for (const text of [maximum, encode(maximum)]) {
      expect(parseSubscription(text)).toMatchObject({ proxies: [{ name: '合成' }, { name: '合成' }, { name: '合成' }], skippedCount: 4_997 })
    }
    expect(() => parseSubscription(encode(maximum + 'another bad row'))).toThrow(/^SUBSCRIPTION_LIMIT$/)
    const complete = `${one}\n`.repeat(5_000)
    expect(parseSubscription(encode(complete)).proxies).toHaveLength(5_000)
    expect(() => parseSubscription(encode(complete + one))).toThrow(/^SUBSCRIPTION_LIMIT$/)
  })

  it('bounds individual lines and their query field count', () => {
    const prefix = `${endpoint}?fixtureNote=`
    const exact = `${prefix}${'x'.repeat(8_192 - prefix.length - 2)}#n`
    expect(parseSubscription(encode(exact)).proxies[0].name).toBe('n')
    expect(() => parseSubscription(encode(exact + 'x'))).toThrow(/^SUBSCRIPTION_LIMIT$/)
    const query = Array.from({ length: 65 }, (_, i) => `fixture${i}=`).join('&')
    expect(() => parseSubscription(encode(`${one}\n${endpoint}?${query}#n`))).toThrow(/^SUBSCRIPTION_LIMIT$/)
  })

  it('checks the processing budget during long decoded lists and propagates the checkpoint failure', () => {
    const short = vi.fn()
    parseSubscription(encode(one), short)
    const cancelled = new Error('test checkpoint stopped parsing')
    let checkpoints = 0
    const checkpoint = () => { if (++checkpoints > short.mock.calls.length) throw cancelled }
    expect(() => parseSubscription(encode(`${one}\n`.repeat(1_000)), checkpoint)).toThrow(cancelled)
  })
})
