import { useEffect, useMemo, useState } from 'react'
import { safeError, type BindingDto, type ManagerStateDto, type MaterializationIssue, type NodeDto, type SafeError, type SourceDto, type SubscriptionRoute } from '../shared/contracts'

export type Theme = 'system' | 'light' | 'dark'
export type PickerNode = NodeDto & { subscription: string; disabledReason: string | null; searchText?: string }

export function assignmentBlocker(node: NodeDto): string | null {
  if (node.sourceStatus === 'ambiguous') return '同源节点重名，无法确定目标'
  if (node.sourceStatus === 'missing') return '节点已缺失；保留已有绑定，不可新分配'
  if (node.materializationStatus === 'unsupported') return '无法生成受支持的固定链路'
  return null
}

export const directSubscriptionRoute = { mode: 'direct' } as const
export const nodeRouteScheduleHelp = '使用已有节点时需手动更新；定时更新请用直连或本机代理。'

export function sameSubscriptionRoute(left: SubscriptionRoute, right: SubscriptionRoute): boolean {
  switch (left.mode) {
    case 'direct': return right.mode === 'direct'
    case 'node': return right.mode === 'node' && left.nodeId === right.nodeId
    case 'local': return right.mode === 'local' && left.protocol === right.protocol && left.port === right.port
  }
}

export function subscriptionRouteTarget(state: Pick<ManagerStateDto, 'nodes' | 'sources'>, nodeId: string) {
  const node = state.nodes.find(item => item.id === nodeId)
  const source = node && state.sources.find(item => item.id === node.sourceId)
  return { node, source, eligible: !!node && !!source && !assignmentBlocker(node) }
}

export const sourceStatus = { present: '来源正常', missing: '节点缺失', ambiguous: '同源重名' }
export const materializationStatus = { supported: '可生成', unsupported: '配置不支持' }

const issueCopy = {
  unsupportedField: ['字段不支持', '该配置字段无法用于固定链路。请更新订阅或改选节点。'],
  invalidField: ['字段无效', '该配置字段的值或格式无效。请检查订阅配置或改选节点。'],
  unsupportedProtocol: ['协议不支持', '固定链路不支持此节点协议。请改选其他节点。'],
  invalidEndpoint: ['端点无效', '节点地址或端口无效。请检查订阅配置或改选节点。'],
  dependency: ['依赖不可用', '节点依赖的代理无法用于固定链路。请检查订阅中的代理引用或改选节点。'],
  conflict: ['字段冲突', '节点配置中有互相冲突的字段。请检查订阅配置或改选节点。'],
} satisfies Record<MaterializationIssue['code'], readonly [string, string]>

const compactIssueFields: Partial<Record<NonNullable<MaterializationIssue['field']>, string>> = {
  'authenticated-length': '长度认证',
  'ws-opts.max-early-data': 'WS 早期数据上限',
  'ws-opts.early-data-header-name': 'WS 早期数据头',
  'ws-opts.v2ray-http-upgrade': 'WS HTTP 升级',
  'ws-opts.v2ray-http-upgrade-fast-open': 'WS 升级快开',
}

export function nodeIssueText(node: NodeDto) {
  const issue = node.materializationIssue
  if (node.sourceStatus !== 'present' || node.materializationStatus !== 'unsupported' || !issue) return null
  const field = issue.field
  const [label, hint] = issue.code === 'conflict' && field === 'name'
    ? ['名称冲突', '节点名称是保留名称，或与同一订阅中的节点或代理组重名。请检查订阅配置或改选节点。']
    : issueCopy[issue.code]
  return {
    label,
    field: field && (compactIssueFields[field] ?? field.replace(/^grpc-opts\./, '')),
    title: field ? `${label}（${field}）。${hint}` : `${label}。${hint}`,
  }
}

const searchable = (node: PickerNode) => `${node.name}\n${node.subscription}`.toLocaleLowerCase()
export function pickerNodes(nodes: NodeDto[], sources: SourceDto[]): PickerNode[] {
  const names = new Map(sources.map(source => [source.id, source.subscriptionName]))
  return nodes.map(node => {
    const row = { ...node, subscription: names.get(node.sourceId) ?? '未知订阅', disabledReason: assignmentBlocker(node) }
    return { ...row, searchText: searchable(row) }
  })
}

export function filterNodes(nodes: PickerNode[], query: string, sourceId = 'all'): PickerNode[] {
  const needle = query.trim().toLocaleLowerCase()
  return nodes.filter(node => (sourceId === 'all' || node.sourceId === sourceId)
    && (!needle || (node.searchText ?? searchable(node)).includes(needle)))
}

export function useNodeSearch(nodes: NodeDto[], sources: SourceDto[]) {
  const [query, setQuery] = useState('')
  const [debounced, setDebounced] = useState('')
  const [sourceId, setSource] = useState('all')
  useEffect(() => {
    if (query === debounced) return
    const timer = window.setTimeout(() => setDebounced(query), 120)
    return () => window.clearTimeout(timer)
  }, [query, debounced])
  const all = useMemo(() => pickerNodes(nodes, sources), [nodes, sources])
  const activeSource = sources.some(source => source.id === sourceId) ? sourceId : 'all'
  const filtered = useMemo(() => filterNodes(all, debounced, activeSource), [all, debounced, activeSource])
  return { query, setQuery, searching: query !== debounced, sourceId: activeSource, setSource, all, filtered }
}

export function bindingIssue(binding: BindingDto, node: NodeDto | undefined) {
  if (!binding.nodeId) return null
  return node ? assignmentBlocker(node) : '目录中找不到草稿目标，请更新订阅或改绑。'
}

export function errorLabel(error: SafeError) {
  switch (error.code) {
    case 'REVISION_CONFLICT': return '工作空间版本已变化，请重新载入后再操作。'
    case 'BUSY': return 'Manager 正在处理另一项操作，请稍后重试。'
    case 'SOURCE_IN_USE': return '该订阅仍有端口绑定。请先改绑到其他订阅的节点，或删除相关端口。'
    case 'CANCELLED': return '已取消操作。'
    default: return safeError(error.code, error.stage, '').safeMessage
  }
}
