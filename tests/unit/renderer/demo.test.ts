import { describe, expect, it } from 'vitest'
import { DEFAULT_PING_URL, PING_PRESETS } from '../../../src/shared/ping-target'
import type { ApiResult } from '../../../src/shared/contracts'
import { createDemoAdapter } from '../../../src/renderer/demo'

function value<T>(result: ApiResult<T>): T {
  if (!result.ok) throw new Error(result.error.code)
  return result.value
}

describe('in-memory demo adapter', () => {
  it('renames all records in a real group and preserves order and unrelated fields', async () => {
    const api = createDemoAdapter('empty')
    for (const [index, group] of ['全部', '已有', '全部'].entries()) {
      value(await api.saveBinding({ expectedRevision: index, binding: { port: 4001 + index, label: group, group, nodeId: null } }))
    }
    const initial = value(await api.getState())
    const request = { expectedRevision: initial.revision, from: '全部', to: '工作' }
    expect(await api.renameBindingGroup({ ...request, to: '已有' })).toMatchObject({ ok: false, error: { code: 'GROUP_DUPLICATE' } })
    expect(value(await api.renameBindingGroup({ ...request, to: '全部' }))).toStrictEqual(initial)
    const renamed = value(await api.renameBindingGroup(request))
    expect(renamed).toStrictEqual({ ...initial, revision: 4, portBindings: initial.portBindings.map((row) =>
      row.group === '全部' ? { ...row, group: '工作' } : row) })
  })

  it('changes the in-memory target version only when the Ping URL changes and can restore the default', async () => {
    const api = createDemoAdapter('empty')
    const initial = value(await api.getState())
    expect(initial.pingUrl).toBeUndefined()
    expect(value(await api.setPingUrl({ expectedRevision: 0, url: DEFAULT_PING_URL }))).toStrictEqual(initial)
    expect(await api.setPingUrl({ expectedRevision: 0, url: 'https://localhost/' })).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    const other = value(await api.setPingUrl({ expectedRevision: 0, url: PING_PRESETS[1].url }))
    expect(other).toMatchObject({ revision: 1, pingUrl: PING_PRESETS[1].url, pingTargetId: expect.any(String) })
    expect(await api.setPingUrl({ expectedRevision: 0, url: DEFAULT_PING_URL })).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } })
    const restored = value(await api.setPingUrl({ expectedRevision: 1, url: DEFAULT_PING_URL }))
    expect(restored).toMatchObject({ revision: 2, pingUrl: DEFAULT_PING_URL })
    expect(restored.pingTargetId).not.toBe(other.pingTargetId)
    expect(value(await api.getState())).toStrictEqual(restored)
  })

  it('reports the final deferred apply result only for its save revision', async () => {
    const api = createDemoAdapter()
    const initial = value(await api.getState())
    const binding = initial.portBindings.find(({ nodeId }) => nodeId !== null)!
    const saved = value(await api.deleteBinding({ expectedRevision: initial.revision, bindingId: binding.id, deferApply: true }))
    expect(saved.bindingApply).toStrictEqual({ outcome: 'pending', issue: null })
    expect(value(await api.waitBindingApply({ expectedRevision: saved.revision }))).toStrictEqual({ outcome: 'unconfigured', issue: null })
    value(await api.setPingUrl({ expectedRevision: saved.revision, url: PING_PRESETS[1].url }))
    expect(await api.waitBindingApply({ expectedRevision: saved.revision })).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } })
  })
})
