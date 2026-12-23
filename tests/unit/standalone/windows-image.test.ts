import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { localImagePath } from '../../../src/main/standalone/windows-image.js'
import { connectWindowsImage } from '../../../src/main/standalone/windows-launch.js'

const mocks = vi.hoisted(() => ({
  realpath: vi.fn(), lstat: vi.fn(), open: vi.fn(), spawn: vi.fn(), shell: vi.fn(),
}))
vi.mock('node:fs/promises', () => ({ realpath: mocks.realpath, lstat: mocks.lstat, open: mocks.open }))
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }))
vi.mock('../../../src/main/standalone/windows-powershell.js', () => ({
  checkedWindowsPowerShell: mocks.shell, fixedPowerShellArgs: (script: string) => ['-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
}))

const root = 'R:\\Windows'
const file = 'R:\\合成\\mihomo-windows-amd64-v3-v1.19.35.exe'
const pe = Buffer.alloc(1024)
pe.writeUInt16LE(0x5a4d, 0)
pe.writeUInt32LE(64, 0x3c)
pe.writeUInt32LE(0x4550, 64)
pe.writeUInt16LE(0x8664, 68)
pe.writeUInt16LE(1, 70)
pe.writeUInt16LE(240, 84)
pe.writeUInt16LE(0x22, 86)
pe.writeUInt16LE(0x20b, 88)
pe.writeUInt32LE(512, 88 + 16)
pe.writeUInt16LE(3, 88 + 68)
pe.writeUInt32LE(512, 88 + 240 + 16)
pe.writeUInt32LE(512, 88 + 240 + 20)
const stat = { size: pe.length, isFile: () => true, isSymbolicLink: () => false, ino: 11, dev: 5, mtimeMs: 99 }

const io = () => {
  const child = new EventEmitter()
  const stdout = new EventEmitter()
  return Object.assign(child, {
    stdout, kill: vi.fn(),
    stdin: Object.assign(new EventEmitter(), {
      write: vi.fn(() => queueMicrotask(() => stdout.emit('data', Buffer.from('pinned\r\n')))),
      end: vi.fn(() => child.emit('close')),
    }),
  })
}
let helper: ReturnType<typeof io>
const close = vi.fn()
const read = vi.fn()

beforeEach(() => {
  helper = io()
  mocks.spawn.mockReset().mockReturnValue(helper)
  mocks.shell.mockReset().mockResolvedValue({ executable: `${root}\\System32\\PowerShell.exe`, systemRoot: root })
  mocks.realpath.mockReset().mockResolvedValue(file)
  mocks.lstat.mockReset().mockResolvedValue(stat)
  close.mockReset().mockResolvedValue(undefined)
  read.mockReset().mockImplementation(async (buffer: Buffer, offset: number, length: number, position: number) => ({
    bytesRead: pe.copy(buffer, offset, position, position + length),
  }))
  mocks.open.mockReset().mockResolvedValue({ stat: async () => stat, close, read })
})

async function inspection(path: string, signal = new AbortController().signal) {
  const owner = await connectWindowsImage(path, null, signal)
  try { return await owner.inspect() } finally { await owner.owned.stop() }
}

describe('Windows image inspection (synthetic PowerShell child and filesystem)', () => {
  it.each(['mihomo.exe', 'mihomo-alpha.exe', 'mihomo-smart.exe', 'mihomo-alpha-windows-amd64.exe',
    'mihomo-windows-amd64-compatible-v1.19.35.exe', 'mihomo-windows-amd64-v3-v1.19.35.exe', 'mihomo-windows-amd64-alpha-abcdef.exe',
  ])('allows compatible local core names: %s', (name) => {
    const path = `R:\\Synthetic\\${name}`
    expect(localImagePath(path)).toBe(path)
  })

  it.each([
    '\\\\server\\share\\mihomo.exe', '\\\\?\\R:\\Synthetic\\mihomo.exe', 'R:mihomo.exe',
    'R:\\Synthetic\\mihomo.exe:alt', 'R:\\..\\Synthetic\\mihomo.exe', 'R:\\Synthetic.\\mihomo.exe',
    'R:\\NUL.dev\\mihomo.exe', 'R:\\Synthetic\\mihomo.exe.lnk', 'R:\\Synthetic\\other.exe',
  ])('rejects invalid input without touching the shell or files: %s', async (path) => {
    await expect(inspection(path)).rejects.toThrow('invalidCore')
    expect(mocks.shell).not.toHaveBeenCalled()
    expect(mocks.open).not.toHaveBeenCalled()
    expect(mocks.spawn).not.toHaveBeenCalled()
  })

  it('pins and digests before releasing the inspector; no launch code is present', async () => {
    expect(await inspection(file)).toEqual({ path: file, sha256: createHash('sha256').update(pe).digest('hex') })
    const [, args, options] = mocks.spawn.mock.calls[0] as [string, string[], Record<string, unknown>]
    const script = Buffer.from(args[1], 'base64').toString('utf16le')
    expect(script).toContain('CreateFileW($full,$access,1,')
    expect(script).toContain('PinComponent $root $false $false')
    expect(script).toContain('$attr -band 0x400')
    expect(script).not.toMatch(/Win32_Process|CreateProcessW|Add-Type/)
    expect(script).not.toContain(file)
    expect(options).toMatchObject({ shell: false, windowsHide: true, cwd: root, stdio: ['pipe', 'pipe', 'ignore'] })
    expect(helper.stdin.write).toHaveBeenCalledOnce()
    expect(mocks.open).toHaveBeenCalledWith(file, 'r')
    expect(close).toHaveBeenCalledBefore(helper.stdin.end)
    expect(helper.kill).not.toHaveBeenCalled()
  })

  it.each([
    { ...stat, size: 128 * 1024 * 1024 + 1 }, { ...stat, size: 100 },
    { ...stat, isSymbolicLink: () => true }, { ...stat, isFile: () => false },
  ])('rejects an oversized, short or irregular file before reading bytes', async (info) => {
    mocks.lstat.mockResolvedValue(info)
    await expect(inspection(file)).rejects.toThrow('invalidCore')
    expect(mocks.open).not.toHaveBeenCalled()
    expect(helper.stdin.end).toHaveBeenCalledOnce()
  })

  it('rejects an observed path redirection without using the path', async () => {
    mocks.realpath.mockResolvedValue('S:\\Redirected\\mihomo.exe')
    await expect(inspection(file)).rejects.toThrow('invalidCore')
    expect(mocks.open).not.toHaveBeenCalled()
  })

  it('rejects a fake executable header and closes the opened file', async () => {
    read.mockImplementationOnce(async (buffer: Buffer) => { buffer.fill(0); return { bytesRead: buffer.length } })
    await expect(inspection(file)).rejects.toThrow('invalidCore')
    expect(close).toHaveBeenCalledOnce()
  })

  it('does not open a file if the native pin is denied', async () => {
    helper.stdin.write.mockImplementationOnce(() => { helper.emit('exit') })
    await expect(inspection(file)).rejects.toThrow()
    expect(mocks.open).not.toHaveBeenCalled()
    expect(helper.stdin.end).toHaveBeenCalledOnce()
  })

  it('cancels inspection during file verification and releases the pin', async () => {
    const abort = new AbortController()
    read.mockImplementationOnce(() => { abort.abort(); return new Promise(() => {}) })
    await expect(inspection(file, abort.signal)).rejects.toThrow()
    expect(helper.stdin.end).toHaveBeenCalledOnce()
  })
})
