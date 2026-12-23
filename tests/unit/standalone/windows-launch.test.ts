import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { connectWindowsImage } from '../../../src/main/standalone/windows-launch.js'
import { createWindowsHost } from '../../../src/main/standalone/windows.js'

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), read: vi.fn(), query: vi.fn() }))
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }))
vi.mock('../../../src/main/standalone/windows-powershell.js', () => ({
  checkedWindowsPowerShell: async () => ({ executable: 'R:\\Windows\\CheckedPowerShell.exe', systemRoot: 'R:\\Windows' }),
  fixedPowerShellArgs: (script: string) => ['-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
}))
vi.mock('../../../src/main/standalone/windows-ports.js', () => ({ windowsPortQuery: mocks.query }))
vi.mock('../../../src/main/standalone/windows-image.js', async (original) => ({
  ...await original<typeof import('../../../src/main/standalone/windows-image.js')>(), readPinnedImage: mocks.read,
}))

const home = 'R:\\SyntheticManager\\standalone'
const file = 'R:\\SyntheticCore\\mihomo.exe'
const image = { path: file, sha256: 'a'.repeat(64) }
const config = '{"secret":"synthetic credential"}'
const wireConfig = Buffer.from(config, 'utf8').toString('base64')
const plan = { config, ports: [43210], fingerprint: 'synthetic' }
type WriteDone = (error?: Error) => void

function fakeSupervisor() {
  const child = new EventEmitter()
  const stdout = new EventEmitter()
  const startWin32 = vi.fn()
  const frame = (text: string) => stdout.emit('data', Buffer.from(text))
  const close = (code = 0) => {
    child.emit('exit', code, null)
    stdout.emit('end')
    stdout.emit('close')
    return child.emit('close', code, null)
  }
  const feed = vi.fn((done: WriteDone) => { frame('fed\n'); done() })
  const result = vi.fn(() => { frame('valid\n') })
  const release = vi.fn((done: WriteDone) => { done(); close() })
  let pinned = false
  let first = true
  const driver = Object.assign(child, {
    stdout, startWin32, frame, close, feed, result, release,
    losePin: () => { pinned = false }, // native loss before Node observes the queued exit
    stdin: Object.assign(new EventEmitter(), {
      write: vi.fn((data: string, callback: WriteDone) => {
        if (first) {
          first = false
          pinned = true
          frame('pinned\r\n')
        } else if (data === 'start\n' || data === 'check\n') {
          if (!pinned) { callback(new Error('synthetic EPIPE')); return }
          startWin32()
          pinned = false
          frame('core 123\n')
        } else if (data === `${wireConfig}\n`) return feed(callback)
        else if (data === 'result\n') result()
        else if (data === 'release\n') return release(callback)
        else if (data === 'prove\n') frame('live\n')
        else { callback(new Error('unexpected frame')); return }
        callback()
      }),
      end: vi.fn(() => close()),
    }),
    kill: vi.fn(() => { child.emit('exit'); return true }),
  })
  return driver
}

let driver: ReturnType<typeof fakeSupervisor>
const connect = () => connectWindowsImage(file, home, new AbortController().signal)
const check = (signal = new AbortController().signal) => createWindowsHost(home).checkPingConfig(image, plan, signal)
const sentFrames = () => driver.stdin.write.mock.calls.slice(1).map(([line]) => line)
function framedMetadata(target: ReturnType<typeof fakeSupervisor>) {
  return JSON.parse(Buffer.from(target.stdin.write.mock.calls[0][0], 'base64').toString('utf8')) as { home: string; run: string }
}

beforeEach(() => {
  driver = fakeSupervisor()
  mocks.spawn.mockReset().mockReturnValue(driver)
  mocks.read.mockReset().mockResolvedValue(image)
})

describe('lock owner and Job supervisor protocol (Windows behavior injected, scripts not executed)', () => {
  it('lets only the still-locking helper create the core; exact Job assignment and inherited witness are atomic', async () => {
    const session = await connect()
    expect(await session.inspect()).toEqual(image)
    expect(driver.startWin32).not.toHaveBeenCalled()
    expect(await session.start(config)).toBe(123)
    await session.prove()
    expect(driver.startWin32).toHaveBeenCalledOnce()
    expect(driver.stdin.write.mock.calls.slice(1).map(([line]) => line)).toEqual(['start\n', `${wireConfig}\n`, 'prove\n'])
    expect(mocks.spawn).toHaveBeenCalledOnce()
    const [executable, args, options] = mocks.spawn.mock.calls[0] as [string, string[], Record<string, unknown>]
    expect(executable).not.toBe(file)
    expect(options).toMatchObject({ shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
    expect(options.env).not.toHaveProperty('NODE_OPTIONS')
    expect(JSON.stringify(options)).not.toContain(config)
    expect(args.join(' ').length + executable.length).toBeLessThan(32_000)
    const script = Buffer.from(args[1], 'base64').toString('utf16le')
    expect(script).toMatch(/PinPath \$req.file \$true \$false[\s\S]+\$native::CreateProcessW\(\$req.file,\$cmd,[^)]+\)[\s\S]+\$h.Dispose/)
    expect(script).toMatch(/0x2000\) # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE[\s\S]+\$witness=Inherit \(\$native::GetStdHandle\(-11\)\)[\s\S]+0x0002000d[\s\S]+\$native::CreateProcessW/)
    expect(script).toContain('WriteIntPtr($si,88,$childNul)')
    expect(script).toContain('WriteIntPtr($si,96,$childNul)')
    expect(script).toContain(' -f -')
    expect(script).not.toMatch(/AssignProcessToJobObject|GetProcessById|Stop-Process|taskkill|Add-Type/)
    expect(script).not.toContain(config)
    await session.owned.stop()
    expect(driver.kill).not.toHaveBeenCalled()
  })

  it('passes only initialized IntPtr handles to cleanup before resuming the child', async () => {
    const session = await connect()
    const args = mocks.spawn.mock.calls[0][1] as string[]
    const script = Buffer.from(args[1], 'base64').toString('utf16le')
    const cleanup = script.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.endsWith('{CloseNative $h}'))
    expect(cleanup).toEqual([
      'foreach($h in @($read,$childRead,$childNul,$witness,$outWrite,$childOut)){CloseNative $h}',
      'foreach($h in @($core,$thread,$write,$outRead)){CloseNative $h}',
    ])
    expect(script).toContain('$read=$childRead=$childNul=$witness=$zero')
    expect(script).toContain('$job=$core=$thread=$write=$attr=$zero')
    expect(script).toContain('$outRead=$outWrite=$childOut=$zero')
    await session.owned.stop()
  })

  it('does not create or deliver config when the lock is lost after verification but before creation', async () => {
    const session = await connect()
    await session.inspect()
    driver.losePin()
    await expect(session.start(config)).rejects.toThrow('launchFailed')
    expect(driver.startWin32).not.toHaveBeenCalled()
    expect(mocks.spawn).toHaveBeenCalledOnce()
    expect(driver.stdin.write.mock.calls.map(([line]) => line)).not.toContain(`${wireConfig}\n`)
    await session.owned.stop()
  })

  it('requires a new exclusive directory on each launch, never the previous home/data', async () => {
    const first = await connect()
    await first.inspect()
    await first.start(config)
    await first.owned.stop()
    const next = fakeSupervisor()
    mocks.spawn.mockReturnValueOnce(next)
    const second = await connect()
    await second.inspect()
    await second.start(config)
    const a = framedMetadata(driver), b = framedMetadata(next)
    expect(a.home).toBe(home)
    expect(b.home).toBe(home)
    expect(a.run).toMatch(/^run-[0-9a-f]{32}$/)
    expect(b.run).toMatch(/^run-[0-9a-f]{32}$/)
    expect(a.run).not.toBe(b.run)
    const args = mocks.spawn.mock.calls[1][1] as string[]
    const script = Buffer.from(args[1], 'base64').toString('utf16le')
    expect(script).toMatch(/Combine\(\$req.home,\$req.run\)[\s\S]+CreateDirectoryW[^\n]+ -eq 0\)\{throw 'launch failed'\}/)
    await second.owned.stop()
  })

  it('carries real supervisor loss through the host without treating it as exit', async () => {
    const port = 43210
    mocks.query.mockReset().mockResolvedValueOnce({ listeners: [], excluded: [] }).mockResolvedValueOnce({
      listeners: [{ address: '127.0.0.1', port, pid: 123, protocol: 'tcp' }], excluded: [],
    })
    const owned = await createWindowsHost(home).launch(
      image, { config, ports: [port], fingerprint: 'synthetic' }, new AbortController().signal,
    )
    expect(owned.supervisionLost.aborted).toBe(false)
    expect(owned.alive()).toBe(true)
    driver.stdout.emit('error', new Error('synthetic read failure'))
    expect(owned.supervisionLost.aborted).toBe(true)
    driver.stdout.emit('close')
    driver.emit('close')
    expect(owned.alive()).toBe(true)
    await expect(owned.stop()).rejects.toThrow(/^stopFailed$/)
  })

  it.each([
    { fault: 'read error and local close', readError: true, endAfterError: false },
    { fault: 'local close before EOF only', readError: false, endAfterError: false },
    { fault: 'end following a read error', readError: true, endAfterError: true },
  ])('retains the owner after $fault and a forced helper close', async ({ readError, endAfterError }) => {
    vi.useFakeTimers()
    try {
      const session = await connect()
      await session.inspect()
      await session.start(config)
      driver.stdin.end.mockImplementation(() => false)
      driver.kill.mockImplementation(() => {
        driver.emit('exit')
        driver.emit('close')
        return true
      })
      if (readError) driver.stdout.emit('error', new Error('synthetic read failure'))
      if (endAfterError) driver.stdout.emit('end')
      driver.stdout.emit('close')
      const stop = () => session.owned.stop().then(() => null, (error: unknown) => error)
      const first = stop()
      await vi.advanceTimersByTimeAsync(4_001)
      expect(driver.kill).toHaveBeenCalledExactlyOnceWith()
      expect(await first).toMatchObject({ message: 'stopFailed' })
      expect(session.owned.alive()).toBe(true)
      const retry = stop()
      await vi.advanceTimersByTimeAsync(4_001)
      expect(await retry).toMatchObject({ message: 'stopFailed' })
      expect(session.owned.alive()).toBe(true)
      expect(driver.kill).toHaveBeenCalledTimes(1)
    } finally { vi.useRealTimers() }
  })

  it('waits for a clean EOF even after helper close when start was sent but no PID arrived', async () => {
    const session = await connect()
    await session.inspect()
    driver.stdin.end.mockImplementation(() => false)
    driver.stdin.write.mockImplementationOnce(() => {
      driver.startWin32() // Created the suspended, assigned child, without acknowledging its PID.
      driver.emit('exit')
    })
    await expect(session.start(config)).rejects.toThrow('launchFailed')
    const stop = session.owned.stop()
    expect(session.owned.stop()).toBe(stop)
    driver.emit('close')
    const aliveWithoutEof = session.owned.alive()
    driver.stdout.emit('end')
    await stop
    expect(aliveWithoutEof).toBe(true)
    expect(session.owned.alive()).toBe(false)
    expect(driver.stdin.write.mock.calls.map(([line]) => line)).not.toContain(`${wireConfig}\n`)
  })

  it.each(['error', 'close', 'end'] as const)('does not send start after stdout %s and can release a no-launch session', async (event) => {
    const session = await connect()
    await session.inspect()
    if (event === 'error') driver.stdout.emit(event, new Error('synthetic read failure'))
    else driver.stdout.emit(event)
    await expect(session.start(config)).rejects.toThrow()
    expect(session.owned.supervisionLost.aborted).toBe(true)
    expect(driver.stdin.write).toHaveBeenCalledOnce()
    expect(driver.startWin32).not.toHaveBeenCalled()
    driver.emit('close')
    await session.owned.stop()
    expect(session.owned.alive()).toBe(false)
    expect(driver.kill).not.toHaveBeenCalled()
  })

  it('keeps bounded stopping and retries when a clean EOF arrives before helper close', async () => {
    vi.useFakeTimers()
    try {
      const session = await connect()
      await session.inspect()
      await session.start(config)
      driver.stdin.end.mockImplementation(() => false)
      const first = expect(session.owned.stop()).rejects.toThrow('stopFailed')
      driver.stdout.emit('end')
      driver.stdout.emit('close')
      await vi.advanceTimersByTimeAsync(4_001)
      await first
      expect(session.owned.alive()).toBe(true)
      expect(driver.kill).toHaveBeenCalledExactlyOnceWith()
      const retry = session.owned.stop()
      driver.emit('close')
      await retry
      expect(session.owned.alive()).toBe(false)
    } finally { vi.useRealTimers() }
  })
})

async function expectSafeCheckFailure(result: Promise<unknown>, message = 'launchFailed') {
  const failure: unknown = await result.catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(Error)
  expect(failure).toMatchObject({ message })
  for (const key of ['cause', 'cmd', 'stdout', 'stderr', 'path']) expect(failure).not.toHaveProperty(key)
  return failure
}

describe('ping-only -t supervision (real host composition, injected helper)', () => {
  it.each(['valid', 'rejected'] as const)('accepts %s only through the completed control sequence', async (status) => {
    driver.result.mockImplementationOnce(() => { driver.frame(status.slice(0, 2)); driver.frame(`${status.slice(2)}\r\n`) })
    await expect(check()).resolves.toBe(status)
    expect(sentFrames()).toEqual(['check\n', `${wireConfig}\n`, 'result\n', 'release\n'])
    expect(mocks.read).toHaveBeenCalledBefore(driver.startWin32)
    expect(driver.stdin.end).not.toHaveBeenCalled()
    expect(driver.kill).not.toHaveBeenCalled()
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it('statically binds the bounded private stdout tail and native exit code to the rejection enum', async () => {
    const session = await connect()
    const args = mocks.spawn.mock.calls[0][1] as string[]
    expect(args[1].length).toBeLessThanOrEqual(31_000)
    const script = Buffer.from(args[1], 'base64').toString('utf16le')
    expect(script).toContain("$mode=if($check){' -t'}else{''}")
    expect(script).toMatch(/\$m::WriteIntPtr\(\$fds,16,\$witness\)[\s\S]+if\(\$check\)\{[\s\S]+\$childOut=Inherit \$outWrite[\s\S]+\$m::WriteIntPtr\(\$fds,24,\$childOut\)/)
    expect(script).toContain('if($check){$m::WriteIntPtr($si,88,$childOut)}else{$m::WriteIntPtr($si,88,$childNul)}')
    expect(script).toContain('$m::WriteIntPtr($si,96,$childNul)')
    expect(script).toMatch(/\$pipeStream\.Write[\s\S]+\$pipeStream\.Dispose\(\)[\s\S]+WriteLine\('fed'\)[\s\S]+ReadLine\(\) -cne 'result'/)
    expect(script).toContain('$buf=[byte[]]::new(4096)')
    expect(script).toContain('$tail.Substring($tail.Length-32)')
    expect(script).toMatch(/\$stream.Read\([^)]+\)[\s\S]+WaitForSingleObject\(\$core,\$infinite\) -ne 0 -or \$native::GetExitCodeProcess\(\$core,\$status\) -eq 0/)
    expect(script).toContain("if($code -eq 1 -and $rejected){[Console]::WriteLine('rejected')}")
    expect(script).toContain("elseif($code -eq 0 -and !$rejected){[Console]::WriteLine('valid')}")
    expect(script).toContain("if([Console]::ReadLine() -cne 'release'){throw 'launch failed'}")
    expect(script).not.toMatch(/WriteLine\(\$(?:tail|buf|bytes)/)
    // Translate only the .NET absolute anchors; no helper or native calls are executed.
    const marker = /\$rejected=\$tail -cmatch '([^']+)'/.exec(script)?.[1]
    if (!marker) throw new Error('missing terminal rejection rule')
    const rule = new RegExp(marker.replace('\\A', '^').replace('\\z', '(?![\\s\\S])'))
    const line = 'configuration test failed'
    for (const text of [`${line}\n`, `${'x'.repeat(5000)}\n${line}\r\n`]) expect(rule.test(text.slice(-32))).toBe(true)
    for (const text of [line, `${line}\r`, ` ${line}\n`, `${line} \n`, `${line.toUpperCase()}\n`, `${line}\n\n`, `${line}\nother\n`, `${'x'.repeat(5000)}${line}\n`]) {
      expect(rule.test(text.slice(-32))).toBe(false)
    }
    await session.owned.stop()
  })

  it.each(['partial write', 'no fed frame'])('does not request a result without complete stdin: %s', async (fault) => {
    driver.feed.mockImplementationOnce((done) => {
      if (fault === 'partial write') done(new Error('synthetic write failure'))
      else { done(); driver.close(1) }
    })
    await expectSafeCheckFailure(check())
    expect(sentFrames()).toEqual(['check\n', `${wireConfig}\n`])
  })

  it.each(['rejected extra\n', 'rejected\nvalid\n', 'configuration test failed\n', `${'x'.repeat(64)}\n`, 'r\u00e5jected\n'])('fails closed on a non-enum or non-singleton result frame', async (frame) => {
    driver.result.mockImplementationOnce(() => { driver.stdout.emit('data', Buffer.from(frame, 'latin1')) })
    await expectSafeCheckFailure(check())
    expect(driver.release).not.toHaveBeenCalled()
  })

  it.each([0, 1])('does not infer a check result from a helper close with code %i', async (code) => {
    driver.result.mockImplementationOnce(() => { driver.close(code) })
    await expectSafeCheckFailure(check())
    expect(driver.release).not.toHaveBeenCalled()
  })

  it('rejects a result followed by unexpected exit before release', async () => {
    driver.result.mockImplementationOnce(() => { driver.frame('rejected\n'); driver.close() })
    await expectSafeCheckFailure(check())
    expect(driver.release).not.toHaveBeenCalled()
  })

  it.each(['write error', 'nonzero exit', 'late extra output'])('requires clean release despite %s', async (fault) => {
    driver.result.mockImplementationOnce(() => { driver.frame('rejected\n') })
    driver.release.mockImplementationOnce((done) => {
      done(fault === 'write error' ? new Error('synthetic EPIPE') : undefined)
      if (fault === 'late extra output') driver.frame('valid\n')
      driver.close(fault === 'nonzero exit' ? 1 : 0)
    })
    await expectSafeCheckFailure(check())
  })

  it('still waits for child EOF and the release write receipt after helper close', async () => {
    const release = new Promise<WriteDone>((resolve) => driver.release.mockImplementationOnce(resolve))
    const reply = check()
    const settled = vi.fn()
    void reply.then(settled, settled)
    const acknowledge = await release
    driver.emit('close', 0, null)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(settled).not.toHaveBeenCalled()
    driver.stdout.emit('end')
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(settled).not.toHaveBeenCalled()
    acknowledge()
    await expect(reply).resolves.toBe('valid')
  })

  it('does not publish a completed result after cancellation during release', async () => {
    const abort = new AbortController()
    driver.result.mockImplementationOnce(() => { driver.frame('rejected\n') })
    driver.release.mockImplementationOnce((done) => { abort.abort(); done(); driver.close() })
    await expectSafeCheckFailure(check(abort.signal))
  })

  it('returns stopFailed with the owner when local stdout closes before EOF', async () => {
    driver.release.mockImplementationOnce((done) => {
      done()
      driver.stdout.emit('close')
      driver.emit('close', 0, null)
    })
    const failure = await expectSafeCheckFailure(check(), 'stopFailed')
    const { owned } = failure as { owned: { alive: () => boolean; stop: () => Promise<void> } }
    expect(owned.alive()).toBe(true)
    driver.stdout.emit('end')
    await expect(owned.stop()).rejects.toThrow(/^stopFailed$/)
  })

  it.each(['release never acknowledged', 'no PID after creation'])('retains the owner across deadline and forced helper close: %s', async (fault) => {
    vi.useFakeTimers()
    try {
      if (fault === 'no PID after creation') {
        const write = driver.stdin.write.getMockImplementation()
        if (!write) throw new Error('missing mock protocol')
        driver.stdin.write.mockImplementation((data, done) => {
          if (data === 'check\n') { driver.startWin32(); done(); return }
          return write(data, done)
        })
      } else driver.release.mockImplementationOnce(() => {})
      driver.stdin.end.mockReturnValue(false)
      driver.kill.mockImplementationOnce(() => { driver.emit('close', 1, null); return true })
      const failure = expectSafeCheckFailure(check(), 'stopFailed')
      await vi.advanceTimersByTimeAsync(24_001)
      const { owned } = await failure as { owned: { alive: () => boolean; stop: () => Promise<void> } }
      expect(owned.alive()).toBe(true)
      expect(driver.kill).toHaveBeenCalledOnce()
      driver.stdout.emit('end')
      await owned.stop()
      expect(owned.alive()).toBe(false)
      expect(driver.kill).toHaveBeenCalledOnce()
    } finally { vi.useRealTimers() }
  })
})
