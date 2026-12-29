import { request, type ClientRequest } from 'node:http'
import type { Duplex } from 'node:stream'
import { checkServerIdentity, connect, type TLSSocket } from 'node:tls'
import type { ResolvedPingTarget } from './ping-target.js'

const PROBE_TIMEOUT_MS = 5_000

export type ProbeReply = { status: 'ok'; delayMs: number; totalMs: number } | { status: 'timeout' | 'failed'; delayMs: null }
export type PingProbe = (port: number, signal: AbortSignal, target: ResolvedPingTarget) => Promise<ProbeReply>

const failed: ProbeReply = { status: 'failed', delayMs: null }
const timedOut: ProbeReply = { status: 'timeout', delayMs: null }

export const probeProxyDelay: PingProbe = (port, signal, target) => {
  if (signal.aborted || !Number.isInteger(port) || port < 1 || port > 65_535) return Promise.resolve(failed)
  return new Promise<ProbeReply>(resolve => {
    const started = performance.now()
    let tunnelRequest: ClientRequest | undefined
    let originRequest: ClientRequest | undefined
    let tunnel: Duplex | undefined
    let secured: TLSSocket | undefined
    let settled = false
    const timeout = setTimeout(() => finish(timedOut), PROBE_TIMEOUT_MS)
    const fail = () => finish(failed)
    signal.addEventListener('abort', fail, { once: true })

    function finish(reply: ProbeReply) {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      signal.removeEventListener('abort', fail)
      originRequest?.destroy()
      secured?.destroy()
      tunnel?.destroy()
      tunnelRequest?.destroy()
      resolve(reply)
    }

    function getResponse(socket: TLSSocket) {
      if (settled) return
      if (performance.now() - started >= PROBE_TIMEOUT_MS) { finish(timedOut); return }
      if (!socket.authorized) { fail(); return }
      try {
        // No agent here: http serializes HTTP/1.1 onto the pre-authenticated TLS
        // socket. There is no DNS, environment proxy, or alternate destination.
        originRequest = request({
          host: '127.0.0.1', port, method: 'GET', path: target.pathname,
          headers: { Host: target.host, Connection: 'close' },
          createConnection: () => socket,
        })
        originRequest.on('error', fail)
        originRequest.once('socket', assigned => { if (assigned !== socket) fail() })
        originRequest.once('response', response => {
          const received = performance.now()
          response.on('error', fail)
          const elapsed = received - started
          if (elapsed >= PROBE_TIMEOUT_MS) { finish(timedOut); return }
          const status = response.statusCode ?? 0
          if (target.preset ? status !== 204 : status < 200 || status >= 300) { fail(); return }
          finish({
            status: 'ok',
            delayMs: Math.max(1, Math.round(received - sent)),
            totalMs: Math.max(1, Math.round(elapsed)),
          })
        })
        const sent = performance.now()
        originRequest.end()
      } catch { fail() }
    }

    try {
      // agent:false is a fresh HTTP connection, never the environment/global agent.
      tunnelRequest = request({
        host: '127.0.0.1', port, method: 'CONNECT', path: target.authority, agent: false,
        headers: { Host: target.authority, Connection: 'keep-alive' },
      })
      tunnelRequest.on('error', fail)
      tunnelRequest.once('response', response => { response.on('error', fail); fail() })
      tunnelRequest.once('connect', (response, socket, head) => {
        socket.on('error', fail)
        if (settled) { socket.destroy(); return }
        tunnel = socket
        if (performance.now() - started >= PROBE_TIMEOUT_MS) { finish(timedOut); return }
        // TLS starts with our ClientHello. There is no legitimate tunnel data yet.
        if (response.statusCode !== 200 || head.length !== 0) { fail(); return }
        try {
          const encrypted = secured = connect({
            socket, servername: target.servername, ALPNProtocols: ['http/1.1'], rejectUnauthorized: true,
            checkServerIdentity: (_server, certificate) => checkServerIdentity(target.hostname, certificate),
          })
          encrypted.on('error', fail)
          encrypted.once('close', fail)
          encrypted.once('secureConnect', () => getResponse(encrypted))
        } catch { fail() }
      })
      tunnelRequest.end()
    } catch { fail() }
  })
}
