import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { IPC_CHANNELS, PING_NODES_PROGRESS_IPC } from '../shared/ipc-channels.js'
import type { ManagerApi, NodePingResultDto, PingNodesProgressEvent, PingNodesRequest } from '../shared/contracts.js'

const pingObservers = new Map<string, (result: NodePingResultDto) => void>()

function receivePingResult(_event: IpcRendererEvent, message: PingNodesProgressEvent) {
  if (typeof message?.requestId !== 'string' || typeof message.result?.nodeId !== 'string') return
  pingObservers.get(message.requestId)?.(message.result)
}

async function pingWithProgress(request: PingNodesRequest, onResult: (result: NodePingResultDto) => void) {
  const requestId = globalThis.crypto.randomUUID()
  const pendingNodes = new Set(Array.isArray(request?.nodeIds) ? request.nodeIds : [])
  if (pingObservers.size === 0) ipcRenderer.on(PING_NODES_PROGRESS_IPC.result, receivePingResult)
  pingObservers.set(requestId, result => {
    if (!pendingNodes.delete(result.nodeId)) return
    try {
      // A context-bridged callback may throw or return a rejected promise.
      void Promise.resolve(onResult(result)).catch(() => { /* Observer only. */ })
    } catch { /* A failed observer must not change the invoke result. */ }
  })
  try { return await ipcRenderer.invoke(PING_NODES_PROGRESS_IPC.invoke, { requestId, request }) }
  finally {
    pingObservers.delete(requestId)
    if (pingObservers.size === 0) ipcRenderer.removeListener(PING_NODES_PROGRESS_IPC.result, receivePingResult)
  }
}

const managerApi: ManagerApi = {
  getState: () => ipcRenderer.invoke(IPC_CHANNELS.getState, {}),
  getStandalone: () => ipcRenderer.invoke(IPC_CHANNELS.getStandalone, {}),
  manageStandalone: (request) => ipcRenderer.invoke(IPC_CHANNELS.manageStandalone, request),
  saveBinding: (request) => ipcRenderer.invoke(IPC_CHANNELS.saveBinding, request),
  selectNode: (request) => ipcRenderer.invoke(IPC_CHANNELS.selectNode, request),
  deleteBinding: (request) => ipcRenderer.invoke(IPC_CHANNELS.deleteBinding, request),
  waitBindingApply: (request) => ipcRenderer.invoke(IPC_CHANNELS.waitBindingApply, request),
  renameBindingGroup: (request) => ipcRenderer.invoke(IPC_CHANNELS.renameBindingGroup, request),
  setPingUrl: (request) => ipcRenderer.invoke(IPC_CHANNELS.setPingUrl, request),
  moveBinding: (request) => ipcRenderer.invoke(IPC_CHANNELS.moveBinding, request),
  pingNodes: (request, onResult) => typeof onResult === 'function'
    ? pingWithProgress(request, onResult) : ipcRenderer.invoke(IPC_CHANNELS.pingNodes, request),
  saveSubscription: (request) => ipcRenderer.invoke(IPC_CHANNELS.saveSubscription, request),
  deleteSubscription: (request) => ipcRenderer.invoke(IPC_CHANNELS.deleteSubscription, request),
  updateSubscriptions: (request) => ipcRenderer.invoke(IPC_CHANNELS.updateSubscriptions, request),
  setSubscriptionRoute: (request) => ipcRenderer.invoke(IPC_CHANNELS.setSubscriptionRoute, request),
}

contextBridge.exposeInMainWorld('managerApi', Object.freeze(managerApi))
