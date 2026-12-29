import { useMemo } from 'react'
import type { ManagerApi } from '../shared/contracts'
import { createDesktopAdapter } from './adapter'
import { DesktopUnavailable, ManagerView } from './App'
import { desktopPingStorage } from './ping-cache'

export function RendererEntry() {
  // The preload types describe Electron; a normal browser has no bridge.
  const api = (window as { readonly managerApi?: ManagerApi }).managerApi
  const adapter = useMemo(() => api ? createDesktopAdapter(api) : null, [api])
  const pingStorage = useMemo(() => adapter ? desktopPingStorage() : undefined, [adapter])
  return adapter ? <ManagerView adapter={adapter} mode="desktop" pingStorage={pingStorage} /> : <DesktopUnavailable />
}
