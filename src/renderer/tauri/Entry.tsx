import { isTauri } from '@tauri-apps/api/core'
import { DesktopUnavailable, ManagerView } from '../App'
import { createDesktopAdapter } from '../adapter'
import aliasmodeIcon from '../assets/aliasmode.svg'
import { desktopPingStorage } from '../ping-cache'
import { tauriManagerApi } from './adapter'
import { WindowControls } from './WindowControls'

const adapter = {
  ...createDesktopAdapter(tauriManagerApi),
  setStartHidden: (enabled: boolean) => tauriManagerApi.manageStandalone({ action: 'setStartHidden', enabled }),
}

// Match the initial document so mounting React keeps the loading content in place.
function TauriStartup() {
  return (
    <main className="tauri-startup">
      <div>
        <section aria-label="正在载入工作空间" aria-busy="true">
          <img src={aliasmodeIcon} width="52" height="52" alt="" />
          <p className="tauri-startup-brand">AliasMode</p>
        </section>
        <p role="status">正在载入工作空间…</p>
      </div>
    </main>
  )
}

export function TauriEntry() {
  if (!isTauri()) return <DesktopUnavailable />
  return <ManagerView adapter={adapter} mode="desktop" pingStorage={desktopPingStorage()} windowControls={<WindowControls />} initialLoading={<TauriStartup />} />
}
