import type { ExecFileOptionsWithBufferEncoding } from 'node:child_process'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { windowsPortQuery } from '../../../src/main/standalone/windows-ports.js'

const mocks = vi.hoisted(() => ({
  host: { platform: 'win32', env: {} as NodeJS.ProcessEnv },
  lstat: vi.fn<(path: string) => Promise<ReturnType<typeof metadata>>>(),
  realpath: vi.fn<(path: string) => Promise<string>>(),
  execFile: vi.fn<(file: string, args: string[], options: ExecFileOptionsWithBufferEncoding, callback: (error: Error | null, stdout: Buffer, stderr: Buffer) => void) => void>(),
}))
vi.mock('node:process', () => ({ default: mocks.host }))
vi.mock('node:fs/promises', () => ({ lstat: mocks.lstat, realpath: mocks.realpath }))
vi.mock('node:child_process', () => ({ execFile: mocks.execFile }))

const importCalls = mocks.lstat.mock.calls.length + mocks.realpath.mock.calls.length + mocks.execFile.mock.calls.length
const kernelRoot = '\\\\?\\GLOBALROOT\\SystemRoot'
const systemRoot = 'R:\\Windows'
const programFiles = 'R:\\Program Files'
const powershell = `${programFiles}\\PowerShell`
const stable = `${powershell}\\7`
const preferred = `${stable}\\pwsh.exe`
const system32 = `${systemRoot}\\System32`
const inboxDirectory = `${system32}\\WindowsPowerShell`
const inboxVersion = `${inboxDirectory}\\v1.0`
const inbox = `${inboxVersion}\\powershell.exe`
const port = 42123
const empty = { listeners: [], excluded: [] }
const listener = { port, pid: 43, address: '127.0.0.1', protocol: 'tcp' }
const range = { start: 43100, end: 43199 }
const privateText = 'synthetic private path, command and output'
const failure = (code: string | number | null) => Object.assign(new Error(privateText), { code, cmd: privateText, stdout: privateText, stderr: privateText })

type Kind = 'directory' | 'file' | 'link'
function metadata(kind: Kind) {
  return { isDirectory: () => kind === 'directory', isFile: () => kind === 'file', isSymbolicLink: () => kind === 'link' }
}
const entries = new Map<string, Kind | Error>()
const canonical = new Map<string, string | Error>()
const query = (ports = [port], signal = new AbortController().signal) => windowsPortQuery(ports, signal)
const snapshotBytes = (result: unknown) => Buffer.from(JSON.stringify(result), 'utf8')

beforeEach(() => {
  mocks.host.platform = 'win32'
  mocks.host.env = {
    SystemRoot: systemRoot, SYSTEMROOT: 'S:\\Windows', aliasmode_ports: privateText, PSModulePath: privateText,
    PATH: 'S:\\Synthetic', ProgramFiles: 'S:\\Synthetic', ProgramW6432: 'S:\\Synthetic',
  }
  entries.clear()
  for (const dir of [programFiles, powershell, stable, systemRoot, system32, inboxDirectory, inboxVersion]) entries.set(dir, 'directory')
  for (const file of [preferred, inbox]) entries.set(file, 'file')
  canonical.clear()
  canonical.set(kernelRoot, systemRoot)
  mocks.lstat.mockReset().mockImplementation(async (path) => {
    const entry = entries.get(path)
    if (typeof entry !== 'string') throw entry ?? new Error('unexpected lstat')
    return metadata(entry)
  })
  mocks.realpath.mockReset().mockImplementation(async (path) => {
    const result = canonical.get(path)
    if (result instanceof Error) throw result
    if (result !== undefined) return result
    if (!entries.has(path)) throw new Error('unexpected realpath')
    return path
  })
  mocks.execFile.mockReset().mockImplementation((_file, _args, _options, callback) => callback(null, snapshotBytes(empty), Buffer.alloc(0)))
})

async function expectVerificationError(result: Promise<unknown>) {
  const error: unknown = await result.catch((cause: unknown) => cause)
  expect(error).toBeInstanceOf(Error)
  expect(error).toMatchObject({ message: 'verifyFailed' })
  for (const field of ['cause', 'path', 'cmd', 'stdout', 'stderr']) expect(error).not.toHaveProperty(field)
}

function expectNoProbe() {
  expect(mocks.realpath).not.toHaveBeenCalled()
  expect(mocks.lstat).not.toHaveBeenCalled()
  expect(mocks.execFile).not.toHaveBeenCalled()
}

function reportOnce(stdout: Buffer, error: Error | null = null) {
  mocks.execFile.mockImplementationOnce((_file, _args, _options, callback) => callback(error, stdout, Buffer.alloc(0)))
}

function calledShells() { return mocks.execFile.mock.calls.map(([file]) => file) }

describe('trusted Windows PowerShell selection for the standalone port query (injected)', () => {
  it('checks the standard path at query time, ignoring inherited search paths', async () => {
    expect(importCalls).toBe(0)
    expectNoProbe()
    expect(await query()).toEqual(empty)
    expect(mocks.lstat.mock.calls).toEqual([[programFiles], [powershell], [stable], [preferred]])
    expect(mocks.realpath).toHaveBeenNthCalledWith(1, kernelRoot)
    entries.set(preferred, failure('ENOENT'))
    await query()
    expect(calledShells()).toEqual([preferred, inbox])
  })

  it.each([programFiles, powershell, stable, preferred])('only falls back to checked 5.1 for lstat ENOENT at %s', async (absent) => {
    entries.set(absent, failure('ENOENT'))
    expect(await query()).toEqual(empty)
    expect(calledShells()).toEqual([inbox])
    expect(mocks.lstat.mock.calls.slice(-5)).toEqual([[systemRoot], [system32], [inboxDirectory], [inboxVersion], [inbox]])
  })

  it.each([
    ['non-file executable', preferred, 'directory'],
    ['non-directory ancestor', stable, 'file'],
    ['executable link', preferred, 'link'],
    ['linked ancestor', powershell, 'link'],
    ['access denied', preferred, failure('EACCES')],
    ['invalid ancestor', stable, failure('ENOTDIR')],
  ] as const)('fails closed for %s before invoking a shell', async (_reason, path, entry) => {
    entries.set(path, entry)
    if (entry === 'link' && path !== preferred) entries.set(preferred, failure('ENOENT'))
    await expectVerificationError(query())
    expect(mocks.lstat).not.toHaveBeenCalledWith(inbox)
    expect(mocks.execFile).not.toHaveBeenCalled()
  })

  it.each([
    ['canonical redirection', stable, 'S:\\Synthetic\\PowerShell\\7'],
    ['unavailable canonical path after lstat', preferred, failure('ENOENT')],
    ['inaccessible canonical path', preferred, failure('EPERM')],
    ['missing kernel root', kernelRoot, failure('ENOENT')],
  ] as const)('does not treat %s as an absent installation', async (_reason, path, result) => {
    canonical.set(path, result)
    await expectVerificationError(query())
    expect(mocks.lstat).not.toHaveBeenCalledWith(inbox)
    expect(mocks.execFile).not.toHaveBeenCalled()
  })

  it.each(['link', failure('ENOENT')] as const)('refuses an unsafe or absent inbox shell even when 7 is missing', async (inboxEntry) => {
    entries.set(preferred, failure('ENOENT'))
    entries.set(inbox, inboxEntry)
    await expectVerificationError(query())
    expect(mocks.execFile).not.toHaveBeenCalled()
  })

  it.each([undefined, 'R:\\Custom\\Windows', '\\\\host\\share\\Windows', 'S:\\Windows'])('rejects an unverified SystemRoot (%s)', async (root) => {
    mocks.host.env.SystemRoot = root
    await expectVerificationError(query())
    expect(mocks.lstat).not.toHaveBeenCalled()
    expect(mocks.execFile).not.toHaveBeenCalled()
  })

  it('rejects non-Windows before probing', async () => {
    mocks.host.platform = 'linux'
    await expectVerificationError(query())
    expectNoProbe()
  })
})

describe('standalone port-only observation (injected process and filesystem)', () => {
  it('uses one fixed UTF-16LE command for both editions, with only scoped port data and preserved arrays', async () => {
    const scripts = new Set<string>()
    for (const [shell, modules] of [[preferred, stable], [inbox, inboxVersion]]) {
      if (shell === inbox) entries.set(preferred, failure('ENOENT'))
      for (const { ports, result } of [
        { ports: [port], result: empty },
        { ports: [port], result: { listeners: [listener], excluded: [range] } },
        { ports: [port, 65535], result: { listeners: [listener, { port: 65535, pid: 0, address: '::', protocol: 'udp' }], excluded: [range, { start: 1, end: 1 }] } },
      ]) {
        reportOnce(snapshotBytes(result))
        const before = mocks.execFile.mock.calls.length
        const signal = new AbortController().signal
        expect(await query(ports, signal)).toEqual(result)
        expect(mocks.execFile).toHaveBeenCalledTimes(before + 1)
        const [file, args, options] = mocks.execFile.mock.calls[before]
        expect(file).toBe(shell)
        expect(args).toHaveLength(5)
        expect(args.slice(0, 4)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand'])
        expect(options).toMatchObject({ shell: false, windowsHide: true, timeout: 4_000, maxBuffer: 8 * 1024 * 1024, encoding: 'buffer', signal })
        expect(options.env).toEqual({
          SystemRoot: systemRoot, ALIASMODE_PORTS: JSON.stringify({ ports }), PSModulePath: `${modules}\\Modules;${inboxVersion}\\Modules`,
        })
        scripts.add(Buffer.from(args[4], 'base64').toString('utf16le'))
      }
    }
    expect(scripts.size).toBe(1)
    const [command] = scripts
    expect(command).toContain('$ports=@((ConvertFrom-Json $env:ALIASMODE_PORTS).ports)')
    expect(command).toContain('MSFT_NetTCPConnection')
    expect(command).toContain('MSFT_NetUDPEndpoint')
    expect(command).toContain('show excludedportrange')
    expect(command).toContain('[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)')
    expect(command).not.toMatch(/Win32_Process|ParentProcessId|CommandLine|ExecutablePath|42123/)
  })

  it('requests a console-free inner process for all four fixed netsh probes', async () => {
    expect(await query()).toEqual(empty)
    const [, args] = mocks.execFile.mock.calls[0]
    const command = Buffer.from(args[4], 'base64').toString('utf16le')
    expect(command).toMatch(/\.CreateNoWindow\s*=\s*\$true\b/)
    expect(command).toMatch(/\.UseShellExecute\s*=\s*\$false\b/)
    expect(command).toContain(".FileName=$env:SystemRoot+'\\System32\\netsh.exe'")
    expect(command).toContain("foreach($family in @('ipv4','ipv6')){foreach($proto in @('tcp','udp')){")
    expect(command).toContain("'interface {0} show excludedportrange protocol={1}' -f $family,$proto")
    expect(command).not.toMatch(/&[^\r\n]*netsh\.exe/i)
  })

  it('drains both netsh streams within the query budget and only parses output on successful exit', async () => {
    expect(await query()).toEqual(empty)
    const [, args, options] = mocks.execFile.mock.calls[0]
    const command = Buffer.from(args[4], 'base64').toString('utf16le')
    expect(options.timeout).toBe(4_000)
    expect(command).toMatch(/\.RedirectStandardOutput\s*=\s*\$true\b/)
    expect(command).toMatch(/\.RedirectStandardError\s*=\s*\$true\b/)
    expect(command).toMatch(/\.ReadToEndAsync\(\)[\s\S]+\.CopyToAsync\(\[IO\.Stream\]::Null\)[\s\S]+\.WaitForExit\(\[int\]\$left\)/)
    expect(command).toMatch(/::WaitAll\([^\r\n]+\) -or \$\w+\.ExitCode -ne 0\)\{throw 'query failed'\}[\s\S]+\.Result -split/)
    expect(command).toMatch(/finally\s*\{[\s\S]+\$started -and !\$\w+\.HasExited\)\{\$\w+\.Kill\(\);\$null=\$\w+\.WaitForExit\(100\)\}[\s\S]+\.Dispose\(\)/)
  })

  it.each([
    { name: 'empty', ports: [] }, { name: 'duplicate', ports: [1, 1] }, { name: 'zero', ports: [0] },
    { name: 'negative', ports: [-1] }, { name: 'out of range', ports: [65536] },
    { name: 'fractional', ports: [1.5] }, { name: 'non-finite', ports: [NaN] },
    { name: 'not a number', ports: ['1'] as unknown as number[] }, { name: 'sparse', ports: Array<number>(1) },
    { name: 'excess count', ports: Array<number>(513).fill(1) },
  ])('rejects $name port input before probing', async ({ ports }) => {
    await expectVerificationError(query(ports))
    expectNoProbe()
  })

  it('snapshots the maximum 512 validated ports before asynchronous preflight', async () => {
    const ports = Array.from({ length: 512 }, (_, index) => index + 1)
    const expected = JSON.stringify({ ports })
    const pending = query(ports)
    ports[0] = 0
    expect(await pending).toEqual(empty)
    expect(mocks.execFile.mock.calls[0][2].env?.ALIASMODE_PORTS).toBe(expected)
  })

  it.each([
    ['launch ENOENT', failure('ENOENT')], ['nonzero exit', failure(1)],
    ['timeout', Object.assign(failure(null), { killed: true, signal: 'SIGTERM' })],
    ['output limit', failure('ERR_CHILD_PROCESS_STDIO_MAXBUFFER')],
  ] as const)('redacts %s and never retries or changes shells after selection', async (_reason, error) => {
    reportOnce(snapshotBytes(empty), error)
    await expectVerificationError(query())
    expect(calledShells()).toEqual([preferred])
    expect(mocks.lstat).not.toHaveBeenCalledWith(inbox)
    expect(await query()).toEqual(empty)
    expect(calledShells()).toEqual([preferred, preferred])
  })

  it('also sanitizes a synchronous launch failure of the selected inbox shell', async () => {
    entries.set(preferred, failure('ENOENT'))
    mocks.execFile.mockImplementationOnce(() => { throw failure('EACCES') })
    await expectVerificationError(query())
    expect(calledShells()).toEqual([inbox])
  })

  it.each([
    ['malformed JSON', Buffer.from(privateText)],
    ['non-port data', snapshotBytes({ ...empty, processes: [] })],
    ['scalar listener response', snapshotBytes({ ...empty, listeners: listener })],
    ['invalid listener', snapshotBytes({ ...empty, listeners: [{ ...listener, port: 0 }] })],
    ['unrequested listener', snapshotBytes({ ...empty, listeners: [{ ...listener, port: 43200 }] })],
    ['oversized listener array', snapshotBytes({ ...empty, listeners: Array(4097).fill(listener) })],
    ['inverted range', snapshotBytes({ ...empty, excluded: [{ start: 500, end: 100 }] })],
    ['invalid UTF-8 in an otherwise valid response', Buffer.concat([
      Buffer.from(`{"listeners":[{"port":${port},"pid":1,"protocol":"tcp","address":"`),
      Buffer.from([0xff]), Buffer.from('"}],"excluded":[]}'),
    ])],
  ] as const)('fails closed for %s without invoking any shell again', async (_reason, stdout) => {
    reportOnce(stdout)
    await expectVerificationError(query())
    expect(calledShells()).toEqual([preferred])
    expect(mocks.lstat).not.toHaveBeenCalledWith(inbox)
  })

  it('short circuits an already cancelled query', async () => {
    await expectVerificationError(query([port], AbortSignal.abort()))
    expectNoProbe()
  })

  it('does not start a child when cancelled during shell selection', async () => {
    const cancel = new AbortController()
    mocks.realpath.mockImplementationOnce(async () => { cancel.abort(); return systemRoot })
    await expectVerificationError(query([port], cancel.signal))
    expect(mocks.execFile).not.toHaveBeenCalled()
  })

  it('passes cancellation to the single selected child and redacts its error', async () => {
    const cancel = new AbortController()
    mocks.execFile.mockImplementationOnce((_file, _args, options, callback) => {
      options.signal?.addEventListener('abort', () => callback(failure('ABORT_ERR'), snapshotBytes(empty), Buffer.alloc(0)), { once: true })
      cancel.abort()
    })
    await expectVerificationError(query([port], cancel.signal))
    expect(calledShells()).toEqual([preferred])
    expect(mocks.execFile.mock.calls[0][2].signal).toBe(cancel.signal)
    expect(mocks.lstat).not.toHaveBeenCalledWith(inbox)
  })
})
