import type { ReactNode, RefObject } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { Loader2, X } from 'lucide-react'

interface PanelProps {
  title: string
  description: string
  onClose: () => void
  onRestoreFocus: () => void
  locked?: boolean
  initialFocus?: RefObject<HTMLInputElement | null>
  children: ReactNode
}
export function Modal({ title, description, locked, children, onClose, onRestoreFocus, initialFocus }: PanelProps) {
  return <Dialog.Root open onOpenChange={open => { if (!open && !locked) onClose() }}>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay" /><Dialog.Content className="dialog add-dialog"
      onOpenAutoFocus={event => {
        const input = initialFocus?.current
        if (input && !input.disabled) { event.preventDefault(); input.focus() }
      }}
      onEscapeKeyDown={event => { if (locked) event.preventDefault() }}
      onInteractOutside={event => event.preventDefault()}
      onCloseAutoFocus={event => { event.preventDefault(); onRestoreFocus() }}>
      <header className="dialog-header"><div><Dialog.Title>{title}</Dialog.Title><Dialog.Description>{description}</Dialog.Description></div><Dialog.Close className="icon-button" aria-label="关闭对话框" disabled={locked}><X size={18} /></Dialog.Close></header>
      {children}
    </Dialog.Content></Dialog.Portal>
  </Dialog.Root>
}

export function ModalBody({ pending, error, children }: { pending?: boolean; error?: string | null; children?: ReactNode }) {
  return <div className="modal-content">
    {pending && <p role="status" className="operation-progress"><Loader2 size={16} className="spin" aria-hidden="true" />正在处理，请稍候…</p>}
    {error && <div className="inline-error" role="alert">{error}</div>}
    {children}
  </div>
}
