import type { ManagerApi } from './contracts.js'

export const IPC_CHANNELS = Object.freeze({
  getState: 'manager:get-state',
  getStandalone: 'manager:get-standalone',
  manageStandalone: 'manager:manage-standalone',
  saveBinding: 'manager:save-binding',
  selectNode: 'manager:select-node',
  deleteBinding: 'manager:delete-binding',
  waitBindingApply: 'manager:wait-binding-apply',
  renameBindingGroup: 'manager:rename-binding-group',
  setPingUrl: 'manager:set-ping-url',
  moveBinding: 'manager:move-binding',
  pingNodes: 'manager:ping-nodes',
  saveSubscription: 'manager:save-subscription',
  deleteSubscription: 'manager:delete-subscription',
  updateSubscriptions: 'manager:update-subscriptions',
  setSubscriptionRoute: 'manager:set-subscription-route',
} as const satisfies Record<keyof ManagerApi, string>)

// One opt-in invoke channel and one main-to-preload event; neither is a public bridge method.
export const PING_NODES_PROGRESS_IPC = Object.freeze({
  invoke: 'manager:ping-nodes-with-progress',
  result: 'manager:ping-nodes-progress',
} as const)

export type ManagerMethod = keyof typeof IPC_CHANNELS
