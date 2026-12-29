import { z } from 'zod'
import { PingUrlSchema } from './ping-target.js'

export const MAX_SOURCES = 100
export const MAX_NODES_PER_SOURCE = 5_000
export const MAX_NODES = 50_000
export const MAX_BINDINGS = 512

export const UUIDSchema = z.string().uuid()
export const EmptyRequestSchema = z.strictObject({})
export const RevisionSchema = z.number().int().nonnegative()
export const PortSchema = z.number().int().min(1).max(65_535)
export const DateTimeSchema = z.string().datetime({ offset: true })
export const SourceStatusSchema = z.enum(['present', 'missing', 'ambiguous'])
export const MaterializationStatusSchema = z.enum(['supported', 'unsupported'])

const MaterializationFieldSchema = z.enum([
  'name', 'type', 'server', 'port', 'network', 'dialer-proxy', 'interface-name', 'routing-mark',
  'uuid', 'alterId', 'cipher', 'encryption', 'global-padding', 'authenticated-length',
  'udp', 'packet-encoding', 'packet-addr', 'xudp',
  'tls', 'sni', 'servername', 'alpn', 'name-cert-verify', 'skip-cert-verify',
  'certificate', 'private-key', 'fingerprint', 'client-fingerprint', 'ech-opts', 'reality-opts',
  'smux', 'http-opts', 'h2-opts', 'plugin', 'plugin-opts',
  'ws-path', 'ws-headers', 'ws-opts', 'ws-opts.path', 'ws-opts.headers',
  'ws-opts.max-early-data', 'ws-opts.early-data-header-name',
  'ws-opts.v2ray-http-upgrade', 'ws-opts.v2ray-http-upgrade-fast-open',
  'grpc-opts', 'grpc-opts.grpc-service-name', 'grpc-opts.grpc-user-agent',
  'grpc-opts.ping-interval', 'grpc-opts.max-connections', 'grpc-opts.min-streams', 'grpc-opts.max-streams',
  // Known VMess spellings and options that may be named in diagnostics.
  'alter-id', 'alterid', 'serverName', 'tls-hostname', 'udp-over-tcp', 'flow',
  'shadow-tls-opts', 'restls-opts', 'jls-opts', 'tlsmirror-opts', 'mekya-opts', 'mkcp-opts',
])

const MaterializationIssueSchema = z.strictObject({
  code: z.enum(['unsupportedField', 'invalidField', 'unsupportedProtocol', 'invalidEndpoint', 'dependency', 'conflict']),
  field: MaterializationFieldSchema.optional(),
})

export type MaterializationIssue = z.infer<typeof MaterializationIssueSchema>

export function safeMaterializationField(key: string): MaterializationIssue['field'] {
  return MaterializationFieldSchema.options.find((field) => field === key)
}

export const SubscriptionNameSchema = z.string().min(1).max(128).refine((value) => value.trim().length > 0)

const SubscriptionAutoUpdateMinutesSchema = z.union([z.literal(0), z.number().int().min(15).max(10_080)])
const NonnegativeSafeIntegerSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const SubscriptionUsageSchema = z.strictObject({
  upload: NonnegativeSafeIntegerSchema.optional(),
  download: NonnegativeSafeIntegerSchema.optional(),
  total: NonnegativeSafeIntegerSchema.optional(),
  expire: NonnegativeSafeIntegerSchema.optional(),
}).refine((usage) => {
  const values = Object.values(usage)
  return values.length > 0 && values.every((value) => value !== undefined)
})

export const SubscriptionMetadataFields = {
  skippedCount: z.number().int().min(0).max(MAX_NODES_PER_SOURCE).optional(),
  usage: SubscriptionUsageSchema.optional(),
  autoUpdateMinutes: SubscriptionAutoUpdateMinutesSchema.optional(),
}

export const SubscriptionRouteSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('direct') }),
  z.strictObject({ mode: z.literal('node'), nodeId: UUIDSchema }),
  // The host is fixed to IPv4 loopback; no address or credentials are accepted.
  z.strictObject({ mode: z.literal('local'), protocol: z.enum(['http', 'socks5']), port: PortSchema }),
])
export type SubscriptionRoute = z.infer<typeof SubscriptionRouteSchema>

// Syntax only. Fetching must separately validate the public address and pin the connection.
export const SubscriptionUrlSchema = z.string().max(8192).refine((value) => {
  const authority = /^https:\/\/([^/?#]+)/i.exec(value)?.[1]
  if (!authority || authority.includes('@') || /[\\#\s\p{Cc}\p{Cf}]/u.test(value)) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname !== '' && !url.username && !url.password
  } catch {
    return false
  }
})

export const ErrorCodeSchema = z.enum([
  'INVALID_REQUEST', 'VALIDATION_FAILED', 'INTERNAL_ERROR', 'NOT_READY', 'NOT_FOUND',
  'REVISION_CONFLICT', 'BUSY', 'STORAGE_ENCRYPTION_UNAVAILABLE', 'STORAGE_READ_FAILED', 'STORAGE_DECRYPT_FAILED',
  'STORAGE_CORRUPT', 'STORAGE_WRITE_FAILED', 'PORT_CONFLICT', 'PORT_DUPLICATE', 'GROUP_DUPLICATE',
  'NODE_NAME_AMBIGUOUS', 'CORE_SEMANTICS_UNVERIFIED', 'APPROVAL_UNAVAILABLE', 'CANCELLED',
  'SUBSCRIPTION_URL', 'SUBSCRIPTION_FETCH', 'SUBSCRIPTION_FORMAT', 'SUBSCRIPTION_LIMIT',
  'SUBSCRIPTION_EMPTY', 'SUBSCRIPTION_HTML', 'SUBSCRIPTION_PROVIDER', 'SUBSCRIPTION_PARTIAL', 'SUBSCRIPTION_AUTH',
  'SUBSCRIPTION_PROXY', 'SUBSCRIPTION_NODE', 'SOURCE_IN_USE', 'PING_FAILED',
])

export const ErrorStageSchema = z.enum(['validation', 'storage', 'compile', 'standalone', 'subscription', 'ping', 'ipc'])
export type ErrorCode = z.infer<typeof ErrorCodeSchema>
export type ErrorStage = z.infer<typeof ErrorStageSchema>

const errorMessages: Record<ErrorCode, string> = {
  INVALID_REQUEST: '请求参数无效。',
  VALIDATION_FAILED: '更改未通过数据校验。',
  INTERNAL_ERROR: '应用未能完成该请求。',
  NOT_READY: '应用尚未就绪，请稍后重试。',
  NOT_FOUND: '没有找到所选项目，请刷新后重试。',
  REVISION_CONFLICT: '当前数据已更新，请刷新后重试。',
  BUSY: '已有操作正在进行，请稍后重试。',
  STORAGE_ENCRYPTION_UNAVAILABLE: '本机存储加密不可用；未修改本地数据。',
  STORAGE_READ_FAILED: '无法读取本地数据；未覆盖原有文件。',
  STORAGE_DECRYPT_FAILED: '无法解密本地数据；未覆盖原有文件。',
  STORAGE_CORRUPT: '本地数据未通过校验；未覆盖原有文件。',
  STORAGE_WRITE_FAILED: '无法安全保存本地数据。',
  PORT_CONFLICT: '监听端口已被占用，请更换端口后重试。',
  PORT_DUPLICATE: '端口已绑定，请选择其他端口。',
  GROUP_DUPLICATE: '分组名称已存在，请使用其他名称。',
  NODE_NAME_AMBIGUOUS: '同一订阅有重名节点，无法确认目标。',
  CORE_SEMANTICS_UNVERIFIED: '无法确认当前配置可由独立内核运行。',
  APPROVAL_UNAVAILABLE: '无法显示确认，请返回桌面窗口后重试。',
  CANCELLED: '已取消操作。',
  SUBSCRIPTION_URL: '请输入有效的公网 HTTPS 订阅链接。',
  SUBSCRIPTION_FETCH: '无法读取订阅，请检查链接或稍后重试。',
  SUBSCRIPTION_FORMAT: '无法识别订阅格式。请使用 Clash/Mihomo 配置或受支持的节点链接列表。',
  SUBSCRIPTION_LIMIT: '订阅超出允许的大小或数量限制。',
  SUBSCRIPTION_EMPTY: '订阅没有可识别的节点。',
  SUBSCRIPTION_HTML: '链接返回的是网页，不是订阅，请检查订阅链接。',
  SUBSCRIPTION_PROVIDER: '订阅包含不支持或不安全的远程节点源，未更新。',
  SUBSCRIPTION_PARTIAL: '部分节点无法导入，且无法确认绑定的出口不受影响；已保留原订阅和端口绑定。',
  SUBSCRIPTION_AUTH: '订阅访问被拒绝，请检查链接是否有效或已过期。',
  SUBSCRIPTION_PROXY: '无法通过所选代理读取订阅，请检查代理；未回退到直连。',
  SUBSCRIPTION_NODE: '订阅更新节点不可用，请重新选择节点或检查受信任的独立内核；未回退到直连。',
  SOURCE_IN_USE: '还有端口绑定到此订阅，请先改绑或删除对应端口。',
  PING_FAILED: '未能安全完成节点测速，请检查独立内核并重试。',
}

function errorMessage(code: ErrorCode, stage: ErrorStage): string {
  return code === 'INVALID_REQUEST' && stage === 'ipc' ? '请求来源或通道无效。' : errorMessages[code]
}

export const SafeErrorSchema = z.strictObject({
  code: ErrorCodeSchema,
  stage: ErrorStageSchema,
  retryable: z.boolean(),
  safeMessage: z.string(),
}).refine(({ code, stage, safeMessage }) => safeMessage === errorMessage(code, stage))

export type SafeError = z.infer<typeof SafeErrorSchema>
export type ApiResult<T> = { ok: true; value: T } | { ok: false; error: SafeError }

export function safeError(
  code: ErrorCode,
  stage: ErrorStage,
  _safeMessage: string,
  retryable = false,
): SafeError {
  // Retain the call signature, but only the fixed message table can supply display text.
  return { code, stage, retryable, safeMessage: errorMessage(code, stage) }
}

export const SafeResultSchema = <T extends z.ZodType>(valueSchema: T) =>
  z.discriminatedUnion('ok', [
    z.strictObject({ ok: z.literal(true), value: valueSchema }),
    z.strictObject({ ok: z.literal(false), error: SafeErrorSchema }),
  ])

// Names/labels are untrusted text, not locators or authentication material.
export function safeDisplayText(value: string, hidden: string): string {
  const locator = /:\/\/|\b[a-z]:[\\/]|\\\\|(?:^|[\s"'([])[\\/]|\bwww\.|(?:^|\s)[^\s:@]+:[^\s@]+@/iu
  const credential = /\b(?:token|pass(?:word|wd)?|secret|api[-_ ]?key|private[-_ ]?key|authorization|cookie)\s*[:=]|\bbearer\s+\S|\b[\da-f]{64}\b/iu
  return /[\p{Cc}\p{Bidi_Control}]/u.test(value) || locator.test(value) || credential.test(value) ? hidden : value
}

const NodeNameSchema = z.string().min(1).max(1024)
const LabelSchema = z.string().max(256)
const PublicSubscriptionNameSchema = SubscriptionNameSchema.transform((name) => safeDisplayText(name, '订阅名称已隐藏'))
const PublicNodeNameSchema = NodeNameSchema.transform((name) => safeDisplayText(name, '节点名称已隐藏'))

export const SourceDtoSchema = z.strictObject({
  id: UUIDSchema,
  subscriptionName: PublicSubscriptionNameSchema,
  lastReadAt: DateTimeSchema,
  nodeCount: z.number().int().min(0).max(MAX_NODES_PER_SOURCE),
  ...SubscriptionMetadataFields,
}).refine((source) => Object.values(source).every((value) => value !== undefined))

export const NodeDtoSchema = z.strictObject({
  id: UUIDSchema,
  sourceId: UUIDSchema,
  name: PublicNodeNameSchema,
  protocol: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/i).transform((protocol) => safeDisplayText(protocol, '') || null).nullable(),
  sourceStatus: SourceStatusSchema,
  materializationStatus: MaterializationStatusSchema,
  materializationIssue: MaterializationIssueSchema.optional(),
  boundPortCount: z.number().int().min(0).max(MAX_BINDINGS),
})

export const BindingTargetDtoSchema = z.strictObject({
  nodeId: UUIDSchema,
  nodeName: PublicNodeNameSchema,
  sourceName: PublicSubscriptionNameSchema,
})

export const BindingGroupSchema = z.string().max(128)
  .refine((group) => !/[\p{Cc}\p{Bidi_Control}]/u.test(group))
  .transform((group) => group.trim())
  .refine((group) => {
    const relativePathPrefix = /(?:\.{1,2}|~)[\\/]/u
    const parentSegment = /(?:^|[\\/] *)\.\.(?: *[\\/]|$)/u
    if (relativePathPrefix.test(group) || parentSegment.test(group)) return false

    const readable = group.replace(/(?<=[^\s\\/]) +\/ +(?=[^\s\\/])/g, ' divider ')
    const absolutePathPrefix = /(?:^|[^\p{L}\p{M}\p{N}])[\\/]/u
    return !absolutePathPrefix.test(readable) && safeDisplayText(readable, '') === readable
  })

export const BindingDescriptionSchema = z.string().max(1024)
export const HIDDEN_BINDING_DESCRIPTION = '描述内容已隐藏'
export const PublicBindingDescriptionSchema = BindingDescriptionSchema.transform((description) => {
  // A slash with literal spaces between words is punctuation, unless mixed with path-like slashes.
  const readable = description.replace(/(?<=[\p{L}\p{M}\p{N}]) +\/ +(?=[\p{L}\p{M}\p{N}])/gu, ' ')
  const probe = /[\\/]/u.test(readable) ? description : readable
  const localPath = /(?:\.{1,2}|~[\p{L}\p{M}\p{N}_.-]*)[\\/]|(?:^|[^\p{L}\p{M}\p{N}])(?:[\\/]|[a-z]:[^\s])/iu
  return localPath.test(probe) || safeDisplayText(probe, '') !== probe ? HIDDEN_BINDING_DESCRIPTION : description
})

export const BindingDtoSchema = z.strictObject({
  id: UUIDSchema,
  port: PortSchema,
  label: LabelSchema.transform((label) => safeDisplayText(label, '标签内容已隐藏')),
  description: PublicBindingDescriptionSchema.optional(),
  group: BindingGroupSchema.optional(),
  nodeId: UUIDSchema.nullable(),
  draftTarget: BindingTargetDtoSchema.nullable(),
})

export const ManagerStateDtoSchema = z.strictObject({
  revision: RevisionSchema,
  sources: z.array(SourceDtoSchema).max(MAX_SOURCES),
  nodes: z.array(NodeDtoSchema).max(MAX_NODES),
  portBindings: z.array(BindingDtoSchema).max(MAX_BINDINGS),
  subscriptionRoute: SubscriptionRouteSchema.optional(),
  pingUrl: PingUrlSchema.optional(),
  pingTargetId: UUIDSchema.optional(),
}).refine((state) => Object.values(state).every((value) => value !== undefined))

export type ManagerStateDto = z.infer<typeof ManagerStateDtoSchema>
export type SourceDto = z.infer<typeof SourceDtoSchema>
export type NodeDto = z.infer<typeof NodeDtoSchema>
export type BindingDto = z.infer<typeof BindingDtoSchema>

const distinctIds = (ids: string[]): boolean => new Set(ids.map((id) => id.toLowerCase())).size === ids.length

export const SubscriptionUpdateDtoSchema = z.strictObject({
  state: ManagerStateDtoSchema,
  results: z.array(z.strictObject({
    id: UUIDSchema,
    ok: z.boolean(),
    error: SafeErrorSchema.nullable(),
  }).refine(({ ok, error }) => ok === (error === null))).max(MAX_SOURCES),
}).refine(({ results }) => distinctIds(results.map(({ id }) => id)))

export type SubscriptionUpdateDto = z.infer<typeof SubscriptionUpdateDtoSchema>

export const PingNodesRequestSchema = z.strictObject({
  expectedRevision: RevisionSchema,
  nodeIds: z.array(UUIDSchema).min(1).max(MAX_NODES).refine(distinctIds),
})

const PingTimeSchema = z.number().int().min(1).max(65_535)

export const NodePingResultDtoSchema = z.discriminatedUnion('status', [
  z.strictObject({
    nodeId: UUIDSchema, status: z.literal('ok'), delayMs: PingTimeSchema, totalMs: PingTimeSchema.optional(),
  }).refine((result) => result.totalMs === undefined ? !Object.hasOwn(result, 'totalMs') : result.totalMs >= result.delayMs),
  z.strictObject({ nodeId: UUIDSchema, status: z.enum(['timeout', 'failed', 'unverified', 'unavailable']), delayMs: z.null() }),
])

export const NodePingBatchDtoSchema = z.strictObject({
  results: z.array(NodePingResultDtoSchema).min(1).max(MAX_NODES),
}).refine(({ results }) => distinctIds(results.map(({ nodeId }) => nodeId)))

// Transport envelopes are used only by the fixed progress IPC pair, not ManagerApi callers.
export const PingNodesProgressRequestSchema = z.strictObject({
  requestId: UUIDSchema,
  request: PingNodesRequestSchema,
})
export const PingNodesProgressEventSchema = z.strictObject({
  requestId: UUIDSchema,
  result: NodePingResultDtoSchema,
})

export type PingNodesProgressEvent = z.infer<typeof PingNodesProgressEventSchema>
export type PingNodesRequest = z.infer<typeof PingNodesRequestSchema>
export type NodePingResultDto = z.infer<typeof NodePingResultDtoSchema>
export type NodePingBatchDto = z.infer<typeof NodePingBatchDtoSchema>

export const BindingDraftSchema = z.strictObject({
  id: UUIDSchema.optional(),
  port: PortSchema,
  label: LabelSchema.optional(),
  description: BindingDescriptionSchema.trim().optional(),
  group: BindingGroupSchema.optional(),
  nodeId: UUIDSchema.nullable(),
}).refine(({ id, label }) => id !== undefined || label !== undefined)
export type BindingDraft = z.infer<typeof BindingDraftSchema>

export const StandaloneStatusSchema = z.strictObject({
  configured: z.boolean(),
  closeToTray: z.boolean(),
  phase: z.enum(['unconfigured', 'idle', 'starting', 'running', 'stopped', 'error']),
  ports: z.array(PortSchema).max(MAX_BINDINGS).refine((ports) => new Set(ports).size === ports.length),
  pendingChanges: z.boolean(),
  issue: z.enum([
    'empty', 'invalid', 'notFixed', 'invalidCore', 'coreChanged', 'occupied', 'launchFailed',
    'verifyFailed', 'stopFailed', 'exited', 'storage', 'tray', 'busy', 'cancelled',
  ]).nullable(),
})

export const StandaloneCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.enum(['chooseCore', 'restart']), expectedRevision: RevisionSchema }),
  z.strictObject({ action: z.literal('stop') }),
  z.strictObject({ action: z.literal('forgetCore') }),
  z.strictObject({ action: z.literal('setTray'), enabled: z.boolean() }),
])

export type StandaloneStatus = z.infer<typeof StandaloneStatusSchema>
export type StandaloneCommand = z.infer<typeof StandaloneCommandSchema>

const FinalBindingApplyDtoSchema = z.strictObject({
  outcome: z.enum(['applied', 'unconfigured', 'stopped', 'failed']),
  issue: StandaloneStatusSchema.shape.issue,
})
export const BindingApplyDtoSchema = z.discriminatedUnion('outcome', [
  FinalBindingApplyDtoSchema,
  z.strictObject({ outcome: z.literal('pending'), issue: z.null() }),
])
export const BindingMutationDtoSchema = ManagerStateDtoSchema.safeExtend({
  bindingApply: BindingApplyDtoSchema.optional(),
}).refine((state) => !Object.hasOwn(state, 'bindingApply') || state.bindingApply !== undefined)
export type BindingApplyDto = z.infer<typeof BindingApplyDtoSchema>
export type BindingMutationDto = z.infer<typeof BindingMutationDtoSchema>

const BindingMovePositionSchema = z.enum(['before', 'after'])
export type BindingMovePosition = z.infer<typeof BindingMovePositionSchema>

const revisionFields = { expectedRevision: RevisionSchema }
const bindingRevisionFields = { ...revisionFields, deferApply: z.literal(true).optional() }
const NonemptyBindingGroupSchema = BindingGroupSchema.refine((group) => group.length > 0)
const SaveSubscriptionRequestSchema = z.strictObject({
  ...revisionFields,
  id: UUIDSchema.optional(),
  subscriptionName: SubscriptionNameSchema.optional(),
  url: SubscriptionUrlSchema.optional(),
  autoUpdateMinutes: SubscriptionAutoUpdateMinutesSchema.optional(),
}).refine(({ id, url }) => id !== undefined || url !== undefined)

export const ManagerApiSchemas = {
  getState: { request: EmptyRequestSchema, response: SafeResultSchema(ManagerStateDtoSchema) },
  getStandalone: { request: EmptyRequestSchema, response: SafeResultSchema(StandaloneStatusSchema) },
  manageStandalone: { request: StandaloneCommandSchema, response: SafeResultSchema(StandaloneStatusSchema) },
  saveBinding: { request: z.strictObject({ ...bindingRevisionFields, binding: BindingDraftSchema }), response: SafeResultSchema(BindingMutationDtoSchema) },
  selectNode: { request: z.strictObject({ ...bindingRevisionFields, bindingId: UUIDSchema, nodeId: UUIDSchema.nullable() }), response: SafeResultSchema(BindingMutationDtoSchema) },
  deleteBinding: { request: z.strictObject({ ...bindingRevisionFields, bindingId: UUIDSchema }), response: SafeResultSchema(BindingMutationDtoSchema) },
  waitBindingApply: { request: z.strictObject(revisionFields), response: SafeResultSchema(FinalBindingApplyDtoSchema) },
  renameBindingGroup: {
    request: z.strictObject({ ...revisionFields, from: NonemptyBindingGroupSchema, to: NonemptyBindingGroupSchema }),
    response: SafeResultSchema(ManagerStateDtoSchema),
  },
  setPingUrl: { request: z.strictObject({ ...revisionFields, url: PingUrlSchema }), response: SafeResultSchema(ManagerStateDtoSchema) },
  moveBinding: { request: z.strictObject({ ...revisionFields, bindingId: UUIDSchema, anchorId: UUIDSchema, position: BindingMovePositionSchema }), response: SafeResultSchema(ManagerStateDtoSchema) },
  pingNodes: { request: PingNodesRequestSchema, response: SafeResultSchema(NodePingBatchDtoSchema) },
  saveSubscription: { request: SaveSubscriptionRequestSchema, response: SafeResultSchema(ManagerStateDtoSchema) },
  deleteSubscription: { request: z.strictObject({ ...revisionFields, id: UUIDSchema }), response: SafeResultSchema(ManagerStateDtoSchema) },
  updateSubscriptions: { request: z.strictObject({ ...revisionFields, id: UUIDSchema.optional() }), response: SafeResultSchema(SubscriptionUpdateDtoSchema) },
  setSubscriptionRoute: { request: z.strictObject({ ...revisionFields, route: SubscriptionRouteSchema }), response: SafeResultSchema(ManagerStateDtoSchema) },
} as const

export type SaveSubscriptionRequest = z.infer<typeof ManagerApiSchemas.saveSubscription.request>
export type DeleteSubscriptionRequest = z.infer<typeof ManagerApiSchemas.deleteSubscription.request>
export type UpdateSubscriptionsRequest = z.infer<typeof ManagerApiSchemas.updateSubscriptions.request>
export type SetSubscriptionRouteRequest = z.infer<typeof ManagerApiSchemas.setSubscriptionRoute.request>

export interface ManagerApi {
  getState(): Promise<ApiResult<ManagerStateDto>>
  getStandalone(): Promise<ApiResult<StandaloneStatus>>
  manageStandalone(request: StandaloneCommand): Promise<ApiResult<StandaloneStatus>>
  saveBinding(request: z.infer<typeof ManagerApiSchemas.saveBinding.request>): Promise<ApiResult<BindingMutationDto>>
  selectNode(request: z.infer<typeof ManagerApiSchemas.selectNode.request>): Promise<ApiResult<BindingMutationDto>>
  deleteBinding(request: z.infer<typeof ManagerApiSchemas.deleteBinding.request>): Promise<ApiResult<BindingMutationDto>>
  waitBindingApply(request: z.infer<typeof ManagerApiSchemas.waitBindingApply.request>): Promise<ApiResult<BindingApplyDto>>
  renameBindingGroup(request: z.infer<typeof ManagerApiSchemas.renameBindingGroup.request>): Promise<ApiResult<ManagerStateDto>>
  setPingUrl(request: z.infer<typeof ManagerApiSchemas.setPingUrl.request>): Promise<ApiResult<ManagerStateDto>>
  moveBinding(request: z.infer<typeof ManagerApiSchemas.moveBinding.request>): Promise<ApiResult<ManagerStateDto>>
  pingNodes(request: PingNodesRequest, onResult?: (result: NodePingResultDto) => void): Promise<ApiResult<NodePingBatchDto>>
  saveSubscription(request: SaveSubscriptionRequest): Promise<ApiResult<ManagerStateDto>>
  deleteSubscription(request: DeleteSubscriptionRequest): Promise<ApiResult<ManagerStateDto>>
  updateSubscriptions(request: UpdateSubscriptionsRequest): Promise<ApiResult<SubscriptionUpdateDto>>
  setSubscriptionRoute(request: SetSubscriptionRouteRequest): Promise<ApiResult<ManagerStateDto>>
}
