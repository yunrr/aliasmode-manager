import { EventEmitter, getEventListeners } from 'node:events'
import type { ClientRequest, RequestOptions } from 'node:http'
import type { ConnectionOptions, TLSSocket } from 'node:tls'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { probeProxyDelay } from '../../../src/main/standalone/ping-probe.js'

const transport = vi.hoisted(() => ({
  request: vi.fn<(options: RequestOptions) => ClientRequest>(),
  connect: vi.fn<(options: ConnectionOptions) => TLSSocket>(),
}))
vi.mock('node:http', () => ({ request: transport.request }))
vi.mock('node:tls', () => ({ connect: transport.connect }))

const PORT = 57_081
const host = 'www.gstatic.com'
const response = (statusCode: number) => Object.assign(new EventEmitter(), { statusCode })
const request = () => Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() })
const socket = () => Object.assign(new EventEmitter(), { destroy: vi.fn() })

function fixture() {
  const tunnelRequest = request(), originRequest = request()
  const tunnel = socket(), secured = Object.assign(socket(), { authorized: true })
  transport.request.mockReturnValueOnce(tunnelRequest as unknown as ClientRequest)
    .mockReturnValueOnce(originRequest as unknown as ClientRequest)
  transport.connect.mockReturnValueOnce(secured as unknown as TLSSocket)
  const answerConnect = (status = 200, head = Buffer.alloc(0)) => {
    tunnelRequest.emit('connect', response(status), tunnel, head)
  }
  return { tunnelRequest, originRequest, tunnel, secured, answerConnect }
}

beforeEach(() => {
  transport.request.mockReset()
  transport.connect.mockReset()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})
afterEach(() => vi.useRealTimers())

describe('fixed HTTPS delay through the temporary loopback proxy (no sockets)', () => {
  it('makes CONNECT first, sends GET only on the verified tunnel and accepts only 204', async () => {
    const { tunnelRequest, originRequest, tunnel, secured, answerConnect } = fixture()
    const signal = new AbortController().signal
    const result = probeProxyDelay(PORT, signal)
    expect(transport.request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      host: '127.0.0.1', port: PORT, method: 'CONNECT', path: `${host}:443`, agent: false,
      headers: expect.objectContaining({ Host: `${host}:443` }),
    }))
    expect(tunnelRequest.end).toHaveBeenCalledOnce()
    expect(transport.connect).not.toHaveBeenCalled()
    answerConnect()
    expect(transport.connect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      socket: tunnel, servername: host, rejectUnauthorized: true, ALPNProtocols: ['http/1.1'],
    }))
    expect(transport.request).toHaveBeenCalledOnce()
    secured.emit('secureConnect')
    expect(transport.request).toHaveBeenNthCalledWith(2, expect.objectContaining({
      method: 'GET', path: '/generate_204', headers: expect.objectContaining({ Host: host }),
    }))
    const options = transport.request.mock.calls[1][0]
    expect(options.agent).toBeUndefined()
    expect(options.createConnection?.(options, () => undefined)).toBe(secured)
    expect(originRequest.end).toHaveBeenCalledOnce()
    originRequest.emit('response', response(204))
    expect(await result).toEqual({ status: 'ok', delayMs: expect.any(Number) })
    for (const resource of [tunnelRequest, originRequest, tunnel, secured]) expect(resource.destroy).toHaveBeenCalledOnce()
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([407, 302, 503, 201])('fails closed on CONNECT %i and never makes a direct request', async status => {
    const io = fixture()
    const result = probeProxyDelay(PORT, new AbortController().signal)
    io.answerConnect(status)
    expect(await result).toEqual({ status: 'failed', delayMs: null })
    expect(io.tunnel.destroy).toHaveBeenCalledOnce()
    expect(transport.connect).not.toHaveBeenCalled()
    expect(transport.request).toHaveBeenCalledOnce()
  })

  it('rejects unexpected tunnel bytes before initiating a TLS handshake', async () => {
    const io = fixture()
    const result = probeProxyDelay(PORT, new AbortController().signal)
    io.answerConnect(200, Buffer.of(1))
    expect(await result).toEqual({ status: 'failed', delayMs: null })
    expect(transport.connect).not.toHaveBeenCalled()
  })

  it.each(['uncertified', 'TLS error'] as const)('does not send GET on %s', async (mode) => {
    const io = fixture()
    const result = probeProxyDelay(PORT, new AbortController().signal)
    io.answerConnect()
    if (mode === 'uncertified') {
      io.secured.authorized = false
      io.secured.emit('secureConnect')
    } else io.secured.emit('error', new Error('synthetic socket detail'))
    expect(await result).toEqual({ status: 'failed', delayMs: null })
    expect(transport.request).toHaveBeenCalledOnce()
    expect(io.secured.destroy).toHaveBeenCalledOnce()
  })

  it.each([200, 301, 403])('rejects origin HTTP %i without a redirect or retry', async status => {
    const io = fixture()
    const result = probeProxyDelay(PORT, new AbortController().signal)
    io.answerConnect()
    io.secured.emit('secureConnect')
    io.originRequest.emit('response', response(status))
    expect(await result).toEqual({ status: 'failed', delayMs: null })
    expect(transport.request).toHaveBeenCalledTimes(2)
  })

  it('bounds the full CONNECT, TLS and response sequence by the same five-second deadline', async () => {
    const io = fixture()
    const signal = new AbortController().signal
    const result = probeProxyDelay(PORT, signal)
    await vi.advanceTimersByTimeAsync(4_900)
    io.answerConnect()
    io.secured.emit('secureConnect')
    await vi.advanceTimersByTimeAsync(100)
    expect(await result).toEqual({ status: 'timeout', delayMs: null })
    expect(io.originRequest.destroy).toHaveBeenCalledOnce()
    expect(io.secured.destroy).toHaveBeenCalledOnce()
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    io.originRequest.emit('response', response(204))
    expect(transport.request).toHaveBeenCalledTimes(2)
  })

  it('does not accept a late 204 when the event loop delivers I/O before the timer', async () => {
    let now = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    try {
      const io = fixture()
      const result = probeProxyDelay(PORT, new AbortController().signal)
      io.answerConnect()
      io.secured.emit('secureConnect')
      now = 5_001
      io.originRequest.emit('response', response(204))
      expect(await result).toEqual({ status: 'timeout', delayMs: null })
    } finally { clock.mockRestore() }
  })

  it('on cancel destroys a detached late CONNECT without allowing TLS or fallback', async () => {
    const io = fixture()
    const lifetime = new AbortController()
    const result = probeProxyDelay(PORT, lifetime.signal)
    lifetime.abort()
    expect(await result).toEqual({ status: 'failed', delayMs: null })
    expect(io.tunnelRequest.destroy).toHaveBeenCalledOnce()
    io.answerConnect()
    expect(io.tunnel.destroy).toHaveBeenCalledOnce()
    expect(transport.connect).not.toHaveBeenCalled()
    expect(transport.request).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })
})
