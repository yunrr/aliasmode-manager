import { ManagerApiSchemas, PublicBindingDescriptionSchema, safeDisplayText, safeError, SubscriptionRouteSchema } from '../shared/contracts'
import type { ApiResult, BindingApplyDto, BindingDto, BindingMutationDto, ManagerStateDto, NodeDto, NodePingResultDto, SafeError, SourceDto, StandaloneStatus, SubscriptionUpdateDto } from '../shared/contracts'
import { renameBindingGroup } from '../shared/binding-group'
import { moveBindingOrder } from '../shared/binding-order'
import { DEFAULT_PING_URL } from '../shared/ping-target'
import type { RendererAdapter } from './adapter'
import { assignmentBlocker, directSubscriptionRoute, sameSubscriptionRoute, subscriptionRouteTarget } from './model'

export type DemoScenario = 'normal' | 'empty' | 'loading' | 'error' | 'large'
const uuid = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`
const sourceNames = ['Northstar · 北辰', 'Meridian · 子午线', 'Archive · 存档']
const sourceIds = [uuid(10), uuid(11), uuid(12)]
const sampleTime = '2026-01-02T09:00:00.000Z'

function recount(state: ManagerStateDto) {
  const nodes = new Map(state.nodes.map(node => [node.id, node]))
  const sources = new Map(state.sources.map(source => [source.id, source]))
  for (const node of state.nodes) node.boundPortCount = 0
  for (const source of state.sources) source.nodeCount = 0
  for (const node of state.nodes) {
    const source = sources.get(node.sourceId)
    if (source && node.sourceStatus !== 'missing') source.nodeCount++
  }
  for (const binding of state.portBindings) {
    const node = binding.nodeId ? nodes.get(binding.nodeId) : undefined
    binding.draftTarget = node ? { nodeId: node.id, nodeName: node.name, sourceName: sources.get(node.sourceId)!.subscriptionName } : null
    if (node) node.boundPortCount++
  }
}

export function createDemoState(size = 120): ManagerStateDto {
  const sources: SourceDto[] = sourceNames.map((subscriptionName, index) => ({ id: sourceIds[index], subscriptionName, lastReadAt: sampleTime, nodeCount: 0 }))
  sources[0].usage = { upload: 2 * 1024 ** 3, download: 18 * 1024 ** 3, total: 100 * 1024 ** 3, expire: Date.parse('2099-04-30T12:00:00Z') / 1000 }
  const seeds = [
    ['香港 · Central 01', 'ss', 0], ['日本 · Tokyo 02', 'vless', 0], ['新加坡 · Marina 01', 'trojan', 1], ['日本 · Osaka 05', 'ss', 2],
    ['香港 · Duplicate', 'ss', 0], ['美国 · Resource 01', 'vless', 1], ['台湾 · Taipei 01', 'trojan', 1], ['德国 · Frankfurt 01', 'ss', 0],
  ] as const
  const nodes: NodeDto[] = seeds.map(([name, protocol, source], index) => ({
    id: uuid(100 + index), sourceId: sourceIds[source], name, protocol,
    sourceStatus: index === 3 ? 'missing' : index === 4 ? 'ambiguous' : 'present',
    materializationStatus: index === 5 || index === 3 || index === 4 ? 'unsupported' : 'supported', boundPortCount: 0,
  }))
  for (let index = 0; index < size - seeds.length; index++) {
    nodes.push({ id: uuid(10000 + index), sourceId: sourceIds[index % 2], name: `${['香港 · Central', '日本 · Tokyo', '新加坡 · Marina', '美国 · Seattle'][index % 4]} ${String(index + 10).padStart(2, '0')}`,
      protocol: ['ss', 'vless', 'trojan'][index % 3], sourceStatus: 'present', materializationStatus: 'supported', boundPortCount: 0 })
  }
  const portBindings: BindingDto[] = ([
    [10808, '日常浏览', 0], [10809, '工作空间', 1], [10810, '自动化任务', 0], [10811, '长连接', 3], [10812, '备用端口', null], [10813, '调试环境', 2],
  ] as const).map(([port, label, draft], index) => ({ id: uuid(500 + index), port, label, nodeId: draft === null ? null : nodes[draft].id, draftTarget: null }))
  const state = { revision: 12, sources, nodes, portBindings }
  recount(state)
  return state
}

/** Pure memory. Never reads the bridge, URL contents, files, or any network. */
export function createDemoAdapter(scenario: DemoScenario = 'normal'): RendererAdapter {
  const state: ManagerStateDto = scenario === 'empty' ? { revision: 0, sources: [], nodes: [], portBindings: [] } : createDemoState(scenario === 'large' ? 10_000 : 120)
  let nextId = 100_000
  let firstRead = true
  const success = <T,>(value: T): ApiResult<T> => ({ ok: true, value: structuredClone(value) })
  const failure = (message: string, code: SafeError['code'] = 'VALIDATION_FAILED', stage: SafeError['stage'] = 'validation') => ({ ok: false as const, error: safeError(code, stage, message, code === 'REVISION_CONFLICT') })
  const conflict = () => failure('草稿版本已变化，请重新载入。', 'REVISION_CONFLICT')
  function publicState(): ManagerStateDto {
    return { ...state, portBindings: state.portBindings.map(({ label, description, ...binding }) => ({
      ...binding, label: safeDisplayText(label, '标签内容已隐藏'),
      ...(description ? { description: PublicBindingDescriptionSchema.parse(description) } : {}),
    })) }
  }
  function persist() { state.revision++; recount(state) }
  function commit() { persist(); return success(publicState()) }
  let standalone: StandaloneStatus = { configured: false, closeToTray: false, phase: 'unconfigured', ports: [], pendingChanges: false, issue: null }
  let runningBindings: string | null = null
  const generations = new Map<string, number>()
  const blockedDownload = () => state.subscriptionRoute?.mode === 'node' &&
    (!standalone.configured || !subscriptionRouteTarget(state, state.subscriptionRoute.nodeId).eligible)
  const blockedNode = () => failure('', 'SUBSCRIPTION_NODE', 'subscription')
  const bound = () => state.portBindings.filter(binding => binding.nodeId !== null)
  function bindingKey() {
    const nodes = new Map(state.nodes.map(node => [node.id, node]))
    return JSON.stringify(bound().sort((a, b) => a.port - b.port).map(({ port, nodeId }) => {
      const sourceId = nodeId && nodes.get(nodeId)?.sourceId
      return [port, nodeId, sourceId ? generations.get(sourceId) ?? 0 : 0]
    }))
  }
  function didRead(id: string) { generations.set(id, (generations.get(id) ?? 0) + 1) }
  const standaloneResult = () => success({ ...standalone, pendingChanges: runningBindings !== null && runningBindings !== bindingKey() })
  function simulateStart() {
    const bindings = bound()
    runningBindings = null
    standalone = { ...standalone, configured: true, phase: 'idle', issue: 'empty', ports: [] }
    if (!bindings.length) return
    if (bindings.some(binding => { const node = state.nodes.find(item => item.id === binding.nodeId); return !node || !!assignmentBlocker(node) })) {
      standalone = { ...standalone, phase: 'error', issue: 'notFixed' }; return
    }
    runningBindings = bindingKey()
    standalone = { ...standalone, phase: 'running', issue: null, ports: bindings.map(binding => binding.port) }
  }

  let deferredApply: { revision: number; result: BindingApplyDto } | undefined
  function commitBinding(listenerChanged: boolean, deferApply?: true): ApiResult<BindingMutationDto> {
    persist()
    const saved = publicState()
    if (!listenerChanged) return success(saved)
    function apply(): BindingApplyDto {
      if (!standalone.configured) return { outcome: 'unconfigured', issue: null }
      if (standalone.phase === 'stopped') return { outcome: 'stopped', issue: null }
      if (bound().some(binding => {
        const node = state.nodes.find(item => item.id === binding.nodeId)
        return !node || !!assignmentBlocker(node)
      })) {
        standalone = { ...standalone, phase: runningBindings === null ? 'error' : 'running', issue: 'notFixed' }
        return { outcome: 'failed', issue: 'notFixed' }
      }
      simulateStart()
      return { outcome: 'applied', issue: null }
    }
    const result = apply()
    if (!deferApply) return success({ ...saved, bindingApply: result })
    deferredApply = { revision: saved.revision, result }
    return success({ ...saved, bindingApply: { outcome: 'pending', issue: null } })
  }

  return {
    async getState() {
      if (scenario === 'loading') return new Promise(() => {})
      if (scenario === 'error' && firstRead) { firstRead = false; return failure('模拟读取失败，请重试。', 'NOT_READY') }
      return success(publicState())
    },
    async getStandalone() { return standaloneResult() },
    async manageStandalone(request) {
      if ('expectedRevision' in request && request.expectedRevision !== state.revision) return conflict()
      switch (request.action) {
        case 'chooseCore': simulateStart(); break
        case 'restart': if (!standalone.configured) return failure('请先选择内核。', 'NOT_READY'); simulateStart(); break
        case 'stop': runningBindings = null; standalone = { ...standalone, phase: 'stopped', issue: null, ports: [] }; break
        case 'forgetCore': runningBindings = null; standalone = { ...standalone, configured: false, phase: 'unconfigured', issue: null, ports: [] }; break
        case 'setTray': standalone = { ...standalone, closeToTray: request.enabled }; break
      }
      return standaloneResult()
    },
    async saveBinding(request) {
      const parsed = ManagerApiSchemas.saveBinding.request.safeParse(request)
      if (!parsed.success) return failure('', 'INVALID_REQUEST')
      const { expectedRevision, binding, deferApply } = parsed.data
      if (state.revision !== expectedRevision) return conflict()
      const index = state.portBindings.findIndex(item => item.id === binding.id)
      const current = state.portBindings[index]
      if (binding.id && !current) return failure('找不到草稿端口。', 'NOT_FOUND')
      const label = binding.label ?? current?.label ?? ''
      const description = (binding.description ?? current?.description) || undefined
      const group = (binding.group ?? current?.group) || undefined
      if (state.portBindings.some(item => item.port === binding.port && item.id !== binding.id)) return failure('端口已存在。', 'PORT_DUPLICATE')
      if (current?.nodeId && !binding.nodeId) return failure('不能清空已有绑定。')
      const node = state.nodes.find(item => item.id === binding.nodeId)
      const listenerChanged = !!binding.nodeId && (binding.nodeId !== current?.nodeId || binding.port !== current.port)
      if (listenerChanged && (!node || assignmentBlocker(node))) return failure('请选择可分配的节点。')
      if (current && binding.port === current.port && label === current.label && binding.nodeId === current.nodeId && current.group === group && current.description === description) return success(publicState())
      const next = {
        id: current?.id ?? uuid(nextId++), port: binding.port, label, nodeId: binding.nodeId, draftTarget: null,
        ...(group === undefined ? {} : { group }), ...(description === undefined ? {} : { description }),
      }
      if (current) state.portBindings[index] = next
      else state.portBindings.push(next)
      return commitBinding(listenerChanged, deferApply)
    },
    async selectNode({ expectedRevision, bindingId, nodeId, deferApply }) {
      if (state.revision !== expectedRevision) return conflict()
      const binding = state.portBindings.find(item => item.id === bindingId)
      const node = state.nodes.find(item => item.id === nodeId)
      if (!binding || !node || assignmentBlocker(node)) return failure('请选择可分配的节点。')
      if (binding.nodeId === node.id) return success(publicState())
      binding.nodeId = node.id
      return commitBinding(true, deferApply)
    },
    async deleteBinding({ expectedRevision, bindingId, deferApply }) {
      if (state.revision !== expectedRevision) return conflict()
      const binding = state.portBindings.find(binding => binding.id === bindingId)
      if (!binding) return failure('找不到草稿端口。', 'NOT_FOUND')
      state.portBindings = state.portBindings.filter(binding => binding.id !== bindingId)
      return commitBinding(binding.nodeId !== null, deferApply)
    },
    async waitBindingApply({ expectedRevision }) {
      if (state.revision !== expectedRevision) return conflict()
      if (deferredApply?.revision !== expectedRevision) return failure('', 'NOT_FOUND')
      return success(deferredApply.result)
    },
    async renameBindingGroup(request) {
      const parsed = ManagerApiSchemas.renameBindingGroup.request.safeParse(request)
      if (!parsed.success) return failure('', 'INVALID_REQUEST')
      const { expectedRevision, from, to } = parsed.data
      if (state.revision !== expectedRevision) return conflict()
      const result = renameBindingGroup(state.portBindings, from, to)
      if (result === 'NOT_FOUND' || result === 'GROUP_DUPLICATE') return failure('', result)
      return result === 'renamed' ? commit() : success(publicState())
    },
    async setPingUrl(request) {
      const parsed = ManagerApiSchemas.setPingUrl.request.safeParse(request)
      if (!parsed.success) return failure('', 'INVALID_REQUEST')
      const { expectedRevision, url } = parsed.data
      if (state.revision !== expectedRevision) return conflict()
      if ((state.pingUrl ?? DEFAULT_PING_URL) === url) return success(publicState())
      state.pingUrl = url
      state.pingTargetId = uuid(nextId++)
      return commit()
    },
    async moveBinding(request) {
      const parsed = ManagerApiSchemas.moveBinding.request.safeParse(request)
      if (!parsed.success) return failure('', 'INVALID_REQUEST')
      const { expectedRevision, bindingId, anchorId, position } = parsed.data
      if (state.revision !== expectedRevision) return conflict()
      const reordered = moveBindingOrder(state.portBindings, bindingId, anchorId, position)
      if (!reordered) return failure('找不到草稿端口。', 'NOT_FOUND')
      if (reordered === state.portBindings) return success(publicState())
      state.portBindings = reordered
      return commit()
    },
    async setSubscriptionRoute({ expectedRevision, route }) {
      if (state.revision !== expectedRevision) return conflict()
      const result = SubscriptionRouteSchema.safeParse(route)
      if (!result.success) return failure('', 'INVALID_REQUEST')
      const next = result.data
      if (next.mode === 'node' && !subscriptionRouteTarget(state, next.nodeId).eligible) return blockedNode()
      if (sameSubscriptionRoute(state.subscriptionRoute ?? directSubscriptionRoute, next)) return success(publicState())
      state.subscriptionRoute = next
      return commit()
    },
    async saveSubscription(request) {
      const parsed = ManagerApiSchemas.saveSubscription.request.safeParse(request)
      if (!parsed.success) return failure('', 'INVALID_REQUEST')
      const { expectedRevision, id, subscriptionName, url, autoUpdateMinutes } = parsed.data
      if (state.revision !== expectedRevision) return conflict()
      const source = state.sources.find(item => item.id === id)
      if (id && !source) return failure('找不到订阅。', 'NOT_FOUND')
      const taken = new Set(state.sources.filter(item => item.id !== id).map(item => item.subscriptionName.trim()))
      let ordinal = 1
      while (taken.has(`订阅 ${ordinal}`)) ordinal++
      const name = subscriptionName?.trim() ?? source?.subscriptionName ?? `订阅 ${ordinal}`
      if (subscriptionName !== undefined && taken.has(name)) return failure('订阅名称已存在。')
      if (url !== undefined && blockedDownload()) return blockedNode()
      const displayName = safeDisplayText(name, '订阅名称已隐藏')
      if (source) {
        const interval = autoUpdateMinutes ?? source.autoUpdateMinutes
        if (url === undefined && source.subscriptionName === displayName && source.autoUpdateMinutes === interval) return success(publicState())
        source.subscriptionName = displayName
        if (interval !== undefined) source.autoUpdateMinutes = interval
        if (url !== undefined) {
          source.lastReadAt = new Date().toISOString(); didRead(source.id)
          delete source.usage
          delete source.skippedCount
        }
      } else {
        const sourceId = uuid(nextId++)
        state.sources.push({ id: sourceId, subscriptionName: displayName, lastReadAt: new Date().toISOString(), nodeCount: 0,
          ...(autoUpdateMinutes !== undefined ? { autoUpdateMinutes } : {}) })
        state.nodes.push({ id: uuid(nextId++), sourceId, name: '模拟节点 · 01', protocol: 'ss', sourceStatus: 'present', materializationStatus: 'supported', boundPortCount: 0 })
      }
      return commit()
    },
    async deleteSubscription({ expectedRevision, id }) {
      if (state.revision !== expectedRevision) return conflict()
      if (!state.sources.some(item => item.id === id)) return failure('找不到订阅。', 'NOT_FOUND')
      const nodeIds = new Set(state.nodes.filter(node => node.sourceId === id).map(node => node.id))
      if (state.portBindings.some(binding => binding.nodeId && nodeIds.has(binding.nodeId))) return failure('仍有端口引用此订阅。', 'SOURCE_IN_USE', 'subscription')
      state.sources = state.sources.filter(source => source.id !== id)
      state.nodes = state.nodes.filter(node => node.sourceId !== id)
      return commit()
    },
    async updateSubscriptions({ expectedRevision, id }) {
      if (state.revision !== expectedRevision) return conflict()
      const selected = id ? state.sources.filter(source => source.id === id) : state.sources
      if (!selected.length) return failure('找不到订阅。', 'NOT_FOUND')
      if (blockedDownload()) return blockedNode()
      const results: SubscriptionUpdateDto['results'] = selected.map(source => {
        if (source.id === sourceIds[2]) return { id: source.id, ok: false, error: safeError('SUBSCRIPTION_FETCH', 'subscription', '', true) }
        if (source.id === sourceIds[1]) source.skippedCount = 2
        source.lastReadAt = new Date().toISOString(); didRead(source.id)
        return { id: source.id, ok: true, error: null }
      })
      if (results.some(result => result.ok)) persist()
      return success({ state: publicState(), results })
    },
    async pingNodes({ expectedRevision, nodeIds }, onResult) {
      if (state.revision !== expectedRevision) return conflict()
      const nodes = new Map(state.nodes.map(node => [node.id, node]))
      const results: NodePingResultDto[] = nodeIds.map(nodeId => {
        const node = nodes.get(nodeId)
        if (!node) return { nodeId, status: 'unavailable', delayMs: null }
        if (assignmentBlocker(node)) return { nodeId, status: 'unverified', delayMs: null }
        const seed = Number(nodeId.slice(-6))
        return seed % 11 === 0 ? { nodeId, status: 'timeout', delayMs: null } : { nodeId, status: 'ok', delayMs: 30 + seed % 160, totalMs: 60 + seed % 160 }
      })
      if (onResult) {
        // Show progress in a few waves without making large demo catalogs take minutes.
        const waveSize = Math.ceil(results.length / 4)
        for (let index = 0; index < results.length; index++) {
          if (index > 0 && index % waveSize === 0) await new Promise(resolve => setTimeout(resolve, 32))
          if (state.revision !== expectedRevision) return conflict()
          try { onResult({ ...results[index] }) } catch { /* Progress does not change the outcome. */ }
        }
      }
      return success({ results })
    },
  }
}
