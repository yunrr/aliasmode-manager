import type { IpcMainInvokeEvent } from 'electron'
import {
  ManagerApiSchemas,
  PingNodesProgressEventSchema,
  PingNodesProgressRequestSchema,
  safeError,
  type ApiResult,
  type ManagerApi,
  type SafeError,
} from '../shared/contracts.js'
import { IPC_CHANNELS, PING_NODES_PROGRESS_IPC, type ManagerMethod } from '../shared/ipc-channels.js'

export interface IpcMainPort {
  handle(channel: string, listener: (event: IpcMainInvokeEvent, request: unknown) => Promise<unknown>): void
  removeHandler(channel: string): void
}

export function registerManagerIpc(
  ipcMain: IpcMainPort,
  api: ManagerApi,
  expectedRendererUrl: string,
  sender: IpcMainInvokeEvent['sender'],
): () => void {
  const registered: string[] = []
  const inFlightIds = new Set<string>()
  let active = true
  let documentVersion = 0
  const invalidate = () => { documentVersion++ }
  const navigationStarted = ({ isMainFrame }: { isMainFrame: boolean }) => { if (isMainFrame) invalidate() }
  const inPageNavigation = (_event: unknown, _url: string, isMainFrame: boolean) => { if (isMainFrame) invalidate() }
  // A same-URL reload can otherwise pass the URL check. Watch both start and commit.
  sender.on('did-start-navigation', navigationStarted)
  sender.on('did-navigate', invalidate)
  sender.on('did-navigate-in-page', inPageNavigation)

  for (const method of Object.keys(IPC_CHANNELS) as ManagerMethod[]) {
    const channel = IPC_CHANNELS[method]
    ipcMain.handle(channel, async (event, request) => {
      if (event.sender !== sender) return errorResult('INVALID_REQUEST', 'ipc')
      return dispatchManagerIpc(method, event, request, api, expectedRendererUrl)
    })
    registered.push(channel)
  }

  ipcMain.handle(PING_NODES_PROGRESS_IPC.invoke, async (event, input) => {
    try {
      if (event.sender !== sender) return errorResult('INVALID_REQUEST', 'ipc')
      const frame = event.senderFrame
      if (!frame) return errorResult('INVALID_REQUEST', 'ipc')
      const version = documentVersion
      const isCurrent = () => active && version === documentVersion && !sender.isDestroyed() &&
        !frame.detached && !frame.isDestroyed() && isTrustedTopFrame({ sender, senderFrame: frame }, expectedRendererUrl)
      if (!isCurrent()) return errorResult('INVALID_REQUEST', 'ipc')
      const parsed = PingNodesProgressRequestSchema.safeParse(input)
      if (!parsed.success || inFlightIds.has(parsed.data.requestId)) return errorResult('INVALID_REQUEST', 'validation')
      const { requestId, request } = parsed.data
      const remaining = new Set(request.nodeIds)
      inFlightIds.add(requestId)
      let pending = true
      try {
        const response = await api.pingNodes(request, result => {
          try {
            if (!pending || !isCurrent()) return
            const progress = PingNodesProgressEventSchema.safeParse({ requestId, result })
            if (!progress.success || !remaining.delete(progress.data.result.nodeId)) return
            frame.send(PING_NODES_PROGRESS_IPC.result, progress.data)
          } catch { /* A closing or navigating frame must not interrupt native cleanup. */ }
        })
        return validateResponse('pingNodes', response)
      } finally {
        pending = false
        inFlightIds.delete(requestId)
      }
    } catch { return errorResult('INTERNAL_ERROR', 'ipc') }
  })
  registered.push(PING_NODES_PROGRESS_IPC.invoke)

  return () => {
    active = false
    sender.off('did-start-navigation', navigationStarted)
    sender.off('did-navigate', invalidate)
    sender.off('did-navigate-in-page', inPageNavigation)
    for (const channel of registered) ipcMain.removeHandler(channel)
  }
}

export async function dispatchManagerIpc(
  method: ManagerMethod,
  event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>,
  request: unknown,
  api: ManagerApi,
  expectedRendererUrl: string,
): Promise<unknown> {
  try {
    if (!Object.hasOwn(IPC_CHANNELS, method) || !isTrustedTopFrame(event, expectedRendererUrl)) {
      return errorResult('INVALID_REQUEST', 'ipc')
    }
    const contract = ManagerApiSchemas[method]
    const parsedRequest = contract.request.safeParse(request)
    if (!parsedRequest.success) return errorResult('INVALID_REQUEST', 'validation')
    const rawResponse = method === 'getState' || method === 'getStandalone'
      ? await api[method]()
      : await (api[method] as (input: unknown) => Promise<unknown>).call(api, parsedRequest.data)
    return validateResponse(method, rawResponse)
  } catch {
    return errorResult('INTERNAL_ERROR', 'ipc')
  }
}

function validateResponse(method: ManagerMethod, response: unknown) {
  const parsed = ManagerApiSchemas[method].response.safeParse(response)
  return parsed.success ? parsed.data : errorResult('INTERNAL_ERROR', 'ipc')
}

function isTrustedTopFrame(
  event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>,
  expectedRendererUrl: string,
): boolean {
  const frame = event.senderFrame
  if (!frame || frame !== event.sender.mainFrame) return false
  return frame.url === expectedRendererUrl
}

function errorResult(code: SafeError['code'], stage: SafeError['stage']): ApiResult<never> {
  return { ok: false, error: safeError(code, stage, '') }
}
