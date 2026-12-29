import { describe, expect, it } from 'vitest'
import {
  BindingGroupSchema, ManagerApiSchemas, ManagerStateDtoSchema, SafeErrorSchema, StandaloneCommandSchema,
  StandaloneStatusSchema, SubscriptionRouteSchema, safeError, type ManagerStateDto,
} from '../../../src/shared/contracts.js'
import { IPC_CHANNELS } from '../../../src/shared/ipc-channels.js'
import { DEFAULT_PING_URL, PING_PRESETS, PingUrlSchema } from '../../../src/shared/ping-target.js'
import { AppStateSchema, createInitialAppState } from '../../../src/shared/state.js'

const sourceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const nodeId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const bindingId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const url = 'https://subscriptions.example.invalid/list?token=synthetic-value'
const source = { id: sourceId, subscriptionName: '示例订阅', lastReadAt: '2026-01-02T03:04:05.000Z', nodeCount: 1 }
const node = {
  id: nodeId, sourceId, name: '北区 A-02', protocol: 'ss', sourceStatus: 'present',
  materializationStatus: 'supported', boundPortCount: 1,
} as const
const binding = {
  id: bindingId, port: 4001, label: '示例', nodeId,
  draftTarget: { nodeId, nodeName: node.name, sourceName: source.subscriptionName },
}
const state: ManagerStateDto = { revision: 1, sources: [source], nodes: [node], portBindings: [binding] }

const success = <T>(value: T) => ({ ok: true, value })

describe('shared independent contracts', () => {
  it('whitelists exactly fifteen methods and their corresponding channels', () => {
    const expected = {
      getState: 'manager:get-state', getStandalone: 'manager:get-standalone', manageStandalone: 'manager:manage-standalone',
      saveBinding: 'manager:save-binding', selectNode: 'manager:select-node', deleteBinding: 'manager:delete-binding', moveBinding: 'manager:move-binding',
      pingNodes: 'manager:ping-nodes', saveSubscription: 'manager:save-subscription',
      deleteSubscription: 'manager:delete-subscription', updateSubscriptions: 'manager:update-subscriptions',
      setSubscriptionRoute: 'manager:set-subscription-route', renameBindingGroup: 'manager:rename-binding-group',
      setPingUrl: 'manager:set-ping-url', waitBindingApply: 'manager:wait-binding-apply',
    }
    expect(IPC_CHANNELS).toEqual(expected)
    expect(Object.keys(ManagerApiSchemas).sort()).toEqual(Object.keys(expected).sort())
  })

  it('keeps strict no-argument queries and exact binding draft requests', () => {
    expect(ManagerApiSchemas.getState.request.parse({})).toEqual({})
    for (const invalid of [{ path: 'C:/synthetic' }, null, undefined, []]) {
      expect(ManagerApiSchemas.getState.request.safeParse(invalid).success).toBe(false)
    }
    const { saveBinding, selectNode, deleteBinding } = ManagerApiSchemas
    expect(saveBinding.request.safeParse({ expectedRevision: 1, binding: { port: 65535, label: '', nodeId: null } }).success).toBe(true)
    for (const invalid of [{ port: 0 }, { port: 65536 }, { nodeId: 'invalid' }, { confirmed: true }]) {
      expect(saveBinding.request.safeParse({ expectedRevision: 1, binding: { port: 4000, label: '', nodeId: null, ...invalid } }).success).toBe(false)
    }
    expect(selectNode.request.safeParse({ expectedRevision: 1, bindingId, nodeId }).success).toBe(true)
    expect(selectNode.request.safeParse({ expectedRevision: 1, bindingId, nodeId, port: 4000 }).success).toBe(false)
    expect(deleteBinding.request.safeParse({ expectedRevision: 1, bindingId }).success).toBe(true)
    expect(deleteBinding.request.safeParse({ expectedRevision: 1, id: bindingId }).success).toBe(false)
  })

  it('allows deferral only for writes and accepts only final apply results from wait', () => {
    const request = { expectedRevision: 1 }
    const pending = { outcome: 'pending', issue: null }
    const final = { outcome: 'applied', issue: null }
    const { saveBinding, selectNode, deleteBinding, waitBindingApply } = ManagerApiSchemas
    const writes = [
      [saveBinding, { ...request, binding: { port: 4001, label: '', nodeId: null } }],
      [selectNode, { ...request, bindingId, nodeId }],
      [deleteBinding, { ...request, bindingId }],
    ] as const
    for (const [contract, write] of writes) {
      expect(contract.request.parse(write)).toStrictEqual(write)
      expect(contract.request.parse({ ...write, deferApply: true })).toStrictEqual({ ...write, deferApply: true })
      expect(contract.request.safeParse({ ...write, deferApply: false }).success).toBe(false)
      expect(contract.response.parse(success({ ...state, bindingApply: pending }))).toStrictEqual(success({ ...state, bindingApply: pending }))
      expect(contract.response.safeParse(success({ ...state, bindingApply: { ...pending, issue: 'busy' } })).success).toBe(false)
    }
    expect(waitBindingApply.request.parse(request)).toStrictEqual(request)
    expect(waitBindingApply.request.safeParse({ ...request, deferApply: true }).success).toBe(false)
    expect(waitBindingApply.response.parse(success(final))).toStrictEqual(success(final))
    expect(waitBindingApply.response.safeParse(success(pending)).success).toBe(false)
    expect(waitBindingApply.response.safeParse(success({ ...final, revision: 1 })).success).toBe(false)
  })

  it('uses the existing group schema for both names and rejects empty rename requests', () => {
    const { request } = ManagerApiSchemas.renameBindingGroup
    const rename = { expectedRevision: 1, from: '全部', to: ' 日常 / 工作 ' }
    expect(request.parse(rename)).toStrictEqual({ ...rename, to: '日常 / 工作' })
    for (const invalid of [{ ...rename, from: '' }, { ...rename, to: '   ' }, { ...rename, to: './private' }, { ...rename, bindingId }]) {
      expect(request.safeParse(invalid).success).toBe(false)
    }
  })

  it('keeps optional Ping target fields strict in requests, v2 state and public responses', () => {
    const v2 = createInitialAppState()
    const { request, response } = ManagerApiSchemas.setPingUrl
    const target = { pingUrl: DEFAULT_PING_URL, pingTargetId: sourceId }
    expect(PING_PRESETS.map(({ url }) => url)).toStrictEqual([DEFAULT_PING_URL, 'https://cp.cloudflare.com/generate_204'])
    expect(AppStateSchema.parse(v2)).toStrictEqual(v2)
    expect(AppStateSchema.parse({ ...v2, ...target })).toStrictEqual({ ...v2, ...target })
    expect(response.parse(success({ ...state, ...target }))).toStrictEqual(success({ ...state, ...target }))
    expect(request.parse({ expectedRevision: 1, url: target.pingUrl })).toStrictEqual({ expectedRevision: 1, url: target.pingUrl })
    expect(request.safeParse({ expectedRevision: 1, url: target.pingUrl, pingTargetId: sourceId }).success).toBe(false)
    for (const invalid of [
      { pingUrl: undefined }, { pingTargetId: undefined }, { pingTargetId: 'bad' },
      { pingUrl: url }, { pingUrl: 'https://localhost/' }, { pingUrl: null }, { resolvedAddress: '8.8.8.8' },
    ]) {
      expect(AppStateSchema.safeParse({ ...v2, ...invalid }).success).toBe(false)
      expect(response.safeParse(success({ ...state, ...invalid })).success).toBe(false)
    }
    for (const invalid of [
      url, 'http://probe.example.net/', 'https://probe.example.net:444/', 'https://probe.example.net:/',
      'https://user@probe.example.net/', 'https://probe.example.net/?', 'https://probe.example.net/#',
      'https://probe.example.net/a%0d', 'https://probe.example.net/%E2%80%AE',
      'https://localhost/', 'https://probe.home.arpa/', 'https://probe.internal/', 'https://127.1/',
      'https://0x7f000001/', 'https://192.168.0.1/', 'https://100.64.0.1/', 'https://[::1]/',
      'https://[::ffff:127.0.0.1]/', 'https://[fd00::1]/', 'https://[fe80::1]/', 'https://[2001:db8::1]/',
      'https://probe.example.net/' + 'a'.repeat(2048),
    ]) expect(PingUrlSchema.safeParse(invalid).success, invalid).toBe(false)
    for (const valid of [DEFAULT_PING_URL, 'https://probe.example.net:443/a%20b', 'https://8.8.8.8/', 'https://[2606:4700::1111]/']) {
      expect(PingUrlSchema.parse(valid)).toBe(valid)
    }
  })

  it('carries optional total time only with a successful probe', () => {
    const { response } = ManagerApiSchemas.pingNodes
    const row = { nodeId, status: 'ok', delayMs: 42 }
    const result = (entry: unknown) => success({ results: [entry] })
    for (const valid of [row, { ...row, totalMs: 42 }, { ...row, totalMs: 100 }]) {
      expect(response.parse(result(valid))).toStrictEqual(result(valid))
    }
    for (const invalid of [
      { ...row, totalMs: 41 }, { ...row, totalMs: undefined }, { ...row, totalMs: Infinity },
      { nodeId, status: 'timeout', delayMs: null, totalMs: 100 },
    ]) expect(response.safeParse(result(invalid)).success).toBe(false)
  })

  it('accepts bounded optional descriptions and redacts sensitive public values', () => {
    const schema = ManagerApiSchemas.saveBinding.request
    const draft = { id: bindingId, port: 4001, nodeId: null }
    const request = (input: unknown) => ({ expectedRevision: 1, binding: input })
    const dto = (description: unknown) => ({ ...state, portBindings: [{ ...binding, description }] })
    expect(schema.parse(request(draft))).toStrictEqual(request(draft))
    for (const [input, expected] of [['  日常  联络  ', '日常  联络'], ['  ', ''], ['字'.repeat(1024), '字'.repeat(1024)]]) {
      expect(schema.parse(request({ ...draft, description: input }))).toStrictEqual(request({ ...draft, description: expected }))
    }
    for (const invalid of [null, 1, '字'.repeat(1025)]) {
      expect(schema.safeParse(request({ ...draft, description: invalid })).success).toBe(false)
      expect(ManagerStateDtoSchema.safeParse(dto(invalid)).success).toBe(false)
    }
    const safe = dto('  工作  /  日常  ')
    expect(ManagerStateDtoSchema.parse(safe)).toStrictEqual(safe)
    for (const sensitive of [
      url, 'C:/synthetic/private', 'password=synthetic-value', '工作 / 日常：/synthetic/private',
      '工作 / 日常 ./synthetic', '工作 / ~synthetic/private', '工作 / C:synthetic',
      '工作 / token=synthetic-value', '工作\t / 日常', '工作 / 日常\n备用', '工作 / 日常\u202e',
    ]) {
      expect(ManagerStateDtoSchema.parse(dto(sensitive))).toStrictEqual(dto('描述内容已隐藏'))
    }
  })

  it('strictly validates relative move requests and limits apply metadata to binding mutations', () => {
    const move = ManagerApiSchemas.moveBinding
    const request = { expectedRevision: 1, bindingId, anchorId: sourceId, position: 'before' }
    expect(move.request.parse(request)).toStrictEqual(request)
    expect(move.request.safeParse({ ...request, position: 'after' }).success).toBe(true)
    for (const invalid of [
      { ...request, expectedRevision: -1 }, { ...request, anchorId: null }, { ...request, bindingId: 'bad' },
      { ...request, position: 'middle' }, { ...request, order: [bindingId] },
    ]) expect(move.request.safeParse(invalid).success).toBe(false)
    const outcomes = ['applied', 'unconfigured', 'stopped', 'failed'] as const
    for (const action of ['saveBinding', 'selectNode', 'deleteBinding'] as const) {
      const { response } = ManagerApiSchemas[action]
      expect(response.parse(success(state))).toStrictEqual(success(state))
      for (const outcome of outcomes) {
        const output = success({ ...state, bindingApply: { outcome, issue: outcome === 'failed' ? 'verifyFailed' : null } })
        expect(response.parse(output)).toStrictEqual(output)
        expect(move.response.safeParse(output).success).toBe(false)
        expect(ManagerApiSchemas.getState.response.safeParse(output).success).toBe(false)
      }
      for (const invalid of [
        undefined, null, { outcome: 'applied' }, { outcome: 'unknown', issue: null },
        { outcome: 'failed', issue: url }, { outcome: 'failed', issue: 'verifyFailed', detail: url },
      ]) expect(response.safeParse(success({ ...state, bindingApply: invalid })).success).toBe(false)
    }
  })

  it('validates and normalizes port groups consistently in requests, v2 state, and DTOs', () => {
    const request = ManagerApiSchemas.saveBinding.request
    const save = (group: string) => ({ expectedRevision: 1, binding: { id: bindingId, port: 4000, nodeId: null, group } })
    const dto = (group: string) => ({ ...state, portBindings: [{ ...binding, group }] })
    const persisted = (group: string) => ({
      ...createInitialAppState(),
      portBindings: [{ id: bindingId, port: 4000, label: '', nodeId: null, group }],
    })

    for (const [input, expected] of [
      [' 工作 / 日常 ', '工作 / 日常'], [' Team  A ', 'Team  A'], ['class', 'class'], [' ', ''],
      [' （工作）  /  日常：备用 ', '（工作）  /  日常：备用'], ['工作/日常', '工作/日常'],
      [' 工作～常用  +  备用 ', '工作～常用  +  备用'],
    ] as const) {
      const parsed = BindingGroupSchema.parse(input)
      expect(parsed).toBe(expected)
      expect(BindingGroupSchema.parse(parsed)).toBe(parsed)

      const parsedRequest = request.parse(save(input))
      expect(parsedRequest).toStrictEqual(save(expected))
      expect(request.parse(parsedRequest)).toStrictEqual(parsedRequest)

      const parsedState = AppStateSchema.parse(persisted(input))
      expect(parsedState).toStrictEqual(persisted(expected))
      expect(AppStateSchema.parse(parsedState)).toStrictEqual(parsedState)

      const parsedDto = ManagerStateDtoSchema.parse(dto(input))
      expect(parsedDto).toStrictEqual(dto(expected))
      expect(ManagerStateDtoSchema.parse(parsedDto)).toStrictEqual(parsedDto)
    }

    for (const invalid of [
      'https://example.invalid/a', 'C:/private', '\\\\server\\share', ' /leading',
      './private/config', '~/.ssh/config', ' ../private/config',
      ' .\\private\\config', ' ..\\private\\config', ' ~\\.ssh\\config',
      '路径：~/.ssh/config', '（./private/config）', '路径、../private/config', '路径。/private/config',
      '路径：~\\.ssh\\config', '【.\\private\\config】', '路径—..\\private\\config', '路径；\\private\\config',
      '路径～~/.ssh/config', '路径～/private/config', '路径＋\\private\\config',
      '路径~/.ssh/config', '路径./private/config', '路径..\\private\\config',
      'project/../config', 'project\\..\\config', 'Team / ./private', 'Team / .. / private', 'Team / /private',
      '工作 / 路径：/private',
      'A\n / B', '\tTeam', 'Team\u202e', 'token=secret', 'Bearer secret', 'authorization: value',
      'password=secret', 'line\nbreak', 'x'.repeat(129), ' '.repeat(128) + 'x',
    ]) {
      expect(BindingGroupSchema.safeParse(invalid).success).toBe(false)
      expect(request.safeParse(save(invalid)).success).toBe(false)
      expect(AppStateSchema.safeParse(persisted(invalid)).success).toBe(false)
      expect(ManagerStateDtoSchema.safeParse(dto(invalid)).success).toBe(false)
    }
  })

  it('requires a valid HTTPS URL on new subscriptions, but not on rename or update', () => {
    const create = { expectedRevision: 0, subscriptionName: '示例订阅' }
    const { saveSubscription, updateSubscriptions, deleteSubscription } = ManagerApiSchemas
    for (const valid of [{ ...create, url }, { ...create, id: sourceId }, { ...create, id: sourceId, url }]) {
      expect(saveSubscription.request.parse(valid)).toEqual(valid)
    }
    for (const invalid of [create, { ...create, id: 'invalid', url }, { ...create, url, path: 'synthetic' },
      { ...create, url, subscriptionName: '   ' }, { ...create, url, subscriptionName: '名'.repeat(129) }]) {
      expect(saveSubscription.request.safeParse(invalid).success).toBe(false)
    }
    for (const invalid of ['', null, 'http://example.invalid/', 'https:/example.invalid/', 'https:///example.invalid/',
      'https://@example.invalid/', 'https://user:pass@example.invalid/', 'https://example.invalid/#fragment',
      'https://example.invalid/\na', 'https://example.invalid\\path', `https://example.invalid/${'a'.repeat(8192)}`]) {
      expect(saveSubscription.request.safeParse({ ...create, url: invalid }).success).toBe(false)
    }
    expect(updateSubscriptions.request.parse({ expectedRevision: 1 })).toEqual({ expectedRevision: 1 })
    expect(updateSubscriptions.request.parse({ expectedRevision: 1, id: sourceId })).toEqual({ expectedRevision: 1, id: sourceId })
    expect(updateSubscriptions.request.safeParse({ expectedRevision: 1, url }).success).toBe(false)
    expect(deleteSubscription.request.safeParse({ expectedRevision: 1, id: sourceId }).success).toBe(true)
    expect(deleteSubscription.request.safeParse({ expectedRevision: 1 }).success).toBe(false)
    expect(deleteSubscription.request.safeParse({ expectedRevision: -1, id: sourceId }).success).toBe(false)
  })

  it('accepts only exact revision-bound subscription routes and preserves legacy DTOs', () => {
    const { request, response } = ManagerApiSchemas.setSubscriptionRoute
    for (const route of [
      { mode: 'direct' }, { mode: 'node', nodeId },
      { mode: 'local', protocol: 'http', port: 1 }, { mode: 'local', protocol: 'socks5', port: 65_535 },
    ]) {
      expect(SubscriptionRouteSchema.parse(route)).toStrictEqual(route)
      expect(request.parse({ expectedRevision: 1, route })).toStrictEqual({ expectedRevision: 1, route })
      const output = success({ ...state, subscriptionRoute: route })
      expect(response.parse(output)).toStrictEqual(output)
    }
    const local = { mode: 'local', protocol: 'http', port: 4001 }
    for (const route of [
      null, undefined, {}, { mode: 'auto' }, { mode: 'direct', nodeId }, { mode: 'node' },
      { mode: 'node', nodeId: 'not-a-uuid' }, { mode: 'node', nodeId, url },
      ...[0, 65_536, 1.5, '4001'].map((port) => ({ ...local, port })),
      { ...local, protocol: 'https' }, { ...local, host: '127.0.0.1' },
      { ...local, username: 'synthetic' }, { ...local, password: 'synthetic' },
    ]) {
      expect(request.safeParse({ expectedRevision: 1, route }).success).toBe(false)
      expect(response.safeParse(success({ ...state, subscriptionRoute: route })).success).toBe(false)
    }
    const direct = { mode: 'direct' }
    for (const invalid of [
      { route: direct }, { expectedRevision: -1, route: direct }, { expectedRevision: 1.5, route: direct },
      { expectedRevision: 1, route: direct, url }, { expectedRevision: 1 },
    ]) expect(request.safeParse(invalid).success).toBe(false)
    expect(response.parse(success(state))).toStrictEqual(success(state))
  })

  it('retains route error codes but emits only fixed messages', () => {
    const { response } = ManagerApiSchemas.setSubscriptionRoute
    for (const [code, guidance] of [['SUBSCRIPTION_PROXY', '检查代理'], ['SUBSCRIPTION_NODE', '重新选择节点']] as const) {
      const error = safeError(code, 'subscription', url, true)
      const failure = { ok: false, error }
      expect(error.safeMessage).toContain(guidance)
      expect(error.safeMessage).toContain('未回退到直连')
      expect(error.safeMessage).not.toContain(url)
      expect(response.parse(failure)).toStrictEqual(failure)
      expect(response.safeParse({ ...failure, error: { ...error, safeMessage: url } }).success).toBe(false)
    }
  })

  it('accepts a link-only add and revision-bound edits with a bounded optional update interval', () => {
    const schema = ManagerApiSchemas.saveSubscription.request
    const create = { expectedRevision: 1, url }
    const edit = { expectedRevision: 1, id: sourceId }
    for (const valid of [create, edit, { ...edit, url }, { ...edit, autoUpdateMinutes: 0 },
      { ...create, autoUpdateMinutes: 15 }, { ...edit, autoUpdateMinutes: 10_080 }]) {
      expect(schema.parse(valid)).toStrictEqual(valid)
    }
    for (const invalid of [
      { expectedRevision: 1 }, { expectedRevision: 1, autoUpdateMinutes: 15 }, { ...edit, id: 'invalid', url }, { ...edit, url: null },
      { ...edit, subscriptionName: '' }, { ...edit, subscriptionName: '   ' }, { ...edit, subscriptionName: null },
      { ...edit, subscriptionName: 1 }, { ...edit, subscriptionName: '名'.repeat(129) }, { ...edit, extra: true },
      { ...create, subscriptionName: ' ' }, { ...create, usage: { total: 1 } }, { ...edit, skippedCount: 1 },
      ...[-1, 1, 14, 15.5, 10_081, Infinity, NaN, '15', null, false].map((autoUpdateMinutes) => ({ ...edit, autoUpdateMinutes })),
    ]) expect(schema.safeParse(invalid).success).toBe(false)
  })

  it('allows omitting the label only on a strict binding edit and accepts an explicit clear', () => {
    const schema = ManagerApiSchemas.saveBinding.request
    const edit = { id: bindingId, port: 4000, nodeId: null }
    const request = (binding: unknown) => ({ expectedRevision: 1, binding })
    expect(schema.parse(request(edit))).toStrictEqual(request(edit))
    expect(schema.parse(request({ ...edit, label: '' }))).toStrictEqual(request({ ...edit, label: '' }))
    expect(schema.parse(request({ port: edit.port, nodeId: null, label: '' }))).toStrictEqual(request({ port: edit.port, nodeId: null, label: '' }))
    for (const invalid of [
      { port: edit.port, nodeId: null }, { ...edit, id: 'invalid' }, { ...edit, label: null },
      { ...edit, label: 1 }, { ...edit, label: '字'.repeat(257) }, { ...edit, extra: true },
      { id: bindingId, nodeId: null }, { id: bindingId, port: edit.port },
    ]) expect(schema.safeParse(request(invalid)).success).toBe(false)
  })

  it('accepts only exact renderer DTO fields at every level', () => {
    expect(ManagerStateDtoSchema.parse(state)).toEqual(state)
    expect(ManagerStateDtoSchema.parse({ revision: 0, sources: [], nodes: [], portBindings: [] })).toEqual({
      revision: 0, sources: [], nodes: [], portBindings: [],
    })
    for (const invalid of [
      { ...state, settings: { token: 'synthetic' } }, { ...state, latestOperationId: null },
      { ...state, sources: [{ ...source, url }] }, { ...state, sources: [{ ...source, lastReadAt: null }] },
      { ...state, nodes: [{ ...node, rawMapping: { 'private-key': 'synthetic' } }] },
      { ...state, nodes: [{ ...node, server: 'synthetic' }] },
      { ...state, nodes: [{ ...node, sourceStatus: 'unverified' }] },
      { ...state, nodes: [{ ...node, materializationStatus: 'unverified' }] },
      { ...state, portBindings: [{ ...binding, appliedTarget: null }] },
      { ...state, portBindings: [{ ...binding, draftTarget: { ...binding.draftTarget, path: 'synthetic' } }] },
    ]) expect(ManagerStateDtoSchema.safeParse(invalid).success).toBe(false)
  })

  it('exposes only optional numeric usage, skip and interval fields on source DTOs', () => {
    const dto = (metadata: Record<string, unknown>) => ({ ...state, sources: [{ ...source, ...metadata }] })
    const valid = dto({ skippedCount: 2, usage: { upload: 0, download: 8, total: Number.MAX_SAFE_INTEGER, expire: 1_800_000_000 }, autoUpdateMinutes: 0 })
    expect(ManagerStateDtoSchema.parse(valid)).toStrictEqual(valid)
    for (const metadata of [
      { skippedCount: -1 }, { skippedCount: 1.5 }, { skippedCount: 5001 }, { skippedCount: undefined },
      { usage: {} }, { usage: null }, { usage: undefined }, { usage: { total: '8' } }, { usage: { total: NaN } },
      { usage: { total: Number.MAX_SAFE_INTEGER + 1 } }, { usage: { upload: -1 } }, { usage: { download: 0.5 } },
      { usage: { expire: 1, total: undefined } }, { usage: { expire: 1, header: url } }, { providerUrls: [url] },
      { autoUpdateMinutes: 14 }, { autoUpdateMinutes: 10_081 }, { autoUpdateMinutes: undefined },
    ]) expect(ManagerStateDtoSchema.safeParse(dto(metadata)).success).toBe(false)
  })

  it('redacts obvious URLs, paths and credentials even when supplied as display values', () => {
    const unsafe = {
      ...state, sources: [{ ...source, subscriptionName: url }],
      nodes: [{ ...node, name: 'authorization: synthetic-value', protocol: 'f'.repeat(64) }],
      portBindings: [{ ...binding, label: 'C:/synthetic/path', draftTarget: {
        ...binding.draftTarget, nodeName: 'bearer synthetic-value', sourceName: 'password=synthetic-value',
      } }],
    }
    expect(ManagerStateDtoSchema.parse(unsafe)).toEqual({
      ...state, sources: [{ ...source, subscriptionName: '订阅名称已隐藏' }],
      nodes: [{ ...node, name: '节点名称已隐藏', protocol: null }],
      portBindings: [{ ...binding, label: '标签内容已隐藏', draftTarget: {
        ...binding.draftTarget, nodeName: '节点名称已隐藏', sourceName: '订阅名称已隐藏',
      } }],
    })
  })

  it('returns only fixed subscription rejection messages for the expanded error set', () => {
    for (const [code, message] of [
      ['SUBSCRIPTION_FORMAT', '无法识别订阅格式。请使用 Clash/Mihomo 配置或受支持的节点链接列表。'],
      ['SUBSCRIPTION_EMPTY', '订阅没有可识别的节点。'],
      ['SUBSCRIPTION_HTML', '链接返回的是网页，不是订阅，请检查订阅链接。'],
      ['SUBSCRIPTION_PROVIDER', '订阅包含不支持或不安全的远程节点源，未更新。'],
      ['SUBSCRIPTION_PARTIAL', '部分节点无法导入，且无法确认绑定的出口不受影响；已保留原订阅和端口绑定。'],
      ['SUBSCRIPTION_AUTH', '订阅访问被拒绝，请检查链接是否有效或已过期。'],
    ] as const) {
      const error = safeError(code, 'subscription', url)
      expect(SafeErrorSchema.parse(error)).toStrictEqual({ code, stage: 'subscription', retryable: false, safeMessage: message })
      expect(SafeErrorSchema.safeParse({ ...error, safeMessage: url }).success).toBe(false)
    }
  })

  it('requires one non-contradictory status per updated source and only safe errors', () => {
    const schema = ManagerApiSchemas.updateSubscriptions.response
    const error = safeError('SUBSCRIPTION_FETCH', 'subscription', 'synthetic error', true)
    const first = { id: sourceId, ok: true, error: null }
    const second = { id: bindingId, ok: false, error }
    expect(schema.parse(success({ state, results: [first, second] }))).toEqual(success({ state, results: [first, second] }))
    for (const results of [
      [{ ...first, error }], [{ ...second, error: null }], [{ ...first, rawResponse: 'synthetic' }],
      [{ ...second, error: { ...error, safeMessage: url } }], [first, { ...first, id: sourceId.toUpperCase() }],
    ]) expect(schema.safeParse(success({ state, results })).success).toBe(false)
  })

  it('accepts only five strict standalone commands and no execution authority', () => {
    for (const command of [
      { action: 'chooseCore', expectedRevision: 0 }, { action: 'restart', expectedRevision: 8 },
      { action: 'stop' }, { action: 'forgetCore' }, { action: 'setTray', enabled: false }, { action: 'setTray', enabled: true },
    ]) expect(StandaloneCommandSchema.parse(command)).toEqual(command)
    for (const invalid of [
      { action: 'chooseCore' }, { action: 'restart', expectedRevision: -1 }, { action: 'restart', expectedRevision: 1.5 },
      { action: 'chooseCore', expectedRevision: 0, path: 'C:/synthetic.exe' },
      { action: 'restart', expectedRevision: 0, confirmed: true, config: 'synthetic' },
      { action: 'stop', expectedRevision: 0 }, { action: 'forgetCore', path: 'C:/synthetic.exe' },
      { action: 'setTray', enabled: 1 }, { action: 'setTray' }, { action: 'launch', expectedRevision: 0 },
    ]) expect(StandaloneCommandSchema.safeParse(invalid).success).toBe(false)
  })

  it('keeps standalone status exact with bounded, distinct listening ports and enum issues', () => {
    const status = { configured: true, closeToTray: false, phase: 'running', ports: [1, 65_535], pendingChanges: true, issue: null }
    expect(StandaloneStatusSchema.parse(status)).toEqual(status)
    expect(StandaloneStatusSchema.safeParse({ ...status, ports: Array.from({ length: 512 }, (_, i) => i + 1) }).success).toBe(true)
    for (const invalid of [
      { ...status, ports: [1, 1] }, { ...status, ports: [0] }, { ...status, ports: [65_536] }, { ...status, ports: [1.5] },
      { ...status, ports: Array.from({ length: 513 }, (_, i) => i + 1) }, { ...status, ports: ['123'] },
      { ...status, issue: 'C:/synthetic' }, { ...status, phase: 'applied' }, { ...status, corePath: 'C:/synthetic' },
      { ...status, fingerprint: 'synthetic' }, { ...status, pid: 123 },
    ]) expect(StandaloneStatusSchema.safeParse(invalid).success).toBe(false)
  })

  it('accepts 1–50000 distinct UUIDs in a strict revision-bound Ping request', () => {
    const schema = ManagerApiSchemas.pingNodes.request
    const request = { expectedRevision: 0, nodeIds: [nodeId] }
    expect(schema.parse(request)).toEqual(request)
    const nodeIds = Array.from({ length: 50_000 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    expect(schema.safeParse({ ...request, nodeIds }).success).toBe(true)
    for (const invalid of [
      { ...request, nodeIds: [...nodeIds, nodeId] }, { ...request, nodeIds: [] },
      { ...request, nodeIds: [nodeId, nodeId] }, { ...request, nodeIds: [nodeId, nodeId.toUpperCase()] },
      { ...request, nodeIds: ['not-a-uuid'] }, { ...request, nodeIds: [null] },
      { ...request, expectedRevision: 0.5 }, { ...request, expectedRevision: -1 }, { nodeIds: [nodeId] },
      { ...request, url }, { ...request, confirmed: true }, { ...request, scope: 'runtime' },
      { ...request, port: 4001 }, { ...request, controller: 'synthetic' }, { ...request, path: 'synthetic' },
    ]) expect(schema.safeParse(invalid).success).toBe(false)
  })

  it('accepts ordered mixed Ping results with positive integer ms or null and never a scope', () => {
    const schema = ManagerApiSchemas.pingNodes.response
    const valid = { nodeId, status: 'ok', delayMs: 65_535 }
    const statuses = ['timeout', 'failed', 'unverified', 'unavailable']
    const mixed = statuses.map((status, i) => ({ nodeId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, status, delayMs: null }))
    const reply = (results: unknown[]) => success({ results })
    expect(schema.parse(reply([mixed[0], valid, ...mixed.slice(1)]))).toEqual(reply([mixed[0], valid, ...mixed.slice(1)]))
    expect(schema.safeParse(reply([{ ...valid, delayMs: 1 }])).success).toBe(true)
    for (const invalid of [
      reply([]), reply([valid, { ...valid, nodeId: nodeId.toUpperCase() }]), reply([{ ...valid, nodeId: 'not-a-uuid' }]),
      reply([{ ...valid, rawName: 'synthetic' }]), reply([{ ...valid, status: 'not_loaded', delayMs: null }]),
      ...[null, 0, -1, 0.5, 65_536, NaN, Infinity, '1'].map((delayMs) => reply([{ ...valid, delayMs }])),
      ...[valid, ...mixed].flatMap((row) => [reply([{ ...row, scope: 'runtime' }]), reply([{ ...row, scope: undefined }])]),
      ...mixed.flatMap((row) => [reply([{ ...row, delayMs: 1 }]), reply([{ nodeId: row.nodeId, status: row.status }])]),
      success({ results: [valid], detail: 'synthetic' }),
    ]) expect(schema.safeParse(invalid).success).toBe(false)
  })

  it('constructs fixed Chinese messages and rejects unknown or mutated error responses', () => {
    const error = safeError('SOURCE_IN_USE', 'subscription', url, true)
    expect(error).toEqual({ code: 'SOURCE_IN_USE', stage: 'subscription', retryable: true, safeMessage: '还有端口绑定到此订阅，请先改绑或删除对应端口。' })
    expect(SafeErrorSchema.parse(error)).toEqual(error)
    for (const invalid of [
      { ...error, code: 'OUTSIDE_CONTRACT' }, { ...error, stage: 'unknown' }, { ...error, retryable: 'yes' },
      { ...error, safeMessage: url }, { ...error, safeMessage: '任意中文也不返回。' },
      { ...error, details: { [url]: 1 } }, { ...error, stack: 'synthetic' },
    ]) expect(SafeErrorSchema.safeParse(invalid).success).toBe(false)
  })
})
