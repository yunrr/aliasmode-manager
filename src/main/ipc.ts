import type { IpcMainInvokeEvent } from 'electron'
import {
  ManagerApiSchemas,
  safeError,
  type ApiResult,
  type ManagerApi,
  type SafeError,
} from '../shared/contracts.js'
import { IPC_CHANNELS, type ManagerMethod } from '../shared/ipc-channels.js'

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

  for (const method of Object.keys(IPC_CHANNELS) as ManagerMethod[]) {
    const channel = IPC_CHANNELS[method]
    ipcMain.handle(channel, async (event, request) => {
      if (event.sender !== sender) return errorResult('INVALID_REQUEST', 'ipc')
      return dispatchManagerIpc(method, event, request, api, expectedRendererUrl)
    })
    registered.push(channel)
  }

  return () => {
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
    const parsedResponse = contract.response.safeParse(rawResponse)
    return parsedResponse.success ? parsedResponse.data : errorResult('INTERNAL_ERROR', 'ipc')
  } catch {
    return errorResult('INTERNAL_ERROR', 'ipc')
  }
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
