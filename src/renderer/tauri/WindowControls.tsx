import { getCurrentWindow } from '@tauri-apps/api/window'
import { useEffect, useRef, useState } from 'react'

type WindowAction = 'minimize' | 'toggleMaximize' | 'close'

export function WindowControls() {
  const [desktopWindow] = useState(getCurrentWindow)
  const [maximized, setMaximized] = useState(false)
  const [actionFailed, setActionFailed] = useState(false)
  const refresh = useRef<(() => void) | null>(null)

  useEffect(() => {
    let latestRead = 0
    const syncMaximized = async () => {
      const read = ++latestRead
      try {
        const value = await desktopWindow.isMaximized()
        if (read === latestRead) setMaximized(value)
      } catch {
        // Keep the last known state and try again on the next resize or toggle.
      }
    }
    const onResize = () => { void syncMaximized() }
    refresh.current = onResize
    window.addEventListener('resize', onResize)
    onResize()
    return () => {
      window.removeEventListener('resize', onResize)
      refresh.current = null
      latestRead++
    }
  }, [desktopWindow])

  async function run(action: WindowAction) {
    const sync = refresh.current
    setActionFailed(false)
    try {
      await desktopWindow[action]()
      if (action === 'toggleMaximize' && sync === refresh.current) sync?.()
    } catch {
      if (sync === refresh.current) setActionFailed(true)
    }
  }

  const maximizeLabel = maximized ? '还原' : '最大化'
  return (
    <div className="window-controls" role="group" aria-label="窗口控制" onMouseDown={event => {
      // Caption button clicks must leave focus in the open dialog.
      if (event.currentTarget.ownerDocument.querySelector('.dialog[data-state="open"]')) event.preventDefault()
    }}>
      <span className="window-action-status" role="status">{actionFailed ? '窗口操作失败' : ''}</span>
      <button type="button" className="window-button" aria-label="最小化" title="最小化" onClick={() => void run('minimize')}>
        <span className="window-glyph window-glyph--minimize" aria-hidden="true" />
      </button>
      <button type="button" className="window-button" aria-label={maximizeLabel} title={maximizeLabel} onClick={() => void run('toggleMaximize')}>
        <span className={`window-glyph window-glyph--${maximized ? 'restore' : 'maximize'}`} aria-hidden="true" />
      </button>
      <button type="button" className="window-button window-button--close" aria-label="关闭窗口" title="关闭窗口" onClick={() => void run('close')}>
        <span className="window-glyph window-glyph--close" aria-hidden="true" />
      </button>
    </div>
  )
}
