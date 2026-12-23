import { describe, expect, it } from 'vitest'
import { parseSubscription } from '../../../src/main/subscriptions/parse-subscription.js'

const trojan = 'trojan://fixture-password@edge.example.test:443#Retained'
const prose = 'not a node: discarded text'
const yamlProxy = { name: 'Yaml node', type: 'trojan', server: 'yaml.example.test', port: 443, password: 'fixture-password' }
const yamlList = `proxies: ${JSON.stringify([yamlProxy])}`

describe.each(['plain', 'Base64'])('%s subscription classification', (encoding) => {
  const parse = (text: string) => parseSubscription(encoding === 'Base64' ? Buffer.from(text).toString('base64') : text)

  it.each([
    ['before', `${prose}\n${trojan}`],
    ['after', `${trojan}\n${prose}`],
  ])('keeps the node and counts prose %s it as skipped', (_, text) => {
    expect(parse(text)).toMatchObject({
      proxies: [{ type: 'trojan', name: 'Retained', server: 'edge.example.test', port: 443 }],
      groups: [],
      skippedCount: 1,
    })
  })

  it('ignores comments and blank lines in a URI list with BOM and CRLF', () => {
    const text = `\uFEFF# proxy-providers: example\r\n\r\n  ${prose}\r\n  # <html>and Authentication required</html>\r\n  ${trojan}\t\r\n`
    expect(parse(text)).toMatchObject({ proxies: [{ name: 'Retained' }], skippedCount: 1 })
  })

  it('uses the YAML document, not URIs or HTML inside ignored scalars', () => {
    const text = `notice: "<form>ignored</form>"\nexample: |\n  ${trojan}\n${yamlList}`
    expect(parse(text)).toEqual({ proxies: [yamlProxy], groups: [] })
  })

  it.each([
    ['block scalar', 'notice: |'],
    ['plain scalar continuation', 'notice: example'],
  ])('does not import a URI inside an ignored %s', (_, heading) => {
    expect(() => parse(`${heading}\n  ${trojan}`)).toThrow(/^SUBSCRIPTION_FORMAT$/)
  })

  it.each([
    ['YAML proxies', yamlList, /^SUBSCRIPTION_FORMAT$/],
    ['escaped YAML provider key', '"proxy-\\u0070roviders": {bad: {type: file, path: fixture.yaml}}', /^SUBSCRIPTION_FORMAT$/],
    ['HTML form', '<form action="/login">Sign in</form>', /^SUBSCRIPTION_HTML$/],
    ['authentication status', 'Authentication required: synthetic fixture', /^SUBSCRIPTION_FORMAT$/],
  ])('rejects %s alongside a valid URI', (_, other, failure) => {
    for (const text of [`${other}\r${trojan}`, `${trojan}\r${other}`, `${prose}\r${other}\r${trojan}`]) {
      expect(() => parse(text)).toThrow(failure)
    }
  })

  it('enforces the candidate limit including skipped prose', () => {
    const text = `${prose}\n`.repeat(4_999) + trojan
    expect(parse(text)).toMatchObject({ proxies: [{ name: 'Retained' }], skippedCount: 4_999 })
    expect(() => parse(`${text}\n${prose}`)).toThrow(/^SUBSCRIPTION_LIMIT$/)
  })

  it('enforces the line limit even when oversized prose comes first', () => {
    const tooLong = prose.padEnd(8_193, 'x')
    expect(() => parse(`${tooLong}\n${trojan}`)).toThrow(/^SUBSCRIPTION_LIMIT$/)
    expect(() => parse(`${trojan}\n${tooLong}`)).toThrow(/^SUBSCRIPTION_LIMIT$/)
  })
})
