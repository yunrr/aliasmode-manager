import { useId, useRef, useState, type FormEvent } from 'react'
import { Folder, Link2, Plus, RefreshCcw, Rss } from 'lucide-react'
import { SubscriptionUrlSchema, type SaveSubscriptionRequest, type SourceDto, type SubscriptionUpdateDto } from '../shared/contracts'
import { errorLabel, nodeRouteScheduleHelp } from './model'
import { Modal, ModalBody } from './Operations'

type SubscriptionDraft = Omit<SaveSubscriptionRequest, 'expectedRevision'>
export type UpdateOutcome = SubscriptionUpdateDto['results'][number] & { lastReadAt: string }
const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
const numberFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })
const intervals = [0, 15, 30, 60, 180, 360, 720, 1440, 10080]
const subscriptionLinkHelp = '支持公网 HTTPS 的 Clash/Mihomo 配置（YAML 或 JSON），以及明文或 Base64 编码的节点列表。不支持直接粘贴订阅原文或单个节点链接。'
const invalidLink = '请输入有效的公网 HTTPS 订阅链接。'
const passwordInput = { type: 'password', autoComplete: 'off', spellCheck: false, maxLength: 8192 } as const

function intervalLabel(minutes: number) {
  if (!minutes) return '关闭'
  if (minutes % 1440 === 0) return `每 ${minutes / 1440} 天`
  if (minutes % 60 === 0) return `每 ${minutes / 60} 小时`
  return `每 ${minutes} 分钟`
}

function readLink(input: HTMLInputElement) {
  const value = input.disabled ? '' : input.value.trim()
  input.value = ''
  return value
}

function formatBytes(bytes: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
  let index = 0
  while (bytes >= 1024 && index < units.length - 1) { bytes /= 1024; index++ }
  return `${numberFormat.format(bytes)} ${units[index]}`
}

export function SubscriptionHeading({ busy, hasSources, onAdd, onUpdate }: { busy: boolean; hasSources: boolean; onAdd: (button: HTMLButtonElement) => void; onUpdate: () => void }) {
  return <section className="page-heading subscription-heading">
    <div><div className="eyebrow">SUBSCRIPTIONS</div><h1>订阅管理<span className="title-dot">.</span></h1><p>管理订阅和更新频率。更新节点目录不会切换正在运行的端口。</p></div>
    <div className="heading-actions"><button className="button subtle" disabled={busy || !hasSources} onClick={onUpdate}><RefreshCcw size={15} aria-hidden="true" />更新全部</button>
      <button className="button subtle" disabled={busy} onClick={event => onAdd(event.currentTarget)}><Plus size={16} aria-hidden="true" />添加订阅</button></div>
  </section>
}

export function QuickSubscriptionForm({ disabled, downloadBlocked, onSave }: {
  disabled: boolean; downloadBlocked: boolean; onSave: (draft: SubscriptionDraft) => void
}) {
  const [validation, setValidation] = useState(false)
  const link = useRef<HTMLInputElement>(null)
  const id = useId()
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (disabled || !link.current) return
    const url = readLink(link.current)
    if (!SubscriptionUrlSchema.safeParse(url).success) {
      setValidation(true); link.current.focus(); return
    }
    setValidation(false)
    onSave({ url })
  }
  return <form className="allocation-panel subscription-quick" noValidate aria-label="快速添加订阅" onSubmit={submit}>
    <label htmlFor={`${id}-link`}><Link2 size={16} aria-hidden="true" />粘贴订阅链接</label>
    <div className="subscription-quick-entry">
      <input id={`${id}-link`} ref={link} {...passwordInput} placeholder="https://…" required disabled={disabled}
        aria-invalid={validation || undefined} aria-describedby={`${id}-help${validation ? ` ${id}-error` : ''}`} onChange={() => setValidation(false)} />
      <button className="button primary" type="submit" disabled={disabled}><Plus size={16} aria-hidden="true" />快速添加</button>
    </div>
    <p className="subscription-field-help" id={`${id}-help`}>{downloadBlocked ? '已选的下载节点不可用。请先更改订阅下载方式。' : '链接会隐藏。无需填写名称，自动更新默认关闭；可通过「添加订阅」预先设置。'}</p>
    {validation && <p id={`${id}-error`} className="inline-error" role="alert">{invalidLink}</p>}
  </form>
}

function Usage({ usage }: { usage: SourceDto['usage'] }) {
  const { upload, download, total } = usage ?? {}
  const used = upload !== undefined && download !== undefined ? upload + download : undefined
  return <>
    <div><dt>流量</dt><dd>{used === undefined ? '已用未提供' : `已用 ${formatBytes(used)}`} / {total === undefined ? '总额未提供' : `总额 ${formatBytes(total)}`}</dd>
      {used === undefined && upload !== undefined && <dd>上传 {formatBytes(upload)}</dd>}
      {used === undefined && download !== undefined && <dd>下载 {formatBytes(download)}</dd>}</div>
    <div><dt>到期</dt><dd><Expiry seconds={usage?.expire} /></dd></div>
  </>
}

function Expiry({ seconds }: { seconds?: number }) {
  if (seconds === undefined) return '未提供'
  const expiry = new Date(seconds * 1000)
  if (!Number.isFinite(expiry.getTime())) return '日期不可用'
  const expired = expiry.getTime() <= Date.now()
  return <span className={expired ? 'warning-text' : undefined}>{expired && '已到期 · '}<time dateTime={expiry.toISOString()}>{timeFormat.format(expiry)}</time></span>
}

export function Subscriptions({ sources, unavailable, outcomes, busy, downloadBlocked, manualOnlyRoute, onAdd, onEdit, onDelete, onUpdate }: {
  sources: SourceDto[]; unavailable: ReadonlyMap<string, number>; outcomes: ReadonlyMap<string, UpdateOutcome>; busy: boolean; downloadBlocked: boolean; manualOnlyRoute: boolean
  onAdd: (button: HTMLButtonElement) => void; onEdit: (source: SourceDto, button: HTMLButtonElement) => void
  onDelete: (source: SourceDto, button: HTMLButtonElement) => void; onUpdate: (source: SourceDto) => void
}) {
  return <>
    <section className="allocation-panel subscription-panel" aria-label="订阅列表" aria-busy={busy}>
      {sources.length ? <ul>{sources.map(source => {
        const outcome = outcomes.get(source.id)
        const update = outcome?.lastReadAt === source.lastReadAt ? outcome : undefined
        const unavailableCount = unavailable.get(source.id) ?? 0
        const skipped = source.skippedCount ?? 0
        const minutes = source.autoUpdateMinutes ?? 0
        const suspended = manualOnlyRoute && minutes > 0
        return <li key={source.id} className="subscription-row">
          <div className="subscription-identity"><Folder size={19} aria-hidden="true" /><div><h2>{source.subscriptionName}</h2>
            <p className="subscription-counts"><span>已识别 {source.nodeCount} 个节点</span>{unavailableCount > 0 && <span>{unavailableCount} 个不可新绑定</span>}{skipped > 0 && <span className="warning-text">跳过 {skipped} 项</span>}</p></div></div>
          <div className="subscription-actions">
            <button className="button subtle" disabled={busy || downloadBlocked} aria-label={`更新 ${source.subscriptionName}`} onClick={() => onUpdate(source)}>更新</button>
            <button className="button subtle" disabled={busy} aria-label={`编辑 ${source.subscriptionName}`} onClick={event => onEdit(source, event.currentTarget)}>编辑</button>
            <button className="button subtle" disabled={busy} aria-label={`删除 ${source.subscriptionName}`} onClick={event => onDelete(source, event.currentTarget)}>删除</button>
          </div>
          <dl className="subscription-meta">
            <div><dt>上次成功</dt><dd><time dateTime={source.lastReadAt}>{timeFormat.format(new Date(source.lastReadAt))}</time></dd></div>
            <Usage usage={source.usage} />
            <div><dt>自动更新</dt><dd className={suspended ? 'warning-text' : undefined}>{suspended && '已暂停 · '}{intervalLabel(minutes)}</dd></div>
          </dl>
          {update && <p className={`subscription-outcome ${!update.ok || skipped ? 'warning-text' : ''}`}><strong>{update.ok ? skipped ? '已更新 · 部分条目已跳过' : '已更新' : '更新失败 · 已保留上次数据'}</strong>{update.error && `：${errorLabel(update.error)}`}</p>}
        </li>
      })}</ul> : <div className="state-card compact"><Rss size={30} aria-hidden="true" /><h2>添加你的第一条订阅</h2><p>{subscriptionLinkHelp}</p>
        <button className="button subtle" disabled={busy || downloadBlocked} onClick={event => onAdd(event.currentTarget)}>添加第一条订阅</button></div>}
    </section>
    {sources.length > 0 && <p className="context-note subscription-note">更新失败会保留上次成功的数据。已识别的节点不一定可用于固定绑定，详情见节点目录。目录变更将在独立内核重启后应用。</p>}
  </>
}

export function SubscriptionForm({ source, busy, disabled, downloadBlocked, manualOnlyRoute, error, onClose, onRestoreFocus, onReload, onSave }: {
  source?: SourceDto; busy: boolean; disabled: boolean; downloadBlocked: boolean; manualOnlyRoute: boolean; error: string | null
  onClose: () => void; onRestoreFocus: () => void; onReload?: () => void; onSave: (draft: SubscriptionDraft) => void
}) {
  const initialInterval = source?.autoUpdateMinutes ?? 0
  const [minutes, setMinutes] = useState(initialInterval)
  const [name, setName] = useState(source?.subscriptionName ?? '')
  const [validation, setValidation] = useState<'name' | 'link' | null>(null)
  const link = useRef<HTMLInputElement>(null)
  const nameInput = useRef<HTMLInputElement>(null)
  const help = useId()
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (disabled || !link.current || (!source && downloadBlocked)) return
    const url = readLink(link.current)
    const subscriptionName = name.trim()
    if (source && !subscriptionName) { setValidation('name'); nameInput.current?.focus(); return }
    if ((!source || url) && !SubscriptionUrlSchema.safeParse(url).success) { setValidation('link'); link.current.focus(); return }
    setValidation(null)
    onSave({
      ...(source ? { id: source.id } : {}),
      ...(subscriptionName && subscriptionName !== source?.subscriptionName.trim() ? { subscriptionName } : {}),
      ...(url ? { url } : {}),
      ...(minutes !== initialInterval ? { autoUpdateMinutes: minutes } : {}),
    })
  }
  const linkInput = <div className="form-field"><label htmlFor={`${help}-link`}>{source ? '新订阅链接（可选）' : 'HTTPS 订阅链接'}</label>
    <input id={`${help}-link`} ref={link} {...passwordInput} required={!source} disabled={disabled || downloadBlocked}
      aria-invalid={validation === 'link' || undefined} aria-describedby={help} onChange={() => setValidation(null)} />
    <small id={help}>{downloadBlocked ? '已选的下载节点不可用。仍可修改名称或自动更新；替换链接前请更改下载方式。' : <>{subscriptionLinkHelp}{source ? ' 不会显示旧链接。更换链接可能影响已有绑定，请先核对新订阅。' : ' 链接不会在列表中显示。'}</>}</small></div>
  return <Modal title={source ? '编辑订阅' : '添加订阅'} description={source ? '留空即保留旧链接；仅保存名称或更新间隔不会下载。' : '只需链接即可添加。保存后读取节点，不会改动正在运行的配置。'} onClose={onClose} onRestoreFocus={onRestoreFocus} locked={busy}
    initialFocus={source ? nameInput : link}>
    <form className="subscription-edit-form" noValidate onSubmit={submit}><div className="form-fields subscription-edit-fields">
      {!source && linkInput}
      <div className="form-field"><label htmlFor={`${help}-name-input`}>订阅名称</label>
        <input id={`${help}-name-input`} ref={nameInput} maxLength={128} required={!!source} value={name} disabled={disabled} aria-invalid={validation === 'name' || undefined}
          aria-describedby={source ? undefined : `${help}-name`} onChange={event => { setName(event.target.value); setValidation(null) }} placeholder={source ? undefined : '留空自动命名'} />
        {!source && <small id={`${help}-name`}>选填，留空使用「订阅 N」。</small>}</div>
      <div className="form-field"><label htmlFor={`${help}-interval-input`}>自动更新</label>
        <select id={`${help}-interval-input`} value={minutes} disabled={disabled} aria-describedby={`${help}-interval`} onChange={event => setMinutes(Number(event.target.value))}>
          {[...new Set([...intervals, initialInterval])].sort((a, b) => a - b).map(interval => <option key={interval} value={interval}>{intervalLabel(interval)}</option>)}
        </select><small id={`${help}-interval`}>{manualOnlyRoute ? nodeRouteScheduleHelp : '仅在 Manager 运行期间按所选间隔更新。'}</small></div>
      {source && linkInput}
      <ModalBody pending={busy} error={validation === 'name' ? '请输入订阅名称。' : validation === 'link' ? invalidLink : error}>
        {onReload && <p className="subscription-field-help">重新载入不会自动提交更改，关闭后需重新检查并编辑。</p>}
      </ModalBody>
    </div><footer className="dialog-footer"><button type="button" className="button subtle" disabled={busy} onClick={onClose}>取消</button>
      {onReload ? <button type="button" className="button primary" disabled={busy} onClick={onReload}>关闭并重新载入</button>
        : <button type="submit" className="button primary" disabled={disabled || (!source && downloadBlocked)}>{source ? '保存订阅' : '添加并读取'}</button>}</footer></form>
  </Modal>
}
