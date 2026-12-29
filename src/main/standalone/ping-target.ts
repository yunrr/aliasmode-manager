import { PING_PRESETS, PingUrlSchema } from '../../shared/ping-target.js'
import { parsePublicTarget, resolveAddresses, selectPublicAddress } from '../subscriptions/public-target.js'

export type ResolvedPingTarget = Readonly<{
  authority: string
  host: string
  hostname: string
  servername: string
  pathname: string
  preset: boolean
}>

export async function resolvePingTarget(input: string, signal: AbortSignal): Promise<ResolvedPingTarget> {
  signal.throwIfAborted()
  if (!PingUrlSchema.safeParse(input).success) throw new Error('invalidPingTarget')
  const { url, hostname, literal } = parsePublicTarget(input)
  const preset = PING_PRESETS.some(entry => entry.url === url.href)

  let destination = hostname
  if (!preset) {
    try {
      const pinned = literal ?? selectPublicAddress(await resolveAddresses(hostname, signal))
      destination = pinned.family === 6 ? `[${pinned.address}]` : pinned.address
    } catch {
      signal.throwIfAborted()
      throw new Error('invalidPingTarget')
    }
  }

  signal.throwIfAborted()
  return {
    authority: `${destination}:443`,
    host: url.host,
    hostname,
    servername: literal ? '' : hostname,
    pathname: url.pathname,
    preset,
  }
}

export async function validatePingTarget(input: string, signal: AbortSignal): Promise<void> {
  await resolvePingTarget(input, signal)
}
