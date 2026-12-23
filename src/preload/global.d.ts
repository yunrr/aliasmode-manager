import type { ManagerApi } from '../shared/contracts.js'

declare global {
  interface Window {
    readonly managerApi: ManagerApi
  }
}

export {}
