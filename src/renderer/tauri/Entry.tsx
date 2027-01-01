import { isTauri } from '@tauri-apps/api/core'
import { DesktopUnavailable, ManagerView } from '../App'
import { createDesktopAdapter } from '../adapter'
import { desktopPingStorage } from '../ping-cache'
import { tauriManagerApi } from './adapter'
import { WindowControls } from './WindowControls'
import './window.css'

const adapter = {
  ...createDesktopAdapter(tauriManagerApi),
  setStartHidden: (enabled: boolean) => tauriManagerApi.manageStandalone({ action: 'setStartHidden', enabled }),
}

export function TauriEntry() {
  if (!isTauri()) return <DesktopUnavailable />
  return <ManagerView adapter={adapter} mode="desktop" pingStorage={desktopPingStorage()} windowControls={<WindowControls />} />
}
