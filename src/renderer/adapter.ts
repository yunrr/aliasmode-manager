import type { ApiResult, ManagerApi, SafeError } from '../shared/contracts'

export type RendererAdapter = ManagerApi
export type RunAction = <T>(label: string, request: () => Promise<ApiResult<T>>, options?: {
  after?: (value: T) => void
  settled?: (value: T | null) => void
  isCurrent?: () => boolean
  onError?: (error: SafeError | null) => void
}) => Promise<T | null>

export function createDesktopAdapter(api: ManagerApi): RendererAdapter {
  return {
    getState: () => api.getState(),
    getStandalone: () => api.getStandalone(),
    manageStandalone: request => api.manageStandalone(request),
    saveBinding: request => api.saveBinding({ ...request, deferApply: true }),
    selectNode: request => api.selectNode({ ...request, deferApply: true }),
    deleteBinding: request => api.deleteBinding({ ...request, deferApply: true }),
    waitBindingApply: request => api.waitBindingApply(request),
    renameBindingGroup: request => api.renameBindingGroup(request),
    setPingUrl: request => api.setPingUrl(request),
    moveBinding: request => api.moveBinding(request),
    pingNodes: (request, onResult) => onResult ? api.pingNodes(request, onResult) : api.pingNodes(request),
    saveSubscription: request => api.saveSubscription(request),
    deleteSubscription: request => api.deleteSubscription(request),
    updateSubscriptions: request => api.updateSubscriptions(request),
    setSubscriptionRoute: request => api.setSubscriptionRoute(request),
  }
}
