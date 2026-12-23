import type { StandalonePlan } from './compiler.js'
import { localImagePath, untilAbort } from './windows-image.js'
import { connectWindowsImage } from './windows-launch.js'
import { windowsPortQuery, type WindowsPortObservation } from './windows-ports.js'

export type TrustedCore = { path: string; sha256: string }
export type OwnedCore = {
  // Ownership remains unresolved until exit is proven, even after supervision is lost.
  alive: () => boolean
  supervisionLost: AbortSignal
  stop: () => Promise<void>
}
export interface CoreHost {
  inspect(path: string): Promise<TrustedCore>
  launch(core: TrustedCore, plan: StandalonePlan, signal: AbortSignal): Promise<OwnedCore>
}

export type PingHost = CoreHost & {
  checkPingConfig?: (core: TrustedCore, plan: StandalonePlan, signal: AbortSignal) => Promise<'valid' | 'rejected'>
}

type Issue = 'invalidCore' | 'coreChanged' | 'occupied' | 'launchFailed' | 'verifyFailed' | 'stopFailed'
const STARTUP_MS = 20_000

function deadline(ms: number, signal?: AbortSignal) {
  const timer = new AbortController()
  const id = setTimeout(() => timer.abort(), ms)
  return { signal: signal ? AbortSignal.any([signal, timer.signal]) : timer.signal, clear: () => clearTimeout(id) }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  let id: ReturnType<typeof setTimeout>
  const delay = new Promise<void>((resolve) => { id = setTimeout(resolve, ms) })
  return untilAbort(delay, signal).finally(() => clearTimeout(id))
}

function validPorts(ports: number[]): boolean {
  return ports.length > 0 && ports.length <= 512 && new Set(ports).size === ports.length
    && ports.every((port) => Number.isInteger(port) && port > 0 && port <= 65535)
}

function excluded(ports: number[], state: WindowsPortObservation): boolean {
  return ports.some((port) => state.excluded.some(({ start, end }) => start <= port && port <= end))
}

function requireTrustedPath(path: string, sha256: string) {
  localImagePath(path)
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('coreChanged')
}

function requirePinnedImage(image: TrustedCore, path: string, sha256: string) {
  if (path !== image.path || sha256 !== image.sha256) throw new Error('coreChanged')
}

async function stopOwned(owned: OwnedCore) {
  try { await owned.stop() }
  catch { throw Object.assign(new Error('stopFailed'), { owned }) }
}

export function createWindowsHost(home: string): CoreHost & Required<Pick<PingHost, 'checkPingConfig'>> {
  return {
    async inspect(path) {
      const wait = deadline(8_000)
      try {
        const inspection = await connectWindowsImage(path, null, wait.signal)
        try { return await inspection.inspect() }
        finally { await inspection.owned.stop() }
      } catch { throw new Error('invalidCore') }
      finally { wait.clear() }
    },
    async checkPingConfig(core, plan, signal) {
      let issue: Issue = 'launchFailed'
      let active: Awaited<ReturnType<typeof connectWindowsImage>> | undefined
      const expires = performance.now() + STARTUP_MS
      const wait = deadline(STARTUP_MS, signal)
      const expired = () => wait.signal.aborted || performance.now() >= expires
      try {
        const { config, ports } = plan
        if (expired() || !validPorts(ports) || typeof config !== 'string' || !config.length) throw new Error(issue)
        const { path, sha256 } = core
        issue = 'coreChanged'
        requireTrustedPath(path, sha256)
        active = await connectWindowsImage(path, home, wait.signal)
        requirePinnedImage(await active.inspect(), path, sha256)
        issue = 'launchFailed'
        active.owned.supervisionLost.throwIfAborted()
        if (expired()) throw new Error(issue)
        // No listeners or probes in -t mode. The session proves both the result
        // and exit, using the same Job and inherited EOF witness as launch.
        const result = await active.check(config)
        if (expired() || active.owned.alive()) throw new Error(issue)
        return result
      } catch {
        if (active) await stopOwned(active.owned)
        throw new Error(expired() ? 'launchFailed' : issue)
      } finally { wait.clear() }
    },
    async launch(core, plan, signal) {
      let issue: Issue = 'launchFailed'
      let active: Awaited<ReturnType<typeof connectWindowsImage>> | undefined
      const wait = deadline(STARTUP_MS, signal)
      try {
        wait.signal.throwIfAborted()
        const { config } = plan
        const ports = [...plan.ports]
        if (!validPorts(ports) || typeof config !== 'string' || !config.length) throw new Error(issue)
        const { path, sha256 } = core
        issue = 'coreChanged'
        requireTrustedPath(path, sha256)

        issue = 'verifyFailed'
        const preflight = await untilAbort(windowsPortQuery(ports, wait.signal), wait.signal)
        if (preflight.listeners.length || excluded(ports, preflight)) {
          issue = 'occupied'
          throw new Error(issue)
        }
        issue = 'coreChanged'
        // Register the exclusive supervisor before requesting either inspection or creation.
        active = await connectWindowsImage(path, home, wait.signal)
        requirePinnedImage(await active.inspect(), path, sha256)
        issue = 'launchFailed'
        const startup = AbortSignal.any([wait.signal, active.owned.supervisionLost])
        startup.throwIfAborted()
        const pid = await active.start(config)
        startup.throwIfAborted()

        issue = 'verifyFailed'
        for (;;) {
          startup.throwIfAborted()
          const observed = await untilAbort(windowsPortQuery(ports, startup), startup)
          startup.throwIfAborted()
          if (!active.owned.alive() || excluded(ports, observed)) throw new Error(issue)
          const expected = new Set(ports)
          for (const listener of observed.listeners) {
            if (listener.pid !== pid || listener.address !== '127.0.0.1' || listener.protocol !== 'tcp' || !expected.delete(listener.port)) throw new Error(issue)
          }
          if (!expected.size) {
            // The supervisor samples the actual process handle, never the queried PID.
            await active.prove()
            startup.throwIfAborted()
            if (!active.owned.alive()) throw new Error(issue)
            return active.owned
          }
          await pause(150, startup)
        }
      } catch {
        if (active) await stopOwned(active.owned)
        throw new Error(signal.aborted ? 'launchFailed' : issue)
      } finally { wait.clear() }
    },
  }
}
