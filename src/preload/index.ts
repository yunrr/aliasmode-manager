import { contextBridge, ipcRenderer } from 'electron'
import { IPC_CHANNELS } from '../shared/ipc-channels.js'
import type { ManagerApi } from '../shared/contracts.js'

const managerApi: ManagerApi = {
  getState: () => ipcRenderer.invoke(IPC_CHANNELS.getState, {}),
  getStandalone: () => ipcRenderer.invoke(IPC_CHANNELS.getStandalone, {}),
  manageStandalone: (request) => ipcRenderer.invoke(IPC_CHANNELS.manageStandalone, request),
  saveBinding: (request) => ipcRenderer.invoke(IPC_CHANNELS.saveBinding, request),
  selectNode: (request) => ipcRenderer.invoke(IPC_CHANNELS.selectNode, request),
  deleteBinding: (request) => ipcRenderer.invoke(IPC_CHANNELS.deleteBinding, request),
  moveBinding: (request) => ipcRenderer.invoke(IPC_CHANNELS.moveBinding, request),
  pingNodes: (request) => ipcRenderer.invoke(IPC_CHANNELS.pingNodes, request),
  saveSubscription: (request) => ipcRenderer.invoke(IPC_CHANNELS.saveSubscription, request),
  deleteSubscription: (request) => ipcRenderer.invoke(IPC_CHANNELS.deleteSubscription, request),
  updateSubscriptions: (request) => ipcRenderer.invoke(IPC_CHANNELS.updateSubscriptions, request),
  setSubscriptionRoute: (request) => ipcRenderer.invoke(IPC_CHANNELS.setSubscriptionRoute, request),
}

contextBridge.exposeInMainWorld('managerApi', Object.freeze(managerApi))
