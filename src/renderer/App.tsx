import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Check, CircleAlert, FlaskConical, Layers3, Loader2, Monitor, Moon, Network, Rss, Settings2, ShieldCheck, Sun } from 'lucide-react'
import { BindingGroupSchema, type ApiResult, type BindingDto, type BindingApplyDto, type BindingMutationDto, type ManagerStateDto, type SaveSubscriptionRequest, type SourceDto } from '../shared/contracts'
import type { RendererAdapter, RendererStandaloneCommand, RunAction } from './adapter'
import type { DemoScenario } from './demo'
import aliasmodeIcon from './assets/aliasmode.svg'
import { assignmentBlocker, directSubscriptionRoute, errorLabel, sameSubscriptionRoute, subscriptionRouteTarget, type Theme } from './model'
import { NodePicker } from './NodePicker'
import { pingAction, useNodePing } from './node-ping'
import { Nodes } from './Nodes'
import { Modal, ModalBody } from './Operations'
import { PortHeading, Ports } from './Ports'
import { isStandalonePreference, mayInterrupt, preferenceFeedbackFromError, preferenceFeedbackFromStatus, standaloneConfirmation, standaloneError, standaloneIssues, StandaloneRuntime, StandaloneSettings, useStandaloneStatus, type StandaloneConfirmation, type StandalonePreferenceFeedback } from './Standalone'
import { QuickSubscriptionForm, SubscriptionForm, SubscriptionHeading, Subscriptions, type UpdateOutcome } from './Subscriptions'
import { SubscriptionRouteForm, SubscriptionRouteSummary } from './SubscriptionRoute'
import { useSubscriptionSync } from './subscription-sync'
import { BindingGroupForm } from './BindingGroupForm'
import { PingSettings } from './PingSettings'
import type { PingStorage } from './ping-cache'

const navigation = [
  { id: 'ports', title: '端口分配', icon: Network },
  { id: 'nodes', title: '节点目录', icon: Layers3 },
  { id: 'subscriptions', title: '订阅管理', icon: Rss },
  { id: 'settings', title: '设置', icon: Settings2 },
] as const

type ModalState = { kind: 'binding'; binding?: BindingDto } | { kind: 'delete' | 'picker'; binding: BindingDto }
  | { kind: 'renameBindingGroup'; from: string }
  | { kind: 'subscription'; source?: SourceDto } | { kind: 'deleteSubscription'; source: SourceDto } | { kind: 'subscriptionRoute' }
  | { kind: 'standalone'; action: StandaloneConfirmation; expectedRevision?: number; interrupts: boolean; consumed?: boolean }

interface ManagerViewProps {
  adapter: RendererAdapter
  mode: 'synthetic' | 'desktop'
  pingStorage?: PingStorage
  scenario?: DemoScenario
  onScenarioChange?: (scenario: DemoScenario) => void
  windowControls?: ReactNode
  initialLoading?: ReactNode
}

export function ManagerView(props: ManagerViewProps) {
  const [owner, setOwner] = useState({ adapter: props.adapter, epoch: 0 })
  if (owner.adapter !== props.adapter) setOwner({ adapter: props.adapter, epoch: owner.epoch + 1 })
  return <Workspace key={owner.epoch} {...props} />
}

const pendingBindingRevisionKey = 'aliasmode:binding-apply:v1'

function restorePendingBinding(storage: PingStorage | undefined, revision: number) {
  try {
    const saved = storage?.getItem(pendingBindingRevisionKey)
    if (saved === String(revision)) return true
    if (saved != null) storage?.removeItem(pendingBindingRevisionKey)
  } catch { /* Storage may be unavailable. */ }
  return false
}

function trackPendingBinding(storage: PingStorage | undefined, revision: number, pending: boolean) {
  try {
    if (pending) storage?.setItem(pendingBindingRevisionKey, String(revision))
    else if (storage?.getItem(pendingBindingRevisionKey) === String(revision)) storage.removeItem(pendingBindingRevisionKey)
  } catch { /* The window can still track the apply operation in memory. */ }
}

function bindingApplyMessage(saved: string, receipt: BindingApplyDto) {
  switch (receipt.outcome) {
    case 'pending': return `${saved}；正在应用独立端口配置…`
    case 'applied': return `${saved}；独立端口配置已应用。`
    case 'unconfigured': return `${saved}；尚未配置可信内核，未应用到独立端口。`
    case 'stopped': return `${saved}；独立端口本次已停止，未自动启动。`
    case 'failed': return `${saved}；未能应用独立端口配置。${receipt.issue ? standaloneIssues[receipt.issue] : '请在设置中查看独立端口状态。'}`
  }
}

function Workspace({ adapter, mode, pingStorage, scenario = 'normal', onScenarioChange, windowControls, initialLoading }: ManagerViewProps) {
  const synthetic = mode === 'synthetic'
  const bindingStorage = synthetic ? undefined : pingStorage
  const [state, setState] = useState<ManagerStateDto | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [portExport, setPortExport] = useState<
    { kind: 'pending' } | { kind: 'error'; snapshot: string } | { kind: 'success'; snapshot: string; count: number } | null
  >(null)
  const exportingPorts = useRef(false)
  const [operation, setOperation] = useState<string | null>(null)
  const [stale, setStale] = useState(false)
  const [theme, setTheme] = useState<Theme>('system')
  const [page, setPage] = useState<(typeof navigation)[number]['id']>('ports')
  const [groupFilter, setGroupFilter] = useState<string | null>(null)
  const selectedGroupButton = useRef<HTMLButtonElement>(null)
  const focusRenamedGroup = useRef(false)
  const [modal, setModal] = useState<ModalState | null>(null)
  const [updates, setUpdates] = useState<ReadonlyMap<string, UpdateOutcome>>(new Map())
  const [retry, setRetry] = useState(0)
  const main = useRef<HTMLElement>(null)
  const opener = useRef<HTMLElement | null>(null)
  const running = useRef(false)
  const live = useRef(false)
  const initial = useRef<{ retry: number; request: Promise<ApiResult<ManagerStateDto>> } | null>(null)
  const [commandPending, setCommandPending] = useState<RendererStandaloneCommand['action'] | null>(null)
  const [preferenceFeedback, setPreferenceFeedback] = useState<StandalonePreferenceFeedback>({})
  useLayoutEffect(() => { live.current = true; return () => { live.current = false } }, [])

  useEffect(() => {
    let current = true
    if (initial.current?.retry !== retry) initial.current = { retry, request: Promise.resolve().then(() => adapter.getState()) }
    void initial.current.request.then(result => {
      if (!current) return
      if (result.ok) {
        const { revision } = result.value
        if (restorePendingBinding(bindingStorage, revision)) {
          setBindingFeedback({ revision, saved: '端口配置已保存', receipt: { outcome: 'pending', issue: null } })
        }
        setState({ ...result.value }); setLoadError(null); setStale(false); setUpdates(new Map())
      } else { setLoadError(errorLabel(result.error)); setStale(true) }
    }).catch(() => { if (current) { setLoadError('无法载入工作空间，请重试。'); setStale(true) } })
      .finally(() => { if (current && retry) { running.current = false; setOperation(null) } })
    return () => { current = false }
  }, [adapter, bindingStorage, retry])

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const update = () => { document.documentElement.dataset.theme = theme === 'system' ? (media.matches ? 'dark' : 'light') : theme }
    update(); media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [theme])

  const busy = !!operation || stale || !state
  const subscriptionRoute = state?.subscriptionRoute ?? directSubscriptionRoute
  const routeTarget = state && page === 'subscriptions' && subscriptionRoute.mode === 'node' ? subscriptionRouteTarget(state, subscriptionRoute.nodeId) : null
  const downloadBlocked = routeTarget?.eligible === false
  const [bindingFeedback, setBindingFeedback] = useState<{ revision: number; saved: string; receipt: BindingApplyDto } | null>(null)
  const currentBindingFeedback = !stale && bindingFeedback?.revision === state?.revision ? bindingFeedback : null
  const applyPending = currentBindingFeedback?.receipt.outcome === 'pending'
  const applyReason = applyPending ? '正在应用上一次保存的端口配置，完成后可提交。' : null
  const writesBlocked = busy || applyPending
  const subscriptionsBusy = busy || !!modal
  const publish = useCallback((value: ManagerStateDto) => {
    setState(current => current && current.revision >= value.revision ? current : { ...value })
  }, [])
  const manualOnlyRoute = subscriptionRoute.mode === 'node'
  const syncEnabled = !applyPending && !subscriptionsBusy && !manualOnlyRoute && (state?.sources.some(source => !!source.autoUpdateMinutes) ?? false)
  const invalidateSubscriptionSync = useSubscriptionSync(adapter, syncEnabled, running, publish)
  const directoryNodes = page === 'subscriptions' ? state?.nodes : undefined
  const unavailableBySource = useMemo(() => {
    const counts = new Map<string, number>()
    for (const node of directoryNodes ?? []) {
      if (node.sourceStatus !== 'missing' && assignmentBlocker(node)) counts.set(node.sourceId, (counts.get(node.sourceId) ?? 0) + 1)
    }
    return counts
  }, [directoryNodes])
  const busyReason = operation ? `正在${operation}，请稍候。` : stale ? '工作空间版本待更新，请重新载入。' : '工作空间尚未载入。'
  const currentPage = navigation.find(item => item.id === page)!
  const standalone = useStandaloneStatus(adapter, page !== 'subscriptions' && !applyPending, state, commandPending)
  const standaloneDisplay = applyPending ? { kind: 'pending' as const, status: undefined } : standalone.display
  const refreshAfterBinding = standalone.afterBindingMutation
  useLayoutEffect(() => {
    if (!bindingFeedback || bindingFeedback.receipt.outcome !== 'pending') return
    if (bindingFeedback !== currentBindingFeedback) {
      if (!stale) trackPendingBinding(bindingStorage, bindingFeedback.revision, false)
      setBindingFeedback(null)
      refreshAfterBinding()
      return
    }
    let active = true
    void Promise.resolve().then(async () => {
      if (!active) return
      let receipt: BindingApplyDto | null = null
      try {
        const result = await adapter.waitBindingApply({ expectedRevision: bindingFeedback.revision })
        if (!active) return
        if (result.ok && result.value.outcome !== 'pending') receipt = result.value
        else if (result.ok || (result.error.code !== 'REVISION_CONFLICT' && result.error.code !== 'NOT_FOUND')) {
          throw new Error('Unavailable binding apply result')
        }
        trackPendingBinding(bindingStorage, bindingFeedback.revision, false)
      } catch {
        if (active) setActionError(`${bindingFeedback.saved}；未能确认独立端口配置是否已应用。请在设置中查看状态。`)
      } finally {
        if (active) {
          setBindingFeedback(receipt ? { ...bindingFeedback, receipt } : null)
          refreshAfterBinding()
        }
      }
    })
    return () => { active = false }
  }, [adapter, bindingFeedback, bindingStorage, currentBindingFeedback, refreshAfterBinding, stale])
  const unversionedBlock = operation ? busyReason : standaloneDisplay.kind === 'pending' && !commandPending ? '正在确认独立端口状态。' : null
  const standaloneBlock = busy ? busyReason : unversionedBlock
  const standaloneBlockFor = (action: RendererStandaloneCommand['action']) => action === 'chooseCore' || action === 'restart' ? standaloneBlock : unversionedBlock
  const pingBlock = busy ? busyReason : applyReason ?? (synthetic ? null : !standalone.display.status ? '独立内核状态尚不可用。' : !standalone.display.status.configured ? '请先在设置中确认可信 Mihomo 内核。' : null)

  const run: RunAction = async (label, request, options = {}) => {
    if (running.current || applyPending) return null
    running.current = true
    invalidateSubscriptionSync()
    setOperation(label); setActionError(null); setNotice(''); setBindingFeedback(null)
    const current = () => live.current && options.isCurrent?.() !== false
    let value = null
    try {
      const result = await request()
      if (!current()) return null
      if (!result.ok) {
        if (result.error.code === 'REVISION_CONFLICT') setStale(true)
        if (options.onError) options.onError(result.error)
        else setActionError(errorLabel(result.error))
        return null
      }
      value = result.value
      options.after?.(value)
      return value
    } catch {
      if (current()) {
        if (options.onError) options.onError(null)
        else {
          setStale(true)
          setActionError(`${label}的返回结果不可用。请重新载入工作空间确认，不要重复提交。`)
        }
      }
      return null
    } finally {
      try { if (current()) options.settled?.(value) }
      finally { running.current = false; if (live.current) setOperation(null) }
    }
  }

  const ping = useNodePing(adapter, state, run, pingBlock, stale, synthetic, pingStorage)
  const globalPingSummary = page === 'nodes' && ping.catalogBatch ? '' : ping.summary
  function open(next: ModalState, button: HTMLElement) {
    if (running.current) return
    invalidateSubscriptionSync()
    opener.current = button
    setActionError(null); setModal(next)
  }
  function close() { setModal(null); setActionError(null) }
  function restoreFocus() {
    if (focusRenamedGroup.current) {
      focusRenamedGroup.current = false
      if (selectedGroupButton.current) { selectedGroupButton.current.focus(); return }
    }
    if (opener.current?.isConnected && !opener.current.matches(':disabled')) opener.current.focus()
    else main.current?.focus()
  }
  function reload() {
    if (running.current) return
    running.current = true
    setStale(true); setLoadError(null); setActionError(null); setNotice(''); setOperation('重新载入'); setRetry(value => value + 1)
  }
  function navigate(next: typeof page) {
    if (modal) return
    if (next !== page) setGroupFilter(null)
    setPage(next); setActionError(null); setNotice('')
    main.current?.focus({ preventScroll: true }); document.scrollingElement?.scrollTo({ top: 0 })
  }
  function openStandalone(action: StandaloneConfirmation, button: HTMLButtonElement) {
    if (standaloneBlockFor(action) || !standalone.status?.configured) return
    open({ kind: 'standalone', action, expectedRevision: state?.revision, interrupts: mayInterrupt(standalone.status) }, button)
  }
  function manageStandalone(action: RendererStandaloneCommand['action'], enabled?: boolean) {
    if (standaloneBlockFor(action) || running.current || !standalone.status) return
    const confirmation = modal?.kind === 'standalone' && modal.action === action ? modal : null
    let request: RendererStandaloneCommand
    if (action === 'chooseCore' || action === 'restart') {
      if (!state) return
      request = { action, expectedRevision: state.revision }
    } else if (isStandalonePreference(action)) {
      if (enabled === undefined) return
      request = { action, enabled }
    } else request = { action }
    if (action === 'setStartHidden' && typeof standalone.status.startHidden !== 'boolean') return
    const submit = request.action === 'setStartHidden'
      ? adapter.setStartHidden?.bind(adapter, request.enabled)
      : () => adapter.manageStandalone(request)
    if (!submit) return
    if (action === 'restart' || action === 'stop' || action === 'forgetCore') {
      if (!standalone.status.configured || !confirmation || confirmation.consumed) return
      if (action === 'restart' && (confirmation.expectedRevision !== state?.revision || confirmation.interrupts !== mayInterrupt(standalone.status))) {
        setActionError('独立状态或草稿已变化，请关闭对话框并重新确认。'); return
      }
      setModal({ ...confirmation, consumed: true })
    }
    const label = action === 'chooseCore' ? '等待内核选择及信任确认' : action === 'restart' ? (confirmation?.interrupts ? '重启独立内核' : '启动独立内核') : action === 'stop' ? '停止独立内核' : action === 'forgetCore' ? '撤销内核信任' : action === 'setStartHidden' ? '保存启动隐藏设置' : '保存托盘设置'
    standalone.beforeCommand()
    setCommandPending(action)
    if (isStandalonePreference(action)) setPreferenceFeedback(previous => ({ ...previous, [action]: null }))
    void run(label, submit, {
      onError: error => {
        if (isStandalonePreference(action)) setPreferenceFeedback(previous => ({ ...previous, [action]: preferenceFeedbackFromError(action, error) }))
        else setActionError(error ? standaloneError(error) : '独立操作的返回结果不可用。请刷新状态后再操作。')
      },
      settled: value => {
        standalone.afterCommand(value, action); setCommandPending(null)
        if (!value) return
        if ('enabled' in request) setPreferenceFeedback(previous => ({ ...previous, [request.action]: preferenceFeedbackFromStatus(request, value) }))
        if (confirmation) close()
        if (!value.issue && action === 'forgetCore' && !value.configured) setNotice('已撤销内核信任。已保存的端口绑定仍保留。')
      },
    })
  }
  function runBindingMutation(label: string, saved: string, request: () => Promise<ApiResult<BindingMutationDto>>) {
    if (writesBlocked || running.current || !state) return
    standalone.beforeBindingMutation()
    void run(label, request, {
      after: ({ bindingApply, ...nextState }) => {
        publish(nextState)
        close()
        if (bindingApply?.outcome === 'pending') {
          trackPendingBinding(bindingStorage, nextState.revision, true)
          setBindingFeedback({ revision: nextState.revision, saved, receipt: bindingApply })
        } else if (bindingApply?.outcome === 'failed') {
          setActionError(bindingApplyMessage(saved, bindingApply))
        } else {
          setNotice(bindingApply ? bindingApplyMessage(saved, bindingApply) : nextState.revision === state.revision ? '端口没有更改。' : `${saved}。`)
        }
      },
      settled: value => {
        if (value?.bindingApply?.outcome !== 'pending' && currentBindingFeedback?.receipt.outcome !== 'pending') refreshAfterBinding()
      },
    })
  }
  function moveBinding(request: Omit<Parameters<RendererAdapter['moveBinding']>[0], 'expectedRevision'>) {
    if (busy || running.current || !state) return
    void run('调整端口顺序', () => adapter.moveBinding({ expectedRevision: state.revision, ...request }), {
      after: value => { publish(value); if (value.revision !== state.revision) setNotice('端口顺序已保存。') },
    })
  }
  function clearOutcome(id: string) { setUpdates(previous => { const next = new Map(previous); next.delete(id); return next }) }
  function saveSubscription(request: Omit<SaveSubscriptionRequest, 'expectedRevision'>, fromDialog = false) {
    if (busy || !state || (request.url && downloadBlocked)) return
    const previous = state.sources.find(source => source.id === request.id)
    void run(request.id ? '保存订阅' : '添加订阅', () => adapter.saveSubscription({ ...request, expectedRevision: state.revision }), { after: value => {
      const saved = request.id ? value.sources.find(source => source.id === request.id)
        : value.sources.find(source => !state.sources.some(existing => existing.id === source.id))
      if (!saved || value.revision < state.revision || (!request.id && value.revision === state.revision)) throw new Error('Unexpected subscription save result')
      publish(value)
      if (fromDialog) close()
      if (request.url && (!previous || previous.lastReadAt !== saved.lastReadAt)) {
        clearOutcome(saved.id)
        const skipped = saved.skippedCount ?? 0
        setNotice(`订阅已保存，节点目录已更新；${skipped ? `已跳过 ${skipped} 项；` : ''}运行配置未变。`)
      } else if (value.revision === state.revision) setNotice('订阅未更改。')
      else if (request.subscriptionName !== undefined && request.autoUpdateMinutes === undefined) setNotice('已保存订阅名称。')
      else setNotice('已保存订阅设置。')
    } })
  }
  function updateSubscriptions(source?: SourceDto) {
    if (subscriptionsBusy || downloadBlocked || !state) return
    const ids = source ? [source.id] : state.sources.map(item => item.id)
    if (!ids.length) return
    void run(source ? '更新订阅' : '更新全部订阅', () => adapter.updateSubscriptions({ expectedRevision: state.revision, ...(source ? { id: source.id } : {}) }), {
      after: ({ state: nextState, results }) => {
        publish(nextState)
        const sourcesById = new Map(nextState.sources.map(item => [item.id, item]))
        setUpdates(previous => {
          const next = new Map(previous)
          for (const result of results) {
            const updated = sourcesById.get(result.id)
            if (updated) next.set(result.id, { ...result, lastReadAt: updated.lastReadAt })
          }
          return next
        })
        const successes = results.filter(result => result.ok)
        const partial = successes.filter(result => (sourcesById.get(result.id)?.skippedCount ?? 0) > 0).length
        const failed = results.length - successes.length
        setNotice(`订阅更新完成：成功 ${successes.length} 项，失败 ${failed} 项。${partial ? `其中 ${partial} 项跳过了部分条目。` : ''}${failed ? '失败项已保留上次成功的数据。' : ''}${successes.length ? '运行配置不变。' : ''}`)
      },
    })
  }

  const exportUnavailableReason = !state || stale ? busyReason
    : state.portBindings.length === 0 ? '没有可导出的已添加端口。' : undefined
  // Reloading can return the same revision after the previous snapshot became stale.
  const exportSnapshot = state && !stale ? `${state.revision}:${retry}` : null
  async function exportPorts() {
    const bindings = state?.portBindings
    if (!bindings?.length || exportSnapshot === null || exportingPorts.current) return

    exportingPorts.current = true
    setPortExport({ kind: 'pending' })
    try {
      const clipboard = navigator.clipboard
      if (typeof clipboard?.writeText !== 'function') {
        setPortExport({ kind: 'error', snapshot: exportSnapshot })
        return
      }
      const text = bindings.map(({ port }) => `http://127.0.0.1:${port}`).join('\n')
      await clipboard.writeText(text)
      if (live.current) setPortExport({ kind: 'success', snapshot: exportSnapshot, count: bindings.length })
    } catch {
      if (live.current) setPortExport({ kind: 'error', snapshot: exportSnapshot })
    } finally {
      exportingPorts.current = false
    }
  }

  const currentPortExport = portExport?.kind === 'pending' || portExport?.snapshot === exportSnapshot ? portExport : null
  const exportStatus = currentPortExport?.kind === 'pending' ? '正在复制端口地址…'
    : currentPortExport?.kind === 'success' ? `已复制全部 ${currentPortExport.count} 个已添加端口的 HTTP 地址。` : ''
  const startup = retry === 0 && !state && !loadError ? initialLoading : null
  return <div className={startup ? 'app-shell app-shell--starting' : 'app-shell'}>
    {!startup && <a className="skip-link" href="#main-content" onClick={event => {
      // The trusted renderer IPC document URL must remain unchanged.
      event.preventDefault(); main.current?.focus({ preventScroll: true }); main.current?.scrollIntoView({ block: 'start', inline: 'nearest' })
    }}>跳到主要内容</a>}
    {!startup && <aside className="app-sidebar">
      <div className="brand"><img className="brand-mark" src={aliasmodeIcon} alt="" /><div>AliasMode<span>PORT MANAGER</span></div></div>
      <div className="workspace-label"><span className="workspace-dot" />本地工作空间<span className="demo-mini">{synthetic ? 'DEMO' : 'DESKTOP'}</span></div>
      <nav aria-label="主导航"><p className="section-label">工作空间</p>
        {navigation.map(({ id, title, icon: Icon }) => <button key={id} className={`nav-button ${page === id ? 'active' : ''}`} aria-label={title} title={title} aria-current={page === id ? 'page' : undefined}
          onClick={() => navigate(id)}><Icon size={18} aria-hidden="true" />{title}{id === 'ports' && <span className="nav-count">{state?.portBindings.length ?? '—'}</span>}</button>)}
      </nav>
      <div className="sidebar-foot">
        <div className="isolation-note"><ShieldCheck size={17} aria-hidden="true" /><div><strong>{synthetic ? '安全的合成预览' : '本地草稿 · 固定绑定'}</strong><p>{synthetic ? '仅内存 · 不发送请求' : '保存后按独立状态应用'}<br />{synthetic ? '不会启动内核或创建托盘' : '已信任的内核随 Manager 启停'}</p></div></div>
        {synthetic && onScenarioChange && <label className="scenario-control">演示场景<select value={scenario} onChange={event => onScenarioChange(event.target.value as DemoScenario)}><option value="normal">端口与异常示例</option><option value="empty">空数据</option><option value="loading">持续加载</option><option value="error">可重试错误</option><option value="large">10,000 节点</option></select></label>}
        <div className="theme-switch" role="group" aria-label="外观主题">{([{ value: 'light', title: '浅色', icon: Sun }, { value: 'dark', title: '深色', icon: Moon }, { value: 'system', title: '跟随系统', icon: Monitor }] as const).map(({ value, title, icon: Icon }) => <button key={value} aria-label={title} aria-pressed={theme === value} onClick={() => setTheme(value)}><Icon size={15} aria-hidden="true" /></button>)}<span>AliasMode · {synthetic ? '预览' : '本地'}</span></div>
      </div>
    </aside>}
    <div className="main-shell">
      <header className={windowControls ? 'topbar topbar--window' : 'topbar'}>
        <div className="topbar-content" data-tauri-drag-region={windowControls ? '' : undefined}>
          <div className="topbar-breadcrumb">工作空间 <span>/</span> <strong>{currentPage.title}</strong></div>
          <span className="demo-badge">{synthetic ? <FlaskConical size={13} aria-hidden="true" /> : <ShieldCheck size={13} aria-hidden="true" />}{synthetic ? '合成数据 · 交互预览' : '桌面 · 独立运行'}</span>
        </div>
        {windowControls}
      </header>
      {startup || <main id="main-content" ref={main} tabIndex={-1}>
        {page === 'ports' && <>
          <PortHeading disabled={busy} reason={busy ? busyReason : undefined} onAdd={button => open({ kind: 'binding' }, button)}
            onExport={() => void exportPorts()} exportUnavailableReason={exportUnavailableReason} exportPending={portExport?.kind === 'pending'} />
          <div role="status" aria-atomic="true" className={exportStatus ? 'context-note notice' : 'sr-only'}>{exportStatus}</div>
          {currentPortExport?.kind === 'error' && <div className="inline-error" role="alert">无法复制端口地址。请确认当前窗口支持并允许写入剪贴板，然后重试。</div>}
        </>}
        {page === 'subscriptions' && <SubscriptionHeading busy={subscriptionsBusy || applyPending || downloadBlocked} hasSources={!!state?.sources.length} onAdd={button => open({ kind: 'subscription' }, button)} onUpdate={() => updateSubscriptions()} />}
        {page === 'settings' && <section className="page-heading"><div><div className="eyebrow">PREFERENCES</div><h1>设置<span className="title-dot">.</span></h1><p>管理独立端口、可信内核、测速站点与本机窗口行为。</p></div></section>}
        {operation && operation !== pingAction && (commandPending !== 'setTray' || page !== 'settings') && !modal && <div className="operation-progress context-note" role="status"><Loader2 aria-hidden="true" size={15} className="spin" />正在{operation}…</div>}
        {modal?.kind !== 'picker' && <div role="status" aria-atomic="true" className={globalPingSummary ? 'context-note ping-summary' : 'sr-only'}>{globalPingSummary}</div>}
        {currentBindingFeedback && (currentBindingFeedback.receipt.outcome === 'failed'
          ? <div className="inline-error" role="alert">{bindingApplyMessage(currentBindingFeedback.saved, currentBindingFeedback.receipt)}</div>
          : <div className="context-note notice" role="status" aria-atomic="true">
            {currentBindingFeedback.receipt.outcome === 'pending' ? <Loader2 size={15} className="spin" aria-hidden="true" /> : <Check size={15} aria-hidden="true" />}
            {bindingApplyMessage(currentBindingFeedback.saved, currentBindingFeedback.receipt)}
          </div>)}
        {notice && <div className="context-note notice" role="status"><Check size={15} aria-hidden="true" />{notice}</div>}
        {actionError && !modal && <div className="inline-error" role="alert">{actionError}</div>}
        {loadError ? <div className={state ? 'inline-error' : 'state-card'} role="alert"><CircleAlert aria-hidden="true" size={state ? 16 : 30} /><h2>{state ? '正在显示旧记录' : '暂时无法载入'}</h2><p>{loadError}</p><button className="button subtle" disabled={!!operation} onClick={reload}>重新载入工作空间</button></div> : !state ? <section className="loading-state" aria-label="正在载入工作空间" aria-busy="true"><div role="status"><Loader2 className="spin" size={17} aria-hidden="true" />正在载入工作空间…</div>{[0, 1, 2, 3].map(index => <div className="skeleton" key={index} />)}</section> : null}
        {state && stale && !loadError && <div className="context-note">工作空间可能已变化。 <button className="button subtle" disabled={!!operation} onClick={reload}>重新载入工作空间</button></div>}
        {state && page === 'ports' && <Ports state={state} runtime={standaloneDisplay.status} synthetic={synthetic} busy={busy} busyReason={busyReason} applyPending={applyPending} ping={ping}
          onAdd={button => open({ kind: 'binding' }, button)} onEdit={(binding, button) => open({ kind: 'binding', binding }, button)} onDelete={(binding, button) => open({ kind: 'delete', binding }, button)} onPicker={(binding, button) => open({ kind: 'picker', binding }, button)} onMove={moveBinding}
          groupFilter={groupFilter} onGroupFilter={setGroupFilter} selectedGroupButton={selectedGroupButton}
          onRename={(from, button) => open({ kind: 'renameBindingGroup', from }, button)} />}
        {state && page === 'nodes' && <Nodes state={state} ping={ping} onSubscriptions={() => navigate('subscriptions')} />}
        {state && page === 'subscriptions' && <>
          <QuickSubscriptionForm disabled={subscriptionsBusy || applyPending || downloadBlocked} downloadBlocked={downloadBlocked} onSave={saveSubscription} />
          <SubscriptionRouteSummary route={subscriptionRoute} target={routeTarget} busy={subscriptionsBusy} onEdit={button => open({ kind: 'subscriptionRoute' }, button)} />
          <Subscriptions sources={state.sources} unavailable={unavailableBySource} busy={subscriptionsBusy || applyPending} downloadBlocked={downloadBlocked} manualOnlyRoute={manualOnlyRoute} outcomes={updates} onAdd={button => open({ kind: 'subscription' }, button)}
            onEdit={(source, button) => open({ kind: 'subscription', source }, button)} onDelete={(source, button) => open({ kind: 'deleteSubscription', source }, button)} onUpdate={updateSubscriptions} />
        </>}
        {page === 'settings' && <>
          <StandaloneRuntime {...standalone} display={standaloneDisplay} synthetic={synthetic} disabledReason={standaloneBlock} unversionedBlock={unversionedBlock} hasBindings={!!state?.portBindings.some(binding => binding.nodeId !== null)} preferenceFeedback={preferenceFeedback} onConfirm={openStandalone} />
          {state && <PingSettings url={state.pingUrl} disabled={writesBlocked} pending={operation === '保存测速站点'} onSave={url => {
            void run('保存测速站点', () => adapter.setPingUrl({ expectedRevision: state.revision, url }), {
              after: value => { publish(value); setNotice('已保存测速站点。') },
            })
          }} />}
          <StandaloneSettings status={standalone.status} synthetic={synthetic} disabledReason={standaloneBlock} unversionedBlock={unversionedBlock} startHiddenAvailable={!!adapter.setStartHidden} commandPending={commandPending} preferenceFeedback={preferenceFeedback}
            onForget={button => openStandalone('forgetCore', button)} onCommand={command => manageStandalone(command.action, 'enabled' in command ? command.enabled : undefined)} />
        </>}
      </main>}
    </div>
    {state && <NodePicker binding={modal?.kind === 'picker' ? modal.binding : null} nodes={state.nodes} sources={state.sources} synthetic={synthetic} busy={!!operation} blocked={writesBlocked} applyReason={applyReason} ping={ping} error={actionError}
      onClose={close} onRestoreFocus={restoreFocus} onSelect={nodeId => {
        if (modal?.kind !== 'picker' || busy) return
        const binding = modal.binding
        if (!state.nodes.some(node => node.id === nodeId && !assignmentBlocker(node))) return
        runBindingMutation('保存节点绑定', `端口 ${binding.port} 的节点绑定已保存`, () => adapter.selectNode({ expectedRevision: state.revision, bindingId: binding.id, nodeId }))
      }} />}
    {state && modal?.kind === 'binding' && <BindingForm binding={modal.binding} state={state} error={actionError} busy={!!operation} disabled={busy} applyReason={applyReason} onClose={close} onRestoreFocus={restoreFocus}
      onSave={binding => runBindingMutation('保存端口', `端口 ${binding.port} 已保存`, () => adapter.saveBinding({ expectedRevision: state.revision, binding }))} />}
    {state && modal?.kind === 'renameBindingGroup' && <BindingGroupForm from={modal.from}
      groups={state.portBindings.flatMap(binding => binding.group ? [binding.group] : [])}
      busy={!!operation} disabled={busy} applyReason={applyReason} error={actionError}
      onClose={close} onRestoreFocus={restoreFocus} onSave={to => {
        const from = modal.from
        void run('重命名端口分组', () => adapter.renameBindingGroup({ expectedRevision: state.revision, from, to }), {
          after: value => {
            publish(value)
            setGroupFilter(to)
            focusRenamedGroup.current = true
            close()
            setNotice(from === to ? '分组名称没有更改。' : '端口分组已重命名。')
          },
        })
      }} />}
    {state && modal?.kind === 'subscriptionRoute' && <SubscriptionRouteForm route={subscriptionRoute} directory={state} busy={!!operation} disabled={writesBlocked} error={actionError} onClose={close} onRestoreFocus={restoreFocus}
      onReload={stale ? () => { close(); reload() } : undefined} onSave={route => {
        void run('保存下载方式', () => adapter.setSubscriptionRoute({ expectedRevision: state.revision, route }), { after: value => {
          if (value.revision <= state.revision || !sameSubscriptionRoute(value.subscriptionRoute ?? directSubscriptionRoute, route)) throw new Error('Unexpected subscription route result')
          publish(value); close(); setNotice('已保存订阅下载方式。')
        } })
      }} />}
    {state && modal?.kind === 'subscription' && <SubscriptionForm source={modal.source} busy={!!operation} disabled={writesBlocked} downloadBlocked={downloadBlocked} manualOnlyRoute={manualOnlyRoute} error={actionError} onClose={close} onRestoreFocus={restoreFocus}
      onReload={stale ? () => { close(); reload() } : undefined} onSave={request => saveSubscription(request, true)} />}
    {state && modal?.kind === 'deleteSubscription' && <Modal title={`删除订阅「${modal.source.subscriptionName}」？`} description="此操作删除订阅及其草稿节点；仍有端口绑定时不会删除。" onClose={close} onRestoreFocus={restoreFocus} locked={!!operation}>
      <ModalBody pending={!!operation} error={actionError}>{routeTarget?.source?.id === modal.source.id && <p className="warning-text">删除后，已选的订阅下载节点将不可用。你需要重新选择下载方式。</p>}</ModalBody><footer className="dialog-footer"><button className="button subtle" disabled={!!operation} onClick={close}>取消</button><button className="button primary" disabled={writesBlocked} onClick={() => {
        const id = modal.source.id
        void run('删除订阅', () => adapter.deleteSubscription({ expectedRevision: state.revision, id }), { after: value => { publish(value); clearOutcome(id); close(); setNotice('已删除订阅；运行配置未变。') } })
      }}>确认删除订阅</button></footer></Modal>}
    {state && modal?.kind === 'delete' && <Modal title={`删除端口 ${modal.binding.port}？`} description="删除已保存的端口。若独立内核正在使用此配置，自动应用时可能中断现有连接。" onClose={close} onRestoreFocus={restoreFocus} locked={!!operation}>
      <ModalBody pending={!!operation} error={actionError}>{modal.binding.draftTarget && <p>草稿目标：{modal.binding.draftTarget.nodeName}</p>}{applyReason && <p role="status">{applyReason}</p>}</ModalBody><footer className="dialog-footer"><button className="button subtle" disabled={!!operation} onClick={close}>取消</button><button className="button primary" disabled={writesBlocked} onClick={() => {
        const { id, port } = modal.binding
        runBindingMutation('删除端口', `端口 ${port} 已删除`, () => adapter.deleteBinding({ expectedRevision: state.revision, bindingId: id }))
      }}>确认删除草稿</button></footer></Modal>}
    {modal?.kind === 'standalone' && (() => {
      const details = standaloneConfirmation(modal.action, modal.interrupts)
      return <Modal title={details.title} description={details.description} onClose={close} onRestoreFocus={restoreFocus} locked={!!operation}>
        <ModalBody pending={!!operation} error={actionError}>{synthetic && <p>仅模拟操作，不会启动内核或改变真实监听。</p>}</ModalBody>
        <footer className="dialog-footer"><button className="button subtle" disabled={!!operation} onClick={close}>{modal.consumed ? '关闭' : '取消'}</button><button className="button primary" disabled={!!standaloneBlockFor(modal.action) || !standalone.status?.configured || modal.consumed} onClick={() => manageStandalone(modal.action)}>{details.confirm}</button></footer>
      </Modal>
    })()}
  </div>
}

function BindingForm({ binding, state, error, busy, disabled, applyReason, onClose, onRestoreFocus, onSave }: {
  binding?: BindingDto; state: ManagerStateDto; error: string | null; busy: boolean; disabled: boolean; applyReason: string | null
  onClose: () => void; onRestoreFocus: () => void; onSave: (draft: Parameters<RendererAdapter['saveBinding']>[0]['binding']) => void
}) {
  const [port, setPort] = useState(binding ? String(binding.port) : '')
  const [label, setLabel] = useState(binding?.label ?? '')
  const [description, setDescription] = useState(binding?.description ?? '')
  const [group, setGroup] = useState(binding?.group ?? '')
  const [validation, setValidation] = useState('')
  const [invalidField, setInvalidField] = useState<'port' | 'group' | 'description' | null>(null)
  const helpId = useId()
  const groupHelpId = useId()
  const descriptionHelpId = useId()
  const groups = [...new Set(state.portBindings.map(item => item.group).filter((value): value is string => !!value))].sort((a, b) => a.localeCompare(b))
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (disabled || applyReason) return
    const number = Number(port)
    if (!/^\d+$/.test(port) || !Number.isInteger(number) || number < 1 || number > 65_535) { setInvalidField('port'); setValidation('请输入 1–65535 之间的唯一整数端口。'); return }
    if (state.portBindings.some(item => item.port === number && item.id !== binding?.id)) { setInvalidField('port'); setValidation('此端口已存在，请使用其他端口。'); return }
    const parsedGroup = BindingGroupSchema.safeParse(group)
    if (!parsedGroup.success) { setInvalidField('group'); setValidation('分组名最多 128 个字符，且不能包含敏感信息或控制字符。'); return }
    const nextDescription = description.trim()
    if (nextDescription.length > 1024) { setInvalidField('description'); setValidation('端口描述最多 1024 个字符。'); return }
    setInvalidField(null)
    setValidation('')
    const nextLabel = label.trim()
    const unchanged = binding && (label === binding.label || (nextLabel !== '' && nextLabel === binding.label.trim()))
    const originalDescription = binding?.description ?? ''
    const nextGroup = parsedGroup.data
    onSave({ ...(binding ? { id: binding.id } : {}), port: number, ...(!unchanged ? { label: nextLabel } : {}),
      ...(nextDescription !== originalDescription.trim() ? { description: nextDescription } : {}),
      ...(nextGroup !== (binding?.group ?? '') ? { group: nextGroup } : {}), nodeId: binding?.nodeId ?? null })
  }
  return <Modal title={binding ? `编辑端口 ${binding.port}` : '添加一个端口'} description="名称、描述和分组仅用于整理。影响监听的改动会在可信内核可用时自动应用，可能中断现有连接。" onClose={onClose} onRestoreFocus={onRestoreFocus} locked={busy}>
    <form noValidate onSubmit={submit}><div className="form-fields">
      <label>端口号<input className="mono" type="number" min="1" max="65535" step="1" required value={port} disabled={disabled} aria-describedby={helpId} aria-invalid={invalidField === 'port' || undefined} onChange={event => { setPort(event.target.value); setValidation(''); setInvalidField(null) }} placeholder="例如 10814" /><small id={helpId}>1–65535 的唯一整数；不会检测真实端口占用。</small></label>
      <label>端口名称<input maxLength={256} value={label} disabled={disabled} onChange={event => setLabel(event.target.value)} placeholder="例如 日常工作" /></label>
      <label><span id={`${descriptionHelpId}-label`}>端口描述</span><input aria-labelledby={`${descriptionHelpId}-label`} maxLength={1024} value={description} disabled={disabled} aria-describedby={descriptionHelpId} aria-invalid={invalidField === 'description' || undefined} onChange={event => { setDescription(event.target.value); setValidation(''); setInvalidField(null) }} placeholder="例如 供工作环境使用" /><small id={descriptionHelpId}>可选，最多 1024 个字符。</small></label>
      <label>端口分组<input maxLength={128} list={`${groupHelpId}-options`} value={group} disabled={disabled} aria-describedby={groupHelpId} aria-invalid={invalidField === 'group' || undefined} onChange={event => { setGroup(event.target.value); setValidation(''); setInvalidField(null) }} placeholder="选择已有分组或输入新名称" /><datalist id={`${groupHelpId}-options`}>{groups.map(name => <option key={name} value={name} />)}</datalist><small id={groupHelpId}>选择已有分组或输入新名称；留空则不分组。最多 128 个字符。</small></label>
      <ModalBody pending={busy} error={validation || error}>{applyReason && <p role="status">{applyReason}</p>}</ModalBody>
    </div><footer className="dialog-footer"><button className="button subtle" type="button" disabled={busy} onClick={onClose}>取消</button><button className="button primary" type="submit" disabled={disabled || !!applyReason || !port}>{binding ? '保存草稿端口' : '添加空端口'}</button></footer></form>
  </Modal>
}

export function DesktopUnavailable() {
  return <main className="entry-gate"><img className="brand-mark" src={aliasmodeIcon} alt="" /><span className="eyebrow">ALIASMODE MANAGER</span><h1>桌面接口不可用</h1><p>请通过 AliasMode Manager 桌面应用打开。<br />当前页面没有连接桌面工作空间，也不会自动载入演示数据。</p></main>
}
