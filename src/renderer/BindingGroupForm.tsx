import { useId, useRef, useState, type FormEvent } from 'react'
import { BindingGroupSchema } from '../shared/contracts'
import { Modal, ModalBody } from './Operations'

export function BindingGroupForm({ from, groups, busy, disabled, applyReason, error, onClose, onRestoreFocus, onSave }: {
  from: string; groups: string[]; busy: boolean; disabled: boolean; applyReason: string | null; error: string | null
  onClose: () => void; onRestoreFocus: () => void; onSave: (to: string) => void
}) {
  const [draft, setDraft] = useState(from)
  const [validation, setValidation] = useState('')
  const field = useRef<HTMLInputElement>(null)
  const help = useId()

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (disabled || applyReason) return
    const parsed = BindingGroupSchema.safeParse(draft)
    const problem = !parsed.success || !parsed.data ? '请输入有效的分组名称。'
      : parsed.data !== from && groups.includes(parsed.data) ? '此分组名称已存在。' : ''
    if (problem || !parsed.success) {
      setValidation(problem)
      field.current?.focus()
      return
    }
    setValidation('')
    onSave(parsed.data)
  }

  return <Modal title="重命名端口分组" description="此分组内的所有端口都会使用新名称，包括当前筛选隐藏的端口。"
    initialFocus={field} onClose={onClose} onRestoreFocus={onRestoreFocus} locked={busy}>
    <form onSubmit={submit} noValidate>
      <div className="form-fields">
        <label><span>新分组名称</span>
          <input ref={field} value={draft} maxLength={128} required disabled={disabled} aria-invalid={!!validation || undefined}
            aria-describedby={help} onChange={event => { setDraft(event.target.value); setValidation('') }} />
        </label>
        <div id={help}><ModalBody pending={busy} error={validation || error}>{applyReason && <p role="status">{applyReason}</p>}</ModalBody></div>
      </div>
      <footer className="dialog-footer">
        <button className="button subtle" type="button" disabled={busy} onClick={onClose}>取消</button>
        <button className="button primary" type="submit" disabled={disabled || !!applyReason}>保存名称</button>
      </footer>
    </form>
  </Modal>
}
