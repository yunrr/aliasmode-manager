import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createWindowsHost } from '../../../src/main/standalone/windows.js'
import type { WindowsPortObservation } from '../../../src/main/standalone/windows-ports.js'

const mocks = vi.hoisted(() => ({
  connect: vi.fn(), query: vi.fn<(ports: number[], signal: AbortSignal) => Promise<WindowsPortObservation>>(),
}))
vi.mock('../../../src/main/standalone/windows-ports.js', () => ({ windowsPortQuery: mocks.query }))
vi.mock('../../../src/main/standalone/windows-launch.js', () => ({ connectWindowsImage: mocks.connect }))

const home = 'R:\\SyntheticManager\\standalone'
const image = { path: 'R:\\SyntheticCore\\mihomo-alpha.exe', sha256: 'a'.repeat(64) }
const plan = { config: '{"password":"synthetic-only"}', ports: [43001, 43002], fingerprint: 'synthetic' }
const empty = { listeners: [], excluded: [] }
const listener = (port: number, pid = 123, address = '127.0.0.1', protocol: 'tcp' | 'udp' = 'tcp') => ({ port, pid, address, protocol })
const verified = { ...empty, listeners: plan.ports.map((port) => listener(port)) }

function fakeOwner() {
  const supervision = new AbortController()
  let alive = true
  const exited = () => { alive = false; supervision.abort() }
  return {
    exited,
    inspect: vi.fn(async () => image), start: vi.fn(async (_config: string) => 123), prove: vi.fn(async () => {}),
    check: vi.fn<(_config: string) => Promise<'valid' | 'rejected'>>(async () => { exited(); return 'valid' }),
    owned: { alive: () => alive, supervisionLost: supervision.signal, stop: vi.fn(async () => exited()) },
  }
}

let child: ReturnType<typeof fakeOwner>
const host = createWindowsHost(home)
const launch = (signal = new AbortController().signal) => host.launch(image, plan, signal)
const check = (signal = new AbortController().signal) => host.checkPingConfig(image, plan, signal)
beforeEach(() => {
  child = fakeOwner()
  mocks.connect.mockReset().mockResolvedValue(child)
  mocks.query.mockReset().mockResolvedValueOnce(empty).mockResolvedValue(verified)
})

async function safeError(result: Promise<unknown>, message: string): Promise<Error> {
  const error: unknown = await result.catch((reason: unknown) => reason)
  expect(error).toBeInstanceOf(Error)
  expect(error).toMatchObject({ message })
  for (const field of ['cause', 'path', 'cmd', 'stdout', 'stderr']) expect(error).not.toHaveProperty(field)
  return error as Error
}

describe('standalone Windows host (all OS effects replaced)', () => {
  it('only performs and closes the inspection session before trust', async () => {
    expect(await host.inspect(image.path)).toEqual(image)
    expect(mocks.connect).toHaveBeenCalledWith(image.path, null, expect.any(AbortSignal))
    expect(child.start).not.toHaveBeenCalled()
    expect(child.owned.stop).toHaveBeenCalledOnce()
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it.each([{ ...image, sha256: 'b'.repeat(64) }, { ...image, path: 'R:\\Changed\\mihomo.exe' }])(
    'blocks a different path or digest before authorizing even the pinned helper', async (changed) => {
      child.inspect.mockResolvedValueOnce(changed)
      await safeError(launch(), 'coreChanged')
      expect(child.start).not.toHaveBeenCalled()
      expect(child.owned.stop).toHaveBeenCalledOnce()
    },
  )

  it.each([
    { ...empty, listeners: [listener(43001, 0, '::', 'udp')] },
    { ...empty, excluded: [{ start: 43002, end: 43004 }] },
  ])('does not start into a collision or excluded range', async (occupied) => {
    mocks.query.mockReset().mockResolvedValue(occupied)
    await safeError(launch(), 'occupied')
    expect(mocks.connect).not.toHaveBeenCalled()
    expect(child.start).not.toHaveBeenCalled()
  })

  it('fails closed on preflight query failure and allows a fresh verified launch', async () => {
    mocks.query.mockReset().mockRejectedValueOnce(new Error('private data'))
      .mockResolvedValueOnce(empty).mockResolvedValueOnce(verified)
    await safeError(launch(), 'verifyFailed')
    expect(mocks.connect).not.toHaveBeenCalled()
    const owned = await launch()
    expect(child.prove).toHaveBeenCalledOnce()
    await owned.stop()
  })

  it('accepts only the complete ownership set plus a live native handle', async () => {
    const owned = await launch()
    expect(child.start).toHaveBeenCalledExactlyOnceWith(plan.config)
    expect(mocks.query.mock.calls.map(([ports]) => ports)).toEqual([plan.ports, plan.ports])
    expect(child.prove).toHaveBeenCalledOnce()
    expect(owned.alive()).toBe(true)
    child.exited()
    expect(owned.alive()).toBe(false)
  })

  it('rejects previously observed rows when the native handle reports exit', async () => {
    child.prove.mockRejectedValueOnce(new Error('private data'))
    await safeError(launch(), 'verifyFailed')
    expect(child.owned.stop).toHaveBeenCalledOnce()
  })

  it('waits for delayed remaining ports instead of promoting a partial set', async () => {
    mocks.query.mockReset().mockResolvedValueOnce(empty)
      .mockResolvedValueOnce({ ...empty, listeners: [listener(43001)] }).mockResolvedValue(verified)
    const owned = await launch()
    expect(mocks.query).toHaveBeenCalledTimes(3)
    await owned.stop()
  })

  it.each([listener(43002, 500), listener(43002, 123, '0.0.0.0'), listener(43002, 123, '127.0.0.1', 'udp')])(
    'fails closed and stops only the owned child with a mismatched listener', async (wrong) => {
      mocks.query.mockReset().mockResolvedValueOnce(empty).mockResolvedValue({ ...empty, listeners: [listener(43001), wrong] })
      await safeError(launch(), 'verifyFailed')
      expect(child.owned.stop).toHaveBeenCalledOnce()
    },
  )

  it('handles a failed helper spawn without claiming that a child exists', async () => {
    mocks.connect.mockRejectedValueOnce(new Error('private data'))
    await safeError(launch(), 'coreChanged')
    expect(child.start).not.toHaveBeenCalled()
    expect(child.owned.stop).not.toHaveBeenCalled()
  })

  it('reaps a partial start on stdin error', async () => {
    child.start.mockRejectedValueOnce(new Error('EPIPE private data'))
    await safeError(launch(), 'launchFailed')
    expect(child.owned.stop).toHaveBeenCalledOnce()
    expect(mocks.query).toHaveBeenCalledOnce()
  })

  it('does not promote ports if the child exits while verification is pending', async () => {
    mocks.query.mockReset().mockResolvedValueOnce(empty).mockImplementationOnce(async () => { child.exited(); return verified })
    await safeError(launch(), 'verifyFailed')
  })

  it('responds to abort even if the outstanding verification never resolves', async () => {
    const abort = new AbortController()
    mocks.query.mockReset().mockResolvedValueOnce(empty).mockImplementationOnce(() => {
      abort.abort()
      return new Promise(() => {})
    })
    await safeError(launch(abort.signal), 'launchFailed')
    expect(child.owned.stop).toHaveBeenCalledOnce()
  })

  it('does not spawn if already cancelled', async () => {
    await safeError(launch(AbortSignal.abort()), 'launchFailed')
    expect(mocks.query).not.toHaveBeenCalled()
    expect(mocks.connect).not.toHaveBeenCalled()
  })

  it('retains the owned handle for failed cleanup and supports retry', async () => {
    child.owned.stop.mockRejectedValueOnce(new Error('private data'))
    mocks.query.mockReset().mockResolvedValueOnce(empty).mockRejectedValue(new Error('private data'))
    const result = await safeError(launch(), 'stopFailed')
    expect(result).toHaveProperty('owned', child.owned)
    expect(child.owned.alive()).toBe(true)
    await child.owned.stop()
    expect(child.owned.alive()).toBe(false)
    expect(child.owned.stop).toHaveBeenCalledTimes(2)
  })

  it('bounds startup even when no expected listeners ever appear', async () => {
    vi.useFakeTimers()
    try {
      mocks.query.mockReset().mockResolvedValue(empty)
      const result = safeError(launch(), 'verifyFailed')
      await vi.advanceTimersByTimeAsync(20_001)
      await result
      expect(child.owned.stop).toHaveBeenCalledOnce()
    } finally { vi.useRealTimers() }
  })
})

describe('standalone Windows host ping-only config check', () => {
  it('verifies the pinned image before handing the exact plan to the check session without querying ports', async () => {
    await expect(check()).resolves.toBe('valid')
    expect(mocks.connect).toHaveBeenCalledExactlyOnceWith(image.path, home, expect.any(AbortSignal))
    expect(child.inspect).toHaveBeenCalledBefore(child.check)
    expect(child.check).toHaveBeenCalledExactlyOnceWith(plan.config)
    expect(child.owned.alive()).toBe(false)
    expect(child.owned.stop).not.toHaveBeenCalled()
    expect(child.start).not.toHaveBeenCalled()
    expect(mocks.query).not.toHaveBeenCalled()
  })

  it.each([{ ...image, sha256: 'b'.repeat(64) }, { ...image, path: 'R:\\Changed\\mihomo.exe' }])(
    'never authorizes -t after a pinned path or hash mismatch', async (different) => {
      child.inspect.mockResolvedValueOnce(different)
      await safeError(check(), 'coreChanged')
      expect(child.check).not.toHaveBeenCalled()
      expect(child.owned.stop).toHaveBeenCalledOnce()
    },
  )

  it('does not connect when cancelled in advance', async () => {
    await safeError(check(AbortSignal.abort()), 'launchFailed')
    expect(mocks.connect).not.toHaveBeenCalled()
  })

  it('does not authorize a check when supervision was lost during pinning', async () => {
    child.inspect.mockImplementationOnce(async () => { child.exited(); return image })
    await safeError(check(), 'launchFailed')
    expect(child.check).not.toHaveBeenCalled()
  })

  it('does not reinterpret an arbitrary check exception as rejection', async () => {
    child.check.mockRejectedValueOnce(new Error('configuration test failed'))
    await safeError(check(), 'launchFailed')
    expect(child.owned.stop).toHaveBeenCalledOnce()
  })

  it('does not report even rejected when the check session still owns its child', async () => {
    child.check.mockResolvedValueOnce('rejected')
    child.owned.stop.mockRejectedValueOnce(new Error('synthetic cleanup error'))
    const result = await safeError(check(), 'stopFailed')
    expect(result).toHaveProperty('owned', child.owned)
    expect(child.owned.alive()).toBe(true)
    await child.owned.stop()
    expect(child.owned.alive()).toBe(false)
  })

  it('fences a conclusive but late result even before the timer runs', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(0)
    try {
      child.check.mockImplementationOnce(async () => {
        now.mockReturnValue(20_001)
        child.exited()
        return 'rejected'
      })
      await safeError(check(), 'launchFailed')
      expect(child.owned.alive()).toBe(false)
    } finally { now.mockRestore() }
  })
})
