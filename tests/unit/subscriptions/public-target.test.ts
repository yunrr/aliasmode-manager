import { afterEach, describe, expect, it, vi } from 'vitest'
import { parsePublicTarget, resolveAddresses, selectPublicAddress } from '../../../src/main/subscriptions/public-target.js'

const dns = vi.hoisted(() => ({
  resolve4: vi.fn<(hostname: string) => Promise<string[]>>(),
  resolve6: vi.fn<(hostname: string) => Promise<string[]>>(),
  cancel: vi.fn<() => void>(),
}))

vi.mock('node:dns/promises', () => ({ Resolver: class {
  resolve4 = dns.resolve4
  resolve6 = dns.resolve6
  cancel = dns.cancel
} }))

afterEach(() => vi.resetAllMocks())

const v4 = { address: '1.1.1.1', family: 4 }
const v6 = { address: '2606:4700:4700::1111', family: 6 }

describe('public subscription address policy (no DNS or requests)', () => {
  it('retains the HTTPS origin and query while canonicalizing a DNS name', () => {
    const { url, hostname, literal } = parsePublicTarget('HTTPS://BÜCHER.example.net.:9443/a?fixture=%2F')
    expect(hostname).toBe('xn--bcher-kva.example.net')
    expect(url.host).toBe('xn--bcher-kva.example.net.:9443')
    expect(url.pathname + url.search).toBe('/a?fixture=%2F')
    expect(literal).toBeNull()
  })

  it.each([v4, v6])('accepts a canonical public address of family $family', (address) => {
    const host = address.family === 6 ? `[${address.address}]` : address.address
    expect(parsePublicTarget(`https://${host}/fixture`).literal).toEqual(address)
    expect(selectPublicAddress([address])).toEqual(address)
  })

  it.each([
    'http://fixture.example.net/', 'https:/fixture.example.net', 'https:///fixture.example.net',
    'https://fixture@fixture.example.net/', 'https://@fixture.example.net/',
    'https://fixture.example.net/#', 'https://fixture.example.net\\path',
    'https://fixture.example.net/\tpath', 'https://fixture.example.net/\u202epath',
    ' https://fixture.example.net', 'https://fixture.example.net/%0a',
    'https://fixture%2eexample.net', 'https://fixture.example.net:', 'https://fixture.example.net:0',
    'https://fixture.example.net:65536', 'https://localhost', 'https://host.local',
    'https://fixture.home.arpa', 'https://-fixture.example.net',
    'https://1.1.1', 'https://0x01010101', 'https://0177.0.0.1',
    'https://127.0.0.1', 'https://[::1]', 'https://[::ffff:1.1.1.1]',
    `https://fixture.example.net/${'x'.repeat(8192)}`,
  ].map((input, index) => ({ index, input })))('rejects invalid URL form $index', ({ input }) => {
    expect(() => parsePublicTarget(input)).toThrow('SUBSCRIPTION_URL')
  })

  it.each([
    [4, '0.2.3.4'], [4, '10.4.3.2'], [4, '100.64.0.1'], [4, '127.1.2.3'],
    [4, '169.254.10.1'], [4, '172.31.0.1'], [4, '192.0.0.9'], [4, '192.0.2.1'],
    [4, '192.168.10.1'], [4, '198.19.0.1'], [4, '198.51.100.1'], [4, '203.0.113.1'],
    [4, '224.0.0.1'], [4, '240.0.0.1'], [4, '255.255.255.255'],
    [6, '::'], [6, '::1'], [6, '::ffff:1.1.1.1'], [6, '::ffff:7f00:1'], [6, '64:ff9b::101:101'],
    [6, '100::1'], [6, '2001::1'], [6, '2001:2::1'], [6, '2001:db8::1'], [6, '2002::1'],
    [6, '3fff::1'], [6, 'fc00::1'], [6, 'fe80::1%3'], [6, 'fec0::1'], [6, 'ff02::1'],
    [6, '1.1.1.1'], [4, 'not-an-address'],
  ] as const)('rejects the entire mixed answer when family %i address %s is unsafe', (family, address) => {
    expect(() => selectPublicAddress([v4, v6, { family, address }])).toThrow('SUBSCRIPTION_URL')
  })

  it('uses the first of validated answers and fails if there are none', () => {
    expect(selectPublicAddress([v6, v4])).toBe(v6)
    expect(() => selectPublicAddress([])).toThrow('SUBSCRIPTION_FETCH')
  })
})

describe('DNS adapter with a simulated Resolver', () => {
  it('requests both families using absolute names and waits for the second family', async () => {
    let releaseAAAA!: (addresses: string[]) => void
    dns.resolve4.mockResolvedValueOnce([v4.address])
    dns.resolve6.mockImplementationOnce(() => new Promise((resolve) => { releaseAAAA = resolve }))
    let settled = false
    const pending = resolveAddresses('fixture.example.net', new AbortController().signal)
      .finally(() => { settled = true })
    expect(dns.resolve4).toHaveBeenCalledExactlyOnceWith('fixture.example.net.')
    expect(dns.resolve6).toHaveBeenCalledExactlyOnceWith('fixture.example.net.')
    await Promise.resolve()
    expect(settled).toBe(false)
    releaseAAAA([v6.address])
    expect(await pending).toEqual([v4, v6])
  })

  it('permits a missing record family but does not ignore an unconfirmed family', async () => {
    dns.resolve4.mockResolvedValue([v4.address])
    dns.resolve6.mockRejectedValueOnce(Object.assign(new Error('fixture'), { code: 'ENODATA' }))
    expect(await resolveAddresses('fixture.example.net', new AbortController().signal)).toEqual([v4])
    dns.resolve6.mockRejectedValueOnce(Object.assign(new Error('fixture'), { code: 'ETIMEOUT' }))
    await expect(resolveAddresses('fixture.example.net', new AbortController().signal)).rejects.toMatchObject({ code: 'ETIMEOUT' })
  })

  it('cancels in-flight DNS and leaves the next lookup unaffected', async () => {
    let rejectV4!: (error: Error) => void
    dns.resolve4.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectV4 = reject }))
    dns.resolve6.mockResolvedValue([v6.address])
    dns.cancel.mockImplementationOnce(() => rejectV4(Object.assign(new Error('fixture'), { code: 'ECANCELLED' })))
    const controller = new AbortController()
    const pending = resolveAddresses('fixture.example.net', controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'ECANCELLED' })
    expect(dns.cancel).toHaveBeenCalled()
    dns.resolve4.mockResolvedValueOnce([v4.address])
    expect(await resolveAddresses('fixture.example.net', new AbortController().signal)).toEqual([v4, v6])
  })
})
