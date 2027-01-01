import { Channel, invoke } from '@tauri-apps/api/core'
import { z } from 'zod'
import {
  ErrorCodeSchema,
  ErrorStageSchema,
  ManagerApiSchemas,
  MAX_SOURCES,
  NodePingResultDtoSchema,
  SafeResultSchema,
  StandaloneCommandSchema,
  StandaloneStatusSchema,
  UUIDSchema,
  safeError,
  type ApiResult,
  type ManagerApi,
} from '../../shared/contracts'

const faultSchema = z.strictObject({
  code: ErrorCodeSchema,
  stage: ErrorStageSchema,
  retryable: z.boolean(),
}).transform(({ code, stage, retryable }) => safeError(code, stage, '', retryable))

const replySchema = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), value: z.unknown() }),
  z.strictObject({ ok: z.literal(false), error: faultSchema }),
])

// The subscription update is the only success DTO that contains faults on the wire.
const subscriptionUpdateSchema = z.strictObject({
  state: z.unknown(),
  results: z.array(z.strictObject({
    id: UUIDSchema,
    ok: z.boolean(),
    error: faultSchema.nullable(),
  })).max(MAX_SOURCES),
})

const invalidRequest = (): ApiResult<never> => ({ ok: false, error: safeError('INVALID_REQUEST', 'validation', '') })
const invalidReply = (): ApiResult<never> => ({ ok: false, error: safeError('INTERNAL_ERROR', 'ipc', '') })

function hasUndefined(value: unknown): boolean {
  return value === undefined || (value !== null && typeof value === 'object' && Object.values(value).some(hasUndefined))
}

function parseRequest<I extends object>(schema: z.ZodType<I>, input: I): I | null {
  try {
    const result = schema.safeParse(input)
    // A present undefined would silently become an omitted field on the JSON wire.
    return result.success && !hasUndefined(result.data) ? result.data : null
  } catch { return null }
}

function parseReply<O>(schema: z.ZodType<ApiResult<O>>, raw: unknown, wireValue?: z.ZodType): ApiResult<O> {
  const reply = replySchema.parse(raw)
  if (reply.ok && wireValue) return schema.parse({ ok: true, value: wireValue.parse(reply.value) })
  return schema.parse(reply)
}

function command<I extends object, O>(
  name: string,
  schema: { request: z.ZodType<I>; response: z.ZodType<ApiResult<O>> },
  wireValue?: z.ZodType,
) {
  return async (input: I): Promise<ApiResult<O>> => {
    const request = parseRequest(schema.request, input)
    if (!request) return invalidRequest()
    try { return parseReply(schema.response, await invoke(name, { request }), wireValue) }
    catch { return invalidReply() }
  }
}

const schemas = ManagerApiSchemas
const getState = command('get_state', schemas.getState)
const standaloneResponse = SafeResultSchema(StandaloneStatusSchema.extend({ startHidden: z.boolean() }))
const standaloneRequest = z.discriminatedUnion('action', [
  ...StandaloneCommandSchema.options,
  z.strictObject({ action: z.literal('setStartHidden'), enabled: z.boolean() }),
])
const getStandalone = command('get_standalone', { request: schemas.getStandalone.request, response: standaloneResponse })
const manageStandalone = command('manage_standalone', { request: standaloneRequest, response: standaloneResponse })

const pingNodes: ManagerApi['pingNodes'] = async (input, onResult) => {
  const request = parseRequest(schemas.pingNodes.request, input)
  if (!request) return invalidRequest()

  try {
    const remaining = new Set(typeof onResult === 'function' ? request.nodeIds : [])
    const progress = new Channel<unknown>((raw) => {
      if (!onResult || !remaining.size) return
      try {
        const result = NodePingResultDtoSchema.safeParse(raw)
        if (!result.success || !remaining.delete(result.data.nodeId)) return
        void Promise.resolve(onResult(result.data)).catch(() => { /* Observer only. */ })
      } catch { /* Progress must not disrupt the command. */ }
    })

    let raw: unknown
    try { raw = await invoke('ping_nodes', { request, progress }) }
    finally {
      remaining.clear()
      progress.onmessage = () => {}
    }

    const reply = parseReply(schemas.pingNodes.response, raw)
    if (reply.ok) {
      const { results } = reply.value
      if (results.length !== request.nodeIds.length || results.some(({ nodeId }, index) => nodeId !== request.nodeIds[index])) {
        return invalidReply()
      }
    }
    return reply
  } catch { return invalidReply() }
}

export const tauriManagerApi = {
  getState: () => getState({}),
  getStandalone: () => getStandalone({}),
  manageStandalone,
  saveBinding: command('save_binding', schemas.saveBinding),
  selectNode: command('select_node', schemas.selectNode),
  deleteBinding: command('delete_binding', schemas.deleteBinding),
  waitBindingApply: command('wait_binding_apply', schemas.waitBindingApply),
  renameBindingGroup: command('rename_binding_group', schemas.renameBindingGroup),
  setPingUrl: command('set_ping_url', schemas.setPingUrl),
  moveBinding: command('move_binding', schemas.moveBinding),
  pingNodes,
  saveSubscription: command('save_subscription', schemas.saveSubscription),
  deleteSubscription: command('delete_subscription', schemas.deleteSubscription),
  updateSubscriptions: command('update_subscriptions', schemas.updateSubscriptions, subscriptionUpdateSchema),
  setSubscriptionRoute: command('set_subscription_route', schemas.setSubscriptionRoute),
} satisfies ManagerApi
