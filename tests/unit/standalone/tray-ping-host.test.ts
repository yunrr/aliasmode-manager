import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { ExecFileOptionsWithBufferEncoding, SpawnOptions } from 'node:child_process'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createWindowsHost } from '../../../src/main/standalone/windows.js'

const io = vi.hoisted(() => ({
  process: { platform: 'win32', env: { SystemRoot: 'R:\\Windows' } },
  lstat: vi.fn<(path: string) => Promise<ReturnType<typeof stat>>>(),
  realpath: vi.fn<(path: string) => Promise<string>>(),
  open: vi.fn(),
  spawn: vi.fn<(path: string, args: string[], options: SpawnOptions) => ReturnType<typeof supervisor>>(),
  execFile: vi.fn<(path: string, args: string[], options: ExecFileOptionsWithBufferEncoding,
    callback: (error: Error | null, stdout: Buffer, stderr: Buffer) => void) => void>(),
}))
vi.mock('node:process', () => ({ default: io.process }))
vi.mock('node:fs/promises', () => ({ lstat: io.lstat, realpath: io.realpath, open: io.open }))
vi.mock('node:child_process', () => ({ spawn: io.spawn, execFile: io.execFile }))

const systemRoot = 'R:\\Windows'
const rootAlias = '\\\\?\\GLOBALROOT\\SystemRoot'
const inbox = `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
const preferred = 'R:\\Program Files\\PowerShell\\7\\pwsh.exe'
const file = 'R:\\Synthetic Core\\mihomo-windows-amd64-v3.exe'
const versioned = 'R:\\Synthetic Core\\mihomo-windows-amd64-v3-v1.19.35.exe'
const home = 'R:\\Synthetic Manager\\standalone'
const config = '# synthetic fixture\nmode: rule\n'
const input = `${Buffer.from(config, 'utf8').toString('base64')}\n`
const port = 53210
const plan = { config, ports: [port], fingerprint: 'synthetic' }
const signal = () => new AbortController().signal
const pe = Buffer.alloc(1024)
pe.writeUInt16LE(0x5a4d, 0)
pe.writeUInt32LE(64, 0x3c)
pe.writeUInt32LE(0x4550, 64)
pe.writeUInt16LE(0x8664, 68)
pe.writeUInt16LE(1, 70)
pe.writeUInt16LE(240, 84)
pe.writeUInt16LE(0x22, 86)
pe.writeUInt16LE(0x20b, 88)
pe.writeUInt32LE(512, 104)
pe.writeUInt16LE(3, 156)
pe.writeUInt32LE(512, 344)
pe.writeUInt32LE(512, 348)
const digest = createHash('sha256').update(pe).digest('hex')
const stat = (isFile: boolean) => ({
  size: pe.length, ino: 101, dev: 11, mtimeMs: 9,
  isFile: () => isFile, isDirectory: () => !isFile, isSymbolicLink: () => false,
})

type Failure = 'pin' | 'job' | 'early-image-exit'
function supervisor(failure?: Failure) {
  const child = new EventEmitter()
  const stdout = new EventEmitter()
  const frame = (line: string) => stdout.emit('data', Buffer.from(line, 'latin1'))
  let closed = false
  const close = (code: number) => {
    if (closed) return
    closed = true
    child.emit('exit', code, null)
    stdout.emit('end')
    child.emit('close', code, null)
  }
  let pinned = false
  const write = vi.fn((line: string, done: (error?: Error) => void) => {
    if (!pinned) {
      pinned = true
      if (failure === 'pin') close(1)
      else { frame('pin'); frame('ned\r\n') }
    } else if (line === 'check\n' || line === 'start\n') {
      if (failure === 'job') close(1)
      else frame('core 123\r\n')
    } else if (line === input) frame('fed\r\n')
    else if (line === 'result\n') {
      if (failure === 'early-image-exit') close(1) // no proven config rejection marker
      else frame('valid\r\n')
    } else if (line === 'release\n') {
      done()
      close(0)
      return
    } else if (line === 'prove\n') frame('live\r\n')
    else throw new Error('unexpected synthetic control frame')
    done()
  })
  return Object.assign(child, {
    stdout, stdin: Object.assign(new EventEmitter(), { write, end: vi.fn(() => close(0)) }), kill: vi.fn(),
  })
}

const defaultImage = { path: file, sha256: digest }
const emptyPorts = { listeners: [], excluded: [] }
const verifiedPorts = { listeners: [{ port, pid: 123, address: '127.0.0.1', protocol: 'tcp' }], excluded: [] }
const snapshot = (data: unknown) => Buffer.from(JSON.stringify(data), 'utf8')
const received = (driver: ReturnType<typeof supervisor>) => driver.stdin.write.mock.calls.slice(1).map(([line]) => line)

beforeEach(() => {
  io.lstat.mockReset().mockImplementation(async path => {
    if (path === 'R:\\Program Files') throw Object.assign(new Error('synthetic missing PowerShell 7'), { code: 'ENOENT' })
    return stat([inbox, preferred, file, versioned].includes(path))
  })
  io.realpath.mockReset().mockImplementation(async path => path === rootAlias ? systemRoot : path)
  io.open.mockReset().mockResolvedValue({
    stat: async () => stat(true), close: async () => {},
    read: async (buffer: Buffer, offset: number, length: number, position: number) => ({
      bytesRead: pe.copy(buffer, offset, position, position + length),
    }),
  })
  io.spawn.mockReset().mockImplementation(() => { throw new Error('unexpected extra helper') })
  io.execFile.mockReset().mockImplementation((_exe, _args, _opts, report) => report(null, snapshot(emptyPorts), Buffer.alloc(0)))
})

describe('standalone Ping Windows host boundaries (no native processes or filesystem)', () => {
  it.each([file, versioned])('accepts the v3 name but still requires pin and a matching x64 image digest: %s', async path => {
    io.spawn.mockReturnValueOnce(supervisor())
    await expect(createWindowsHost(home).inspect(path)).resolves.toEqual({ path, sha256: digest })
    expect(io.spawn.mock.calls.map(([exe]) => exe)).toEqual([inbox])
    expect(io.open).toHaveBeenCalledExactlyOnceWith(path, 'r')
    expect(io.execFile).not.toHaveBeenCalled()
  })

  it('checks then starts a v3 candidate through the trusted fallback, verifies listeners and proves liveness', async () => {
    const checker = supervisor(), launcher = supervisor()
    io.spawn.mockReturnValueOnce(checker).mockReturnValueOnce(launcher)
    io.execFile.mockImplementationOnce((_e, _a, _o, report) => report(null, snapshot(emptyPorts), Buffer.alloc(0)))
      .mockImplementationOnce((_e, _a, _o, report) => report(null, snapshot(verifiedPorts), Buffer.alloc(0)))
    const host = createWindowsHost(home)
    await expect(host.checkPingConfig(defaultImage, plan, signal())).resolves.toBe('valid')
    expect(io.execFile).not.toHaveBeenCalled() // no listener or probe in -t mode
    const owned = await host.launch(defaultImage, plan, signal())
    try {
      expect(received(checker)).toEqual(['check\n', input, 'result\n', 'release\n'])
      expect(received(launcher)).toEqual(['start\n', input, 'prove\n'])
      expect(owned.alive()).toBe(true)
      expect(io.execFile.mock.calls.map(([exe]) => exe)).toEqual([inbox, inbox])
      for (const [exe, args, options] of io.spawn.mock.calls) {
        expect(exe).toBe(inbox)
        expect(args.slice(0, -1)).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand'])
        expect([exe, ...args].join(' ').length).toBeLessThan(32_767)
        expect(options).toMatchObject({ shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], cwd: systemRoot })
        const script = Buffer.from(args[4], 'base64').toString('utf16le')
        expect(script).toContain("$mode=if($check){' -t'}else{''}")
        expect(script).toContain("'{0}{1}{0}{3} -d {0}{2}{0} -f -'")
        expect(script).toContain('0x0002000d') // atomic JOB_LIST, not post-launch attachment
        expect(script).not.toContain(file)
        expect(script).not.toContain(config)
      }
    } finally { await owned.stop() }
    expect(owned.alive()).toBe(false)
  })

  it('does not send either creation command if the pin is present but the digest changed', async () => {
    const driver = supervisor()
    io.spawn.mockReturnValueOnce(driver)
    await expect(createWindowsHost(home).checkPingConfig({ path: file, sha256: '0'.repeat(64) }, plan, signal()))
      .rejects.toThrow(/^coreChanged$/)
    expect(received(driver)).toEqual([])
    expect(driver.stdin.end).toHaveBeenCalledOnce()
    expect(io.spawn).toHaveBeenCalledOnce()
  })

  it.each([
    { fault: 'pin', code: 'coreChanged', frames: [] },
    { fault: 'job', code: 'launchFailed', frames: ['check\n'] },
    { fault: 'early-image-exit', code: 'launchFailed', frames: ['check\n', input, 'result\n'] },
  ] as const)('fails distinctly at $fault without granting release, bypassing trust, or trying another shell', async ({ fault, code, frames }) => {
    const driver = supervisor(fault)
    io.spawn.mockReturnValueOnce(driver)
    await expect(createWindowsHost(home).checkPingConfig(defaultImage, plan, signal())).rejects.toThrow(new RegExp(`^${code}$`))
    expect(received(driver)).toEqual(frames)
    if (fault === 'pin') expect(io.open).not.toHaveBeenCalled()
    expect(io.spawn.mock.calls.map(([exe]) => exe)).toEqual([inbox])
    expect(io.execFile).not.toHaveBeenCalled()
  })
})
