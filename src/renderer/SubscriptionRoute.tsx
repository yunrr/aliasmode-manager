import { useId, useMemo, useRef, useState, type FormEvent } from 'react'
import { Pencil, Route, Search } from 'lucide-react'
import { PortSchema, type ManagerStateDto, type SubscriptionRoute } from '../shared/contracts'
import { filterNodes, nodeRouteScheduleHelp, pickerNodes, sameSubscriptionRoute, subscriptionRouteTarget } from './model'
import { Modal, ModalBody } from './Operations'

const routeLabels = { direct: '直连', node: '已有节点', local: '本机代理' } as const
const protocolLabels = { http: 'HTTP CONNECT', socks5: 'SOCKS5' } as const
const pageSize = 6
const nodeHelp = '在设置中确认可信 Mihomo 内核。每次通过节点下载前会请你确认，仅临时启动独立实例。'

type NetworkDirectory = Pick<ManagerStateDto, 'nodes' | 'sources'>
type RouteTarget = ReturnType<typeof subscriptionRouteTarget>

export function SubscriptionRouteSummary({ route, target, busy, onEdit }: {
  route: SubscriptionRoute; target: RouteTarget | null; busy: boolean; onEdit: (button: HTMLButtonElement) => void
}) {
  const heading = useId()
  return <section className="allocation-panel subscription-route" aria-labelledby={heading}>
    <div className="subscription-route-overview">
      <div className="subscription-route-identity">
        <span className="subscription-route-icon"><Route size={18} aria-hidden="true" /></span>
        <div><h2 id={heading}>订阅下载方式</h2>
          <p className="subscription-route-value"><strong>{routeLabels[route.mode]}</strong>
            {route.mode === 'direct' && <span>不使用代理</span>}
            {route.mode === 'local' && <span>{protocolLabels[route.protocol]} · <code>127.0.0.1:{route.port}</code></span>}
            {target?.node && <span>{target.node.name} · {target.source?.subscriptionName ?? '来源已不可用'}</span>}
          </p>
        </div>
      </div>
      <button className="button subtle" disabled={busy} onClick={event => onEdit(event.currentTarget)}><Pencil size={14} aria-hidden="true" />更改下载方式</button>
    </div>
    {target && !target.eligible && <p className="subscription-route-warning warning-text">已选节点不可用。请重新选择节点或保存其他下载方式；不会自动直连。</p>}
    {target?.eligible && <p>{nodeHelp}</p>}
    {route.mode === 'node' && <p className="subscription-route-warning warning-text">{nodeRouteScheduleHelp}</p>}
    <p className="subscription-route-footnote">用于添加订阅、替换链接和更新，不改变端口绑定。订阅域名在本机解析并检查为公网地址，代理失败不会回退到直连。</p>
  </section>
}

function NodeChoices({ directory, nodeId, onSelect }: {
  directory: NetworkDirectory; nodeId: string; onSelect: (id: string) => void
}) {
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const group = useId()
  const { nodes, sources } = directory
  const candidates = useMemo(() => {
    const sourceIds = new Set(sources.map(source => source.id))
    return pickerNodes(nodes, sources).filter(node => sourceIds.has(node.sourceId) && !node.disabledReason)
  }, [nodes, sources])
  const hits = useMemo(() => filterNodes(candidates, query), [candidates, query])
  const selected = candidates.find(node => node.id === nodeId)
  const pages = Math.max(1, Math.ceil(hits.length / pageSize))
  const current = Math.min(page, pages - 1)

  return <div className="subscription-node-choices">
    <p className="subscription-field-help">{nodeHelp} 无需先绑定端口。</p>
    {selected ? <p className="subscription-route-draft">当前选择：<strong>{selected.name}</strong> · {selected.subscription}</p>
      : nodeId ? <p className="warning-text subscription-field-help">原节点不可用，请重新选择。</p> : null}
    {candidates.length ? <>
      <label className="search-box subscription-node-search"><Search size={15} aria-hidden="true" /><span className="sr-only">搜索节点或订阅</span>
        <input type="search" placeholder="搜索节点或订阅" value={query} onChange={event => { setQuery(event.target.value); setPage(0) }}
          onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault() }} />
      </label>
      <div className="subscription-node-pagination">
        <p role="status" aria-atomic="true">{hits.length ? `${hits.length} 个节点 · 第 ${current + 1} / ${pages} 页` : '没有匹配的节点，请更换搜索词。'}</p>
        {pages > 1 && <div>
          <button type="button" className="button subtle" aria-disabled={current === 0} onClick={() => { if (current > 0) setPage(current - 1) }}>上一页</button>
          <button type="button" className="button subtle" aria-disabled={current === pages - 1} onClick={() => { if (current < pages - 1) setPage(current + 1) }}>下一页</button>
        </div>}
      </div>
      {!!hits.length && <fieldset className="subscription-node-results"><legend className="sr-only">可用节点</legend>
        {hits.slice(current * pageSize, (current + 1) * pageSize).map(node => <label key={node.id} className="subscription-node-option">
          <input type="radio" name={group} value={node.id} checked={nodeId === node.id} onChange={() => onSelect(node.id)} />
          <span><strong>{node.name}</strong><small>来源：{node.subscription}</small></span>
        </label>)}
      </fieldset>}
    </> : <p role="status" className="subscription-field-help">尚无可用节点。请选择直连或本机代理，读取可用的订阅后再切换。</p>}
  </div>
}

export function SubscriptionRouteForm({ route, directory, busy, disabled, error, onClose, onRestoreFocus, onReload, onSave }: {
  route: SubscriptionRoute; directory: NetworkDirectory; busy: boolean; disabled: boolean; error: string | null
  onClose: () => void; onRestoreFocus: () => void; onReload?: () => void; onSave: (route: SubscriptionRoute) => void
}) {
  const [mode, setMode] = useState(route.mode)
  const [nodeId, setNodeId] = useState(route.mode === 'node' ? route.nodeId : '')
  const [protocol, setProtocol] = useState(route.mode === 'local' ? route.protocol : 'http')
  const [port, setPort] = useState(route.mode === 'local' ? String(route.port) : '')
  const [validation, setValidation] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const portError = useId()
  const scheduleHelp = useId()
  const nodeAvailable = mode === 'node' && subscriptionRouteTarget(directory, nodeId).eligible
  const candidate: SubscriptionRoute = mode === 'node' ? { mode, nodeId } : mode === 'local' ? { mode, protocol, port: Number(port) } : { mode }
  const validPort = /^\d+$/.test(port) && PortSchema.safeParse(Number(port)).success
  const saveDisabled = disabled || (mode === 'node' && !nodeAvailable) || (sameSubscriptionRoute(route, candidate) && (mode !== 'local' || validPort))

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saveDisabled) return
    if (mode === 'local' && !validPort) { setValidation(true); input.current?.focus(); return }
    setValidation(false)
    onSave(candidate)
  }

  return <Modal title="更改下载方式" description="保存后用于所有订阅的下载；不会立即读取订阅或改变端口绑定。" onClose={onClose} onRestoreFocus={onRestoreFocus} locked={busy}>
    <form noValidate className="subscription-route-form" onSubmit={submit}>
      <div className="subscription-route-scroll"><fieldset disabled={disabled} className="subscription-route-fields">
        <legend className="sr-only">订阅下载设置</legend>
        <label className="form-field">下载方式<select value={mode} aria-describedby={mode === 'node' ? scheduleHelp : undefined} onChange={event => { setMode(event.target.value as SubscriptionRoute['mode']); setValidation(false) }}>
          <option value="direct">{routeLabels.direct}</option><option value="node">{routeLabels.node}</option><option value="local">{routeLabels.local}</option>
        </select></label>
        {mode === 'direct' && <p className="subscription-field-help">直接连接已通过公网地址检查的订阅服务，不使用代理。</p>}
        {mode === 'node' && <>
          <p className="subscription-field-help warning-text" id={scheduleHelp}>{nodeRouteScheduleHelp}{directory.sources.some(source => !!source.autoUpdateMinutes) && ' 已设置的间隔会保留。'}</p>
          <NodeChoices directory={directory} nodeId={nodeId} onSelect={setNodeId} />
        </>}
        {mode === 'local' && <div className="subscription-local-fields">
          <label className="form-field">代理协议<select value={protocol} onChange={event => setProtocol(event.target.value === 'socks5' ? 'socks5' : 'http')}>
            <option value="http">{protocolLabels.http}</option><option value="socks5">{protocolLabels.socks5}</option>
          </select></label>
          <div className="form-field"><label htmlFor={`${portError}-input`}>代理端口</label>
            <input id={`${portError}-input`} ref={input} className="mono" inputMode="numeric" required value={port} placeholder="例如 7890"
              aria-invalid={validation || undefined} aria-describedby={portError} onChange={event => { setPort(event.target.value); setValidation(false) }} />
            <small id={portError}>{validation ? <span role="alert" className="warning-text">请输入 1–65535 之间的整数端口。</span> : '端口范围：1–65535。'}</small>
          </div>
          <p className="subscription-field-help">地址固定为 <code>127.0.0.1</code>，仅支持无认证代理。保存不会检测代理连接。</p>
        </div>}
      </fieldset><ModalBody pending={busy} error={error} /></div>
      <footer className="dialog-footer">
        <button type="button" className="button subtle" disabled={busy} onClick={onClose}>取消</button>
        {onReload && <button type="button" className="button subtle" disabled={busy} onClick={onReload}>关闭并重新载入</button>}
        <button type="submit" className="button primary" disabled={saveDisabled}>保存下载方式</button>
      </footer>
    </form>
  </Modal>
}
