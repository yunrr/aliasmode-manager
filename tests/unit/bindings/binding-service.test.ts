import { describe, expect, it } from 'vitest'
import { BindingService } from '../../../src/main/bindings/binding-service.js'
import { toManagerStateDto } from '../../../src/main/bindings/state-dto.js'
import { ManagerStateDtoSchema, MAX_BINDINGS } from '../../../src/shared/contracts.js'
import { createInitialAppState, type AppState } from '../../../src/shared/state.js'
import { error, id, memoryRepository, node, source, value } from '../catalog/fixture.js'

const save = (port: number, nodeId: string | null = null, expectedRevision = 0) => ({ expectedRevision, binding: { port, label: '', nodeId } })

function seed(): AppState {
  const origin = source(1)
  return { ...createInitialAppState(), sources: [origin], nodes: [node(2, origin, 'One'), node(3, origin, 'Two'), node(4, origin, 'Three')] }
}

describe('independent binding drafts', () => {
  it.each([0, -1, 65_536, 22.5, NaN, Infinity])('rejects invalid port %s without writing', async (port) => {
    const { repository, files } = await memoryRepository()
    expect(await new BindingService(repository).saveBinding(save(port))).toMatchObject(error('INVALID_REQUEST'))
    expect(files.writeAtomic).toHaveBeenCalledTimes(1)
  })

  it('accepts both limits, multiple ports on one node, and blocks both bound and empty port duplicates', async () => {
    const { repository } = await memoryRepository(seed())
    const service = new BindingService(repository)
    value(await service.saveBinding(save(1, id(2))))
    const state = value(await service.saveBinding(save(65_535, id(2), 1)))
    expect(state.portBindings.map(({ port, nodeId }) => [port, nodeId])).toEqual([[1, id(2)], [65_535, id(2)]])
    expect(await service.saveBinding(save(1, null, 2))).toMatchObject(error('PORT_DUPLICATE'))
    value(await service.saveBinding(save(2, null, 2)))
    expect(await service.saveBinding(save(2, id(3), 3))).toMatchObject(error('PORT_DUPLICATE'))
  })

  it('creates an empty draft, edits it, binds it, rejects both clearing methods, and persists deletion', async () => {
    const { repository, reopen, files } = await memoryRepository(seed())
    const service = new BindingService(repository)
    const [row] = value(await service.saveBinding(save(19))).portBindings
    expect(row).toEqual({ id: expect.any(String), port: 19, label: '', nodeId: null })
    const edited = value(await service.saveBinding({ expectedRevision: 1, binding: { ...row, label: '预留' } }))
    expect(edited.portBindings).toEqual([{ ...row, label: '预留' }])
    expect(value(await service.selectNode({ expectedRevision: 2, bindingId: row.id, nodeId: null }))).toEqual(edited)
    const selected = value(await service.selectNode({ expectedRevision: 2, bindingId: row.id, nodeId: id(2) }))
    expect(selected.portBindings).toEqual([{ ...row, label: '预留', nodeId: id(2) }])
    expect(await service.selectNode({ expectedRevision: 3, bindingId: row.id, nodeId: null })).toMatchObject(error('VALIDATION_FAILED'))
    expect(await service.saveBinding({ expectedRevision: 3, binding: { ...row, port: 20 } })).toMatchObject(error('VALIDATION_FAILED'))
    expect(await reopen().read()).toEqual(selected)
    const removed = value(await service.deleteBinding({ expectedRevision: 3, bindingId: row.id }))
    expect(removed).toMatchObject({ revision: 4, portBindings: [] })
    expect(await reopen().read()).toEqual(removed)
    expect(files.writeAtomic).toHaveBeenCalledTimes(5)
  })

  it('keeps a redacted label on unchanged and port-only edits but allows explicit relabeling and clearing', async () => {
    const initial = seed()
    const draft = { id: id(9), port: 53, nodeId: id(2) }
    const row = { ...draft, label: '  线路 / 备用  ' }
    initial.portBindings = [row, { id: id(10), port: 54, label: '', nodeId: null }]
    const { repository, reopen, files } = await memoryRepository(initial)
    const service = new BindingService(repository)
    expect(toManagerStateDto(initial).portBindings[0].label).toBe('标签内容已隐藏')
    expect(value(await service.saveBinding({ expectedRevision: 0, binding: draft }))).toEqual(initial)
    expect(await service.saveBinding({ expectedRevision: 1, binding: draft })).toMatchObject(error('REVISION_CONFLICT'))
    expect(await service.saveBinding({ expectedRevision: 0, binding: { ...draft, id: id(99) } })).toMatchObject(error('NOT_FOUND'))
    expect(await service.saveBinding({ expectedRevision: 0, binding: { ...draft, port: 54 } })).toMatchObject(error('PORT_DUPLICATE'))
    expect(await service.saveBinding({ expectedRevision: 0, binding: { ...draft, nodeId: null } })).toMatchObject(error('VALIDATION_FAILED'))
    expect(await service.saveBinding({ expectedRevision: 0, binding: { port: 55, nodeId: null } })).toMatchObject(error('INVALID_REQUEST'))
    expect(files.writeAtomic).toHaveBeenCalledTimes(1)

    const move = { ...draft, port: 55 }
    const moved = value(await service.saveBinding({ expectedRevision: 0, binding: move }))
    expect(moved).toEqual({ ...initial, revision: 1, portBindings: [{ ...row, port: 55 }, initial.portBindings[1]] })
    expect(await reopen().read()).toEqual(moved)
    const dto = toManagerStateDto(moved)
    expect(ManagerStateDtoSchema.parse(dto)).toEqual(dto)
    expect(dto.portBindings[0]).toMatchObject({ port: 55, label: '标签内容已隐藏' })
    expect(JSON.stringify(dto)).not.toContain(row.label)
    const relabeled = value(await service.saveBinding({ expectedRevision: 1, binding: { ...move, label: '新标签' } }))
    expect(relabeled.portBindings[0]).toEqual({ ...move, label: '新标签' })
    const cleared = value(await service.saveBinding({ expectedRevision: 2, binding: { ...move, label: '' } }))
    expect(await reopen().read()).toEqual(cleared)
    expect(cleared).toMatchObject({ revision: 3, portBindings: [{ ...move, label: '' }, initial.portBindings[1]] })
    expect(files.writeAtomic).toHaveBeenCalledTimes(4)
  })

  it('renames all exact group matches in a single write and preserves nonmembers and their order', async () => {
    const initial = seed()
    initial.portBindings = [
      { id: id(9), port: 71, label: 'first', description: 'purpose', group: '全部', nodeId: id(2) },
      { id: id(10), port: 72, label: 'other', group: '已有', nodeId: null },
      { id: id(11), port: 73, label: 'second', group: '全部', nodeId: null },
      { id: id(12), port: 74, label: 'ungrouped', nodeId: null },
    ]
    const { repository, reopen, files } = await memoryRepository(initial)
    const service = new BindingService(repository)
    const rename = { expectedRevision: 0, from: '全部', to: '工作' }
    expect(await service.renameBindingGroup({ ...rename, to: '已有' })).toMatchObject(error('GROUP_DUPLICATE'))
    expect(await service.renameBindingGroup({ ...rename, from: ' ' })).toMatchObject(error('INVALID_REQUEST'))
    expect(await service.renameBindingGroup({ ...rename, from: '缺失' })).toMatchObject(error('NOT_FOUND'))
    expect(await service.renameBindingGroup({ ...rename, expectedRevision: 1 })).toMatchObject(error('REVISION_CONFLICT'))
    expect(value(await service.renameBindingGroup({ ...rename, to: ' 全部 ' }))).toStrictEqual(initial)
    expect(files.writeAtomic).toHaveBeenCalledTimes(1)

    const renamed = value(await service.renameBindingGroup(rename))
    expect(renamed).toStrictEqual({ ...initial, revision: 1, portBindings: initial.portBindings.map((row) =>
      row.group === rename.from ? { ...row, group: rename.to } : row) })
    expect(await reopen().read()).toStrictEqual(renamed)
    expect(files.writeAtomic).toHaveBeenCalledTimes(2)
  })

  it('persists groups shared by ports, trims edges, retains omitted groups, and clears without no-op revisions', async () => {
    const { repository, reopen, files } = await memoryRepository(seed())
    const service = new BindingService(repository)
    value(await service.saveBinding({ ...save(71), binding: { ...save(71).binding, group: ' 工作 / 日常 ' } }))
    const second = value(await service.saveBinding({ ...save(72, null, 1), binding: { ...save(72, null, 1).binding, group: '工作 / 日常' } }))
    expect(second.portBindings.map(({ group }) => group)).toEqual(['工作 / 日常', '工作 / 日常'])
    const firstRow = second.portBindings[0]
    const omitted = value(await service.saveBinding({ expectedRevision: 2, binding: { id: firstRow.id, port: 73, nodeId: firstRow.nodeId } }))
    expect(omitted.portBindings[0].group).toBe('工作 / 日常')
    const noOp = value(await service.saveBinding({ expectedRevision: 3, binding: { ...omitted.portBindings[0] } }))
    expect(noOp.revision).toBe(3)
    const cleared = value(await service.saveBinding({ expectedRevision: 3, binding: { ...omitted.portBindings[0], group: '' } }))
    expect(cleared.portBindings[0]).not.toHaveProperty('group')
    expect(await reopen().read()).toEqual(cleared)
    expect(files.writeAtomic).toHaveBeenCalledTimes(5)
  })

  it('stores, redacts, preserves and clears descriptions without bumping no-op revisions', async () => {
    const { repository, reopen, files } = await memoryRepository(seed())
    const service = new BindingService(repository)
    const draft = { ...save(76, id(2)).binding, label: '常用', group: '工作' }
    const secret = 'token=synthetic-description'
    const created = value(await service.saveBinding({ expectedRevision: 0, binding: { ...draft, description: `  ${secret}  ` } }))
    const [row] = created.portBindings
    expect(row).toMatchObject({ ...draft, description: secret })
    expect(await reopen().read()).toStrictEqual(created)
    const dto = toManagerStateDto(created)
    expect(dto.portBindings[0].description).toBe('描述内容已隐藏')
    expect(JSON.stringify(dto)).not.toContain(secret)
    const edit = { ...draft, id: row.id }
    expect(value(await service.saveBinding({ expectedRevision: 1, binding: edit }))).toStrictEqual(created)
    expect(value(await service.saveBinding({ expectedRevision: 1, binding: { ...edit, description: ` ${secret} ` } }))).toStrictEqual(created)
    const renamed = value(await service.saveBinding({ expectedRevision: 1, binding: { ...edit, label: '新名称' } }))
    expect(renamed.portBindings[0]).toMatchObject({ label: '新名称', group: '工作', description: secret })
    const cleared = value(await service.saveBinding({ expectedRevision: 2, binding: { ...edit, label: '新名称', description: '' } }))
    expect(cleared.portBindings[0]).not.toHaveProperty('description')
    expect(toManagerStateDto(cleared).portBindings[0]).not.toHaveProperty('description')
    expect(await reopen().read()).toStrictEqual(cleared)
    expect(value(await service.saveBinding({ expectedRevision: 3, binding: { ...edit, label: '新名称', description: ' ' } }))).toStrictEqual(cleared)
    expect(files.writeAtomic).toHaveBeenCalledTimes(4)
  })

  it('moves only the dragged item against a full list and skips self, equivalent, stale or missing moves', async () => {
    const initial = seed()
    const row = (number: number, group: string) => ({ id: id(number), port: 4000 + number, label: `名称 ${number}`, group, description: `描述 ${number}`, nodeId: id(2) })
    const a = row(10, '当前组')
    const b = row(11, '其他组')
    const c = row(12, '当前组')
    const d = row(13, '其他组')
    initial.portBindings = [a, b, c, d]
    const { repository, reopen, files } = await memoryRepository(initial)
    const service = new BindingService(repository)
    const request = { expectedRevision: 0, bindingId: a.id, anchorId: c.id, position: 'after' as const }
    expect(await service.moveBinding({ ...request, bindingId: id(99) })).toMatchObject(error('NOT_FOUND'))
    expect(await service.moveBinding({ ...request, anchorId: id(99) })).toMatchObject(error('NOT_FOUND'))
    expect(value(await service.moveBinding({ ...request, anchorId: a.id }))).toStrictEqual(initial)
    expect(value(await service.moveBinding({ ...request, anchorId: b.id, position: 'before' }))).toStrictEqual(initial)
    expect(files.writeAtomic).toHaveBeenCalledTimes(1)
    const down = value(await service.moveBinding(request))
    expect(down).toStrictEqual({ ...initial, revision: 1, portBindings: [b, c, a, d] })
    expect(await service.moveBinding(request)).toMatchObject(error('REVISION_CONFLICT'))
    expect(value(await service.moveBinding({ ...request, expectedRevision: 1 }))).toStrictEqual(down)
    const up = value(await service.moveBinding({ ...request, expectedRevision: 1, position: 'before' }))
    expect(up).toStrictEqual({ ...initial, revision: 2, portBindings: [b, a, c, d] })
    expect(await reopen().read()).toStrictEqual(up)
    expect(files.writeAtomic).toHaveBeenCalledTimes(3)
  })

  it('rejects unsafe groups before persistence and preserves other fields', async () => {
    const { repository, files } = await memoryRepository(seed())
    const service = new BindingService(repository)
    for (const group of ['https://example.invalid/x', 'D:/private', 'token=synthetic-secret', 'hidden\nvalue']) {
      expect(await service.saveBinding({ ...save(74), binding: { ...save(74).binding, group } })).toMatchObject(error('INVALID_REQUEST'))
    }
    expect(files.writeAtomic).toHaveBeenCalledTimes(1)
  })

  it('keeps an omitted label and the old port when the atomic write fails, then allows a retry', async () => {
    const initial = seed()
    const draft = { id: id(9), port: 56, nodeId: id(2) }
    const row = { ...draft, label: '  标签 / 备用  ' }
    initial.portBindings = [row]
    const { repository, reopen, files } = await memoryRepository(initial)
    const service = new BindingService(repository)
    const request = { expectedRevision: 0, binding: { ...draft, port: 57 } }
    files.writeAtomic.mockRejectedValueOnce(new Error('synthetic-storage-diagnostic'))
    const result = await service.saveBinding(request)
    expect(result).toMatchObject(error('STORAGE_WRITE_FAILED'))
    expect(JSON.stringify(result)).not.toMatch(/synthetic-|标签 \//)
    expect(await repository.read()).toEqual(initial)
    expect(await reopen().read()).toEqual(initial)
    const saved = value(await service.saveBinding(request))
    expect(saved).toEqual({ ...initial, revision: 1, portBindings: [{ ...row, port: 57 }] })
    expect(await reopen().read()).toEqual(saved)
    expect(files.writeAtomic).toHaveBeenCalledTimes(3)
  })

  it('rejects unknown IDs, dangling references and extra fields on all three requests', async () => {
    const { repository, files } = await memoryRepository(seed())
    const service = new BindingService(repository)
    expect(await service.saveBinding({ ...save(43), binding: { ...save(43).binding, id: id(99) } })).toMatchObject(error('NOT_FOUND'))
    expect(await service.saveBinding(save(43, id(99)))).toMatchObject(error('NOT_FOUND'))
    const absent = { expectedRevision: 0, bindingId: id(99) }
    expect(await service.selectNode({ ...absent, nodeId: id(2) })).toMatchObject(error('NOT_FOUND'))
    expect(await service.deleteBinding(absent)).toMatchObject(error('NOT_FOUND'))
    const extra = { ...absent, untrusted: 'unexpected' }
    expect(await service.deleteBinding(extra)).toMatchObject(error('INVALID_REQUEST'))
    expect(await service.selectNode({ ...extra, nodeId: id(2) })).toMatchObject(error('INVALID_REQUEST'))
    expect(await service.saveBinding({ ...extra, binding: save(43).binding })).toMatchObject(error('INVALID_REQUEST'))
    expect(files.writeAtomic).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['missing', 'VALIDATION_FAILED'], ['ambiguous', 'NODE_NAME_AMBIGUOUS'], ['unsupported', 'CORE_SEMANTICS_UNVERIFIED'],
  ] as const)('repairs a %s reference even with a separate invalid row', async (kind, code) => {
    const initial = seed()
    const [broken, target, separate] = initial.nodes
    if (kind === 'unsupported') broken.rawMapping['dialer-proxy'] = 'Unresolvable'
    else broken.sourceStatus = kind
    separate.sourceStatus = 'missing'
    initial.portBindings = [{ id: id(9), port: 23, nodeId: broken.id, label: '' }, { id: id(10), port: 24, nodeId: separate.id, label: '' }]
    const { repository, reopen } = await memoryRepository(initial)
    const service = new BindingService(repository)
    expect(await service.saveBinding(save(25, broken.id))).toMatchObject(error(code))
    expect(await service.saveBinding({ expectedRevision: 0, binding: { ...initial.portBindings[0], port: 25 } })).toMatchObject(error(code))
    expect(value(await service.saveBinding({ expectedRevision: 0, binding: { ...initial.portBindings[0], label: '暂留' } })).portBindings[0].nodeId).toBe(broken.id)
    const repaired = value(await service.selectNode({ expectedRevision: 1, bindingId: id(9), nodeId: target.id }))
    expect(repaired.portBindings).toEqual([{ ...initial.portBindings[0], label: '暂留', nodeId: target.id }, initial.portBindings[1]])
    expect(await reopen().read()).toEqual(repaired)
    expect(value(await service.saveBinding(save(25, target.id, 2))).revision).toBe(3)
  })

  it('can change port and replace a broken target at once, and can delete while another row is broken', async () => {
    const initial = seed()
    initial.nodes[0].sourceStatus = 'missing'
    initial.nodes[1].sourceStatus = 'ambiguous'
    const row = { id: id(9), port: 23, nodeId: id(2), label: '' }
    const other = { id: id(10), port: 24, nodeId: id(3), label: '' }
    initial.portBindings = [row, other]
    const { repository } = await memoryRepository(initial)
    const service = new BindingService(repository)
    const fixed = { ...row, port: 25, nodeId: id(4), label: '修复' }
    expect(value(await service.saveBinding({ expectedRevision: 0, binding: fixed })).portBindings).toEqual([fixed, other])
    expect(value(await service.deleteBinding({ expectedRevision: 1, bindingId: id(9) })).portBindings).toEqual([other])
  })

  it('enforces the draft count without blocking edits or deletion at capacity', async () => {
    const initial = seed()
    initial.portBindings = Array.from({ length: MAX_BINDINGS }, (_, index) => ({ id: id(100 + index), port: index + 100, nodeId: null, label: '' }))
    const { repository } = await memoryRepository(initial)
    const service = new BindingService(repository)
    expect(await service.saveBinding(save(50))).toMatchObject(error('VALIDATION_FAILED'))
    expect(value(await service.saveBinding({ expectedRevision: 0, binding: { ...initial.portBindings[0], label: '已编辑' } })).revision).toBe(1)
    expect(value(await service.deleteBinding({ expectedRevision: 1, bindingId: id(100) })).portBindings).toHaveLength(MAX_BINDINGS - 1)
    expect(value(await service.saveBinding(save(50, null, 2))).portBindings).toHaveLength(MAX_BINDINGS)
  })

  it('serializes competing writers; only one request can claim a revision', async () => {
    const { repository, files } = await memoryRepository(seed())
    const service = new BindingService(repository)
    const results = await Promise.all([service.saveBinding(save(111)), service.saveBinding(save(111)), service.saveBinding(save(112))])
    expect(results.filter((result) => result.ok)).toHaveLength(1)
    expect(results.filter((result) => !result.ok).map((result) => result.error.code)).toEqual(['REVISION_CONFLICT', 'REVISION_CONFLICT'])
    expect(await repository.read()).toMatchObject({ revision: 1 })
    expect(files.writeAtomic).toHaveBeenCalledTimes(2)
  })

  it('does not publish a failed binding write, and permits retry on the same revision', async () => {
    const initial = seed()
    const { repository, reopen, files } = await memoryRepository(initial)
    files.writeAtomic.mockRejectedValueOnce(new Error('synthetic-private-diagnostic'))
    const service = new BindingService(repository)
    const result = await service.saveBinding(save(55))
    expect(result).toMatchObject(error('STORAGE_WRITE_FAILED'))
    expect(JSON.stringify(result)).not.toContain('synthetic-private-diagnostic')
    expect(await repository.read()).toEqual(initial)
    expect(await reopen().read()).toEqual(initial)
    expect(value(await service.saveBinding(save(55))).revision).toBe(1)
  })

  it('projects only public fields and reuses the same fixed-chain decision as binding validation', () => {
    const origin = source(1, 'https://synthetic-hidden.invalid/?token=synthetic-name-secret')
    const supported = node(2, origin, 'Normal')
    const sensitive = node(3, origin, 'password=synthetic-node-secret', 'missing')
    const state = {
      ...createInitialAppState(), sources: [origin], nodes: [supported, sensitive],
      portBindings: [
        { id: id(5), port: 25, label: 'token=synthetic-label-secret', nodeId: sensitive.id },
        { id: id(6), port: 26, label: 'Ordinary', nodeId: supported.id },
        { id: id(7), port: 27, label: '', nodeId: supported.id },
      ],
    }
    const dto = toManagerStateDto(state)
    expect(ManagerStateDtoSchema.parse(dto)).toEqual(dto)
    expect(dto.sources).toEqual([{ id: origin.id, subscriptionName: '订阅名称已隐藏', lastReadAt: origin.lastReadAt, nodeCount: 1 }])
    expect(dto.nodes).toEqual([
      { id: supported.id, sourceId: origin.id, name: 'Normal', protocol: 'ss', sourceStatus: 'present', materializationStatus: 'supported', boundPortCount: 2 },
      { id: sensitive.id, sourceId: origin.id, name: '节点名称已隐藏', protocol: 'ss', sourceStatus: 'missing', materializationStatus: 'unsupported', boundPortCount: 1 },
    ])
    expect(dto.portBindings[0]).toEqual({ id: id(5), port: 25, label: '标签内容已隐藏', nodeId: sensitive.id,
      draftTarget: { nodeId: sensitive.id, nodeName: '节点名称已隐藏', sourceName: '订阅名称已隐藏' } })
    expect(JSON.stringify(dto)).not.toMatch(/synthetic-|rawMapping|groups|password|server|https:/)
  })
})
