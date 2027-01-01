import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Cpu, Loader2, Monitor, RefreshCw, Square } from 'lucide-react'
import type { ApiResult, ManagerStateDto, SafeError, StandaloneStatus } from '../shared/contracts'
import type { RendererAdapter, RendererStandaloneCommand, RendererStandaloneStatus } from './adapter'
import './standalone.css'

const phaseLabels: Record<StandaloneStatus['phase'], string> = {
  unconfigured: '未选择内核', idle: '等待可用绑定', starting: '正在启动并核验',
  running: '正在监听', stopped: '本次已停止', error: '需要处理',
}

export const standaloneIssues: Record<NonNullable<StandaloneStatus['issue']>, string> = {
  empty: '还没有可启动的端口绑定。请先为端口选择节点。',
  invalid: '有无效、重复或超出上限的绑定。请检查已保存的端口和节点。',
  notFixed: '至少一个绑定无法保证固定节点链路。请更换目标；不会回退直连。',
  invalidCore: '内核不可用。请从本机重新选择兼容的 Mihomo EXE。',
  coreChanged: '内核文件已变化。重新选择并确认信任后才能运行。',
  occupied: '至少一个本地端口不可用。请检查端口号；Manager 不会接管现有监听。',
  launchFailed: '无法启动独立内核。请检查内核和绑定，再手动重试。',
  verifyFailed: '未能核验独立监听归属，未将本次启动视为成功。',
  stopFailed: '未能确认独立内核已停止。请重试停止；连接可能仍在运行。',
  exited: '独立内核已退出。Manager 不会自动重试。',
  storage: '无法读取或保存独立运行设置。请刷新状态后再操作。',
  tray: '无法更改托盘设置。请以当前开关状态为准。',
  busy: 'Manager 正在处理其他操作。请稍后手动重试。',
  cancelled: '已取消本次操作，未授权启动所选内核。',
}

export function standaloneError(error: SafeError) {
  if (error.code === 'REVISION_CONFLICT') return '工作空间版本已变化。请重新载入后再操作。'
  if (error.code === 'BUSY') return standaloneIssues.busy
  if (error.code === 'CANCELLED') return standaloneIssues.cancelled
  if (error.code === 'APPROVAL_UNAVAILABLE') return '未能显示本机确认。请从一个打开的 Manager 窗口重试。'
  if (error.code === 'CORE_SEMANTICS_UNVERIFIED') return '当前环境不支持管理独立运行。'
  return '未能确认操作结果。请查看独立端口状态，再决定是否重试。'
}

type PreferenceCommand = Extract<RendererStandaloneCommand, { enabled: boolean }>
type StandalonePreference = PreferenceCommand['action']
type PreferenceFeedback = { kind: 'saved'; enabled: boolean } | { kind: 'error'; message: string; reportedStatus?: RendererStandaloneStatus }
export type StandalonePreferenceFeedback = Partial<Record<StandalonePreference, PreferenceFeedback | null>>

const preferenceNames: Record<StandalonePreference, string> = {
  setTray: '托盘设置',
  setStartHidden: '启动隐藏设置',
}

export function isStandalonePreference(action: RendererStandaloneCommand['action']): action is StandalonePreference {
  return action === 'setTray' || action === 'setStartHidden'
}

function storageMessage(action: StandalonePreference) {
  return `无法保存${preferenceNames[action]}。请刷新状态后重试。`
}

function unconfirmedMessage(action: StandalonePreference) {
  return `未能确认${preferenceNames[action]}。请刷新状态后重试。`
}

export function preferenceFeedbackFromStatus({ action, enabled }: PreferenceCommand, status: RendererStandaloneStatus): PreferenceFeedback {
  // A native tray failure can also mean rollback failed.
  if (action === 'setTray' && status.issue === 'tray') return { kind: 'error', message: standaloneIssues.tray }
  // The saved preference can match even when status carries an earlier storage issue.
  const actual = action === 'setTray' ? status.closeToTray : status.startHidden
  if (actual === enabled) return { kind: 'saved', enabled }
  if (status.issue === 'storage') return { kind: 'error', message: storageMessage(action), reportedStatus: status }
  return { kind: 'error', message: unconfirmedMessage(action) }
}

export function preferenceFeedbackFromError(action: StandalonePreference, error: SafeError | null): PreferenceFeedback {
  const message = error?.stage === 'storage' || error?.code === 'STORAGE_WRITE_FAILED' || error?.code === 'STORAGE_ENCRYPTION_UNAVAILABLE' ? storageMessage(action)
    : error?.code === 'BUSY' ? standaloneIssues.busy : unconfirmedMessage(action)
  return { kind: 'error', message }
}

type RuntimeStatus = RendererStandaloneStatus & { ownershipUnconfirmed?: true }
type StatusDisplay = { kind: 'known'; status: RuntimeStatus; reported: RendererStandaloneStatus } | { kind: 'pending' | 'loading' | 'error'; status?: never }

const refreshDelay = 3000
export function useStandaloneStatus(adapter: RendererAdapter, relevant: boolean, workspace: ManagerStateDto | null, commandPending: RendererStandaloneCommand['action'] | null) {
  type Snapshot = { adapter: RendererAdapter; status: RendererStandaloneStatus | null; error: boolean; ownershipUnconfirmed?: boolean }
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const [bindingPhase, setBindingPhase] = useState<'idle' | 'pending' | 'refreshing'>('idle')
  const bindingPending = bindingPhase === 'pending'
  const generation = useRef(0)
  const flights = useRef(new WeakMap<RendererAdapter, Promise<ApiResult<RendererStandaloneStatus> | null>>())

  useEffect(() => {
    if (!relevant || commandPending || bindingPending) return
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    async function sample() {
      const version = generation.current
      // Invalidation can replace the effect while an IPC read is still in flight.
      // Drain that read without adopting it, then sample the new revision.
      const previous = flights.current.get(adapter)
      if (previous) await previous
      if (!active || version !== generation.current) return
      const request = Promise.resolve().then(() => adapter.getStandalone()).catch(() => null)
      flights.current.set(adapter, request)
      const result = await request
      if (flights.current.get(adapter) === request) flights.current.delete(adapter)
      if (!active || version !== generation.current) return
      setSnapshot({ adapter, status: result?.ok ? result.value : null, error: !result?.ok })
      setBindingPhase('idle')
      timer = setTimeout(() => { void sample() }, refreshDelay)
    }
    void Promise.resolve().then(() => { if (active) void sample() })
    return () => { active = false; clearTimeout(timer) }
  }, [adapter, bindingPending, commandPending, refreshKey, relevant, workspace])

  const current = snapshot?.adapter === adapter ? snapshot : null
  const reported = current?.status ?? null
  const status: RuntimeStatus | null = reported && current?.ownershipUnconfirmed ? { ...reported, ports: [], ownershipUnconfirmed: true } : reported
  const readError = current?.error ?? false
  // Preference changes leave core ownership alone. Core commands withdraw listening evidence while pending.
  const display: StatusDisplay = bindingPhase !== 'idle' || (commandPending && !isStandalonePreference(commandPending)) ? { kind: 'pending' }
    : status && reported ? { kind: 'known', status, reported } : { kind: readError ? 'error' : 'loading' }
  const afterBindingMutation = useCallback(() => {
    generation.current++
    setBindingPhase('refreshing')
    setRefreshKey(key => key + 1)
  }, [])
  return {
    status, readError, display,
    refresh() { generation.current++; setRefreshKey(key => key + 1) },
    beforeBindingMutation() {
      generation.current++
      setBindingPhase('pending')
    },
    afterBindingMutation,
    beforeCommand() { generation.current++ },
    afterCommand(status: RendererStandaloneStatus | null, action: RendererStandaloneCommand['action']) {
      generation.current++
      if (!isStandalonePreference(action)) setSnapshot({ adapter, status, error: !status })
      else setSnapshot(previous => {
        const prior = previous?.adapter === adapter ? previous : null
        if (!status) {
          // A missing receipt is not fresh evidence of the prior listeners or their release.
          return prior && (mayInterrupt(prior.status) || prior.ownershipUnconfirmed) ? { ...prior, ownershipUnconfirmed: true } : prior
        }
        // A preference refusal can replace stopFailed in the shared issue field. An error with no
        // verified listeners cannot prove the previous or newly unconfirmed owner has stopped.
        const refusalMayMaskOwner = status.issue === 'tray' || status.issue === 'storage'
        const ownershipUnconfirmed = status.configured && refusalMayMaskOwner && (
          (status.phase === 'error' && !status.ports.length) || prior?.ownershipUnconfirmed === true || prior?.status?.issue === 'stopFailed'
        )
        return { adapter, status, error: false, ownershipUnconfirmed }
      })
      setRefreshKey(key => key + 1)
    },
  }
}

export type StandaloneConfirmation = 'restart' | 'stop' | 'forgetCore'
export function standaloneConfirmation(action: StandaloneConfirmation, running: boolean) {
  switch (action) {
    case 'restart': return running
      ? { title: '重新启动独立端口？', description: '现有独立连接会中断。Manager 将使用当前已保存的绑定重新启动，空草稿不会建立监听。', confirm: '确认重启' }
      : { title: '启动独立端口？', description: '使用已信任的本机内核和当前已保存的绑定启动。空草稿不会建立监听。', confirm: '确认启动' }
    case 'stop': return { title: '停止本次独立运行？', description: '当前独立连接会中断。本次不再自动启动；下次打开 Manager 仍会用已信任的内核自动启动。', confirm: '确认停止' }
    case 'forgetCore': return { title: '撤销内核信任？', description: '如果独立内核正在运行，连接会中断。撤销后不再随 Manager 自动启动，已保存的端口绑定不会删除。', confirm: '确认撤销信任' }
  }
}

export function mayInterrupt(status: RuntimeStatus | null) {
  return !!status && (status.ownershipUnconfirmed === true || status.phase === 'running' || status.phase === 'starting' || status.ports.length > 0 || status.issue === 'stopFailed')
}

type ReadState = { status: RuntimeStatus | null; readError: boolean; display: StatusDisplay; refresh: () => void }
interface RuntimeProps extends ReadState {
  synthetic: boolean
  disabledReason: string | null
  unversionedBlock: string | null
  hasBindings: boolean
  preferenceFeedback: StandalonePreferenceFeedback
  onConfirm: (action: StandaloneConfirmation, button: HTMLButtonElement) => void
}

function StatusNote({ display, synthetic, omitIssue }: { display: StatusDisplay; synthetic: boolean; omitIssue?: StandaloneStatus['issue'] }) {
  const { status, kind } = display
  const phase = status?.phase
  const unconfirmed = status?.ownershipUnconfirmed
  const label = unconfirmed ? '独立内核状态待确认' : kind === 'pending' ? '等待独立操作结果' : kind === 'error' ? '状态不可用' : phase ? phaseLabels[phase] : '正在读取状态'
  return <div className="standalone-status" role="status" aria-atomic="true">
    <div className="standalone-badges">
      <span className={`standalone-state ${unconfirmed || kind === 'error' || phase === 'error' ? 'is-warning' : phase === 'running' ? 'is-running' : ''}`}>
        {(kind === 'pending' || kind === 'loading') && <Loader2 size={13} aria-hidden="true" className="spin" />}
        {synthetic && '模拟 · '}{label}
      </span>
      {status?.pendingChanges && <span className="standalone-state is-warning">变更待应用</span>}
    </div>
    {status && status.ports.length > 0 && <p>{synthetic ? '模拟端口' : '已核验本地监听'}：<code>127.0.0.1</code> · {status.ports.length} 个端口。监听不代表外部连通或出口已验证。</p>}
    {status?.pendingChanges && <p>当前监听仍使用旧配置。可重新启动独立端口来应用待生效的变更。</p>}
    {status?.issue && status.issue !== omitIssue && <p className={status.issue === 'empty' || status.issue === 'cancelled' ? undefined : 'warning-text'}>{standaloneIssues[status.issue]}</p>}
    {unconfirmed && status?.issue !== 'stopFailed' && <p className="warning-text">尚未确认内核已停止；现有连接可能仍在运行。</p>}
    {kind === 'pending' && <p>操作完成前，暂不显示监听状态和端口。</p>}
    {kind === 'error' && <p>未能读取独立状态；请刷新后再操作。</p>}
  </div>
}

export function StandaloneRuntime({ status, readError, display, refresh, synthetic, disabledReason, unversionedBlock, hasBindings, preferenceFeedback, onConfirm }: RuntimeProps) {
  const id = useId()
  const ports = display.status?.ports
  const interrupt = mayInterrupt(status)
  const starting = status?.phase === 'starting'
  const canStart = hasBindings || interrupt
  const sameRefusal = display.kind === 'known' && Object.values(preferenceFeedback).some(feedback =>
    feedback?.kind === 'error' && feedback.reportedStatus === display.reported,
  )
  const omitIssue = status?.issue === 'tray' || sameRefusal ? status?.issue : undefined
  const restartLabel = interrupt ? status?.pendingChanges ? '重启并应用变更' : '重启独立端口' : '启动独立端口'
  const runtimeBlock = disabledReason ?? (starting ? '正在核验启动结果。' : !canStart ? '请先为端口选择节点。' : null)
  return <section className="standalone-runtime" aria-labelledby={id}>
    <div className="standalone-copy">
      <h2 id={id}><Cpu size={17} aria-hidden="true" />独立端口</h2>
      <p>每个端口只走绑定的节点，不接管系统代理，也不会回退直连。</p>
      <StatusNote display={display} synthetic={synthetic} omitIssue={omitIssue} />
      {synthetic && <p><strong>尚未验证生效</strong> · 仅内存模拟，没有真实监听。</p>}
      {(display.kind === 'pending' || !!ports?.length) && <details className="standalone-port-details" hidden={!ports?.length}>
        {!!ports?.length && <><summary>{synthetic ? '查看模拟端口' : '查看已核验的端口'}</summary><ul>{ports.map(port => <li key={port}><code>{port}</code></li>)}</ul></>}
      </details>}
    </div>
    <div className="standalone-actions">
      {readError ? <button className="button subtle" onClick={refresh}>刷新独立状态</button>
        : status?.configured ? <>
          {interrupt && <button className="button subtle" disabled={!!unversionedBlock} title={unversionedBlock ?? undefined} onClick={event => onConfirm('stop', event.currentTarget)}><Square size={13} aria-hidden="true" />停止本次运行</button>}
          <button className={`button ${interrupt && !status.pendingChanges ? 'subtle' : 'primary'}`} disabled={!!runtimeBlock} title={runtimeBlock ?? undefined} onClick={event => onConfirm('restart', event.currentTarget)}><RefreshCw size={14} aria-hidden="true" />{restartLabel}</button>
        </> : display.kind === 'known' ? <p>请在下方选择可信 Mihomo 内核。</p> : null}
      {status?.configured && runtimeBlock && !disabledReason && <p>{runtimeBlock}</p>}
    </div>
  </section>
}

interface SettingsProps {
  status: RuntimeStatus | null
  synthetic: boolean
  disabledReason: string | null
  unversionedBlock: string | null
  startHiddenAvailable: boolean
  commandPending: RendererStandaloneCommand['action'] | null
  preferenceFeedback: StandalonePreferenceFeedback
  onCommand: (command: PreferenceCommand | { action: 'chooseCore' }) => void
  onForget: (button: HTMLButtonElement) => void
}

interface PreferenceSwitchProps {
  action: StandalonePreference
  heading: string
  label: string
  description: string
  enabled: boolean | undefined
  blocked: string | null
  pending: boolean
  feedback: PreferenceFeedback | null | undefined
  onCommand: (command: PreferenceCommand) => void
}

function PreferenceSwitch({ action, heading, label, description, enabled, blocked, pending, feedback, onCommand }: PreferenceSwitchProps) {
  const id = useId()
  const noteId = `${id}-note`
  const feedbackId = `${id}-feedback`
  const error = feedback?.kind === 'error' ? feedback.message : null
  const saved = feedback?.kind === 'saved' && feedback.enabled === enabled
  const message = pending ? `正在保存${preferenceNames[action]}…` : error ?? (saved ? `${label}：已${enabled ? '开启' : '关闭'}。` : '')
  return <div className="standalone-setting-row">
    <div>
      <h3><Monitor size={15} aria-hidden="true" />{heading}</h3>
      <p id={noteId}>{description}</p>
    </div>
    <div className="standalone-actions">
      <button className="button subtle standalone-switch" role="switch" aria-checked={enabled ?? false} aria-label={label}
        aria-describedby={`${noteId}${message ? ` ${feedbackId}` : ''}`} disabled={!!blocked || enabled === undefined}
        title={blocked ?? (enabled === undefined ? '独立状态尚不可用。' : undefined)}
        onClick={() => { if (enabled !== undefined) onCommand({ action, enabled: !enabled }) }}>
        <span className="standalone-switch-track" aria-hidden="true" />{enabled === undefined ? '未读取' : enabled ? '开启' : '关闭'}
      </button>
      <p id={feedbackId} aria-live="polite" aria-atomic="true" className={!message ? 'sr-only' : error && !pending ? 'warning-text' : undefined}>{message}</p>
    </div>
  </div>
}

export function StandaloneSettings({ status, synthetic, disabledReason, unversionedBlock, startHiddenAvailable, commandPending, preferenceFeedback, onCommand, onForget }: SettingsProps) {
  const id = useId()
  const blocked = disabledReason ?? (!status ? '独立状态尚不可用。' : status.phase === 'starting' ? '正在核验启动结果。' : null)
  const trayFeedback = preferenceFeedback.setTray
  const trayIssue = trayFeedback?.kind !== 'error' && status?.issue === 'tray'
    ? { kind: 'error' as const, message: standaloneIssues.tray } : trayFeedback
  return <section className="setting-panel standalone-settings" aria-labelledby={`${id}-heading`}>
    <h2 id={`${id}-heading`}><Cpu size={18} aria-hidden="true" />独立运行与托盘</h2>
    {synthetic && <p className="standalone-demo">仅内存模拟，不会打开文件对话框、启动内核或创建托盘。</p>}
    <div className="standalone-setting-row">
      <div>
        <h3>可信 Mihomo 内核</h3>
        <p>仅选择你信任的本机 EXE。确认后允许 Manager 启动此程序并交给它已保存的绑定；文件变更须重新确认。</p>
        <p>配置后随 Manager 启动；退出 Manager 会停止独立内核。不设置开机启动。</p>
      </div>
      <div className="standalone-actions">
        {status?.configured && <button className="button subtle" disabled={!!unversionedBlock} title={unversionedBlock ?? undefined} onClick={event => onForget(event.currentTarget)}>撤销内核信任</button>}
        <button className="button primary" disabled={!!blocked} title={blocked ?? undefined} onClick={() => onCommand({ action: 'chooseCore' })}>{synthetic ? '模拟' : ''}{status?.configured ? '更换内核' : '选择内核'}</button>
      </div>
    </div>
    <PreferenceSwitch action="setTray" heading="关闭窗口时" label="关闭窗口到托盘"
      description="开启后，关闭窗口会释放界面，Manager 在系统托盘继续运行；从托盘可恢复窗口或退出。关闭此设置时，关闭窗口即退出。"
      enabled={status?.closeToTray} blocked={unversionedBlock} pending={commandPending === 'setTray'} feedback={trayIssue} onCommand={onCommand} />
    {startHiddenAvailable && <PreferenceSwitch action="setStartHidden" heading="启动时不显示界面" label="启动时不显示界面"
      description="开启后，下次启动时 Manager 直接在系统托盘运行，可从托盘打开窗口。"
      enabled={status?.startHidden} blocked={unversionedBlock} pending={commandPending === 'setStartHidden'} feedback={preferenceFeedback.setStartHidden} onCommand={onCommand} />}
  </section>
}
