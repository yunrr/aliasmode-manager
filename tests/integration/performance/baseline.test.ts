import { performance } from 'node:perf_hooks'
import { isDeepStrictEqual } from 'node:util'
import { describe, expect, it } from 'vitest'
import { toManagerStateDto } from '../../../src/main/bindings/state-dto.js'
import { compileStandalone } from '../../../src/main/standalone/compiler.js'
import { ManagerStateDtoSchema, MAX_BINDINGS, MAX_NODES, MAX_NODES_PER_SOURCE, MAX_SOURCES } from '../../../src/shared/contracts.js'
import { AppStateSchema, type AppState } from '../../../src/shared/state.js'
import { createDamagedState, createMixedState, createNearLimitState, createSmallState, type Damage } from './fixtures.js'

type CompiledConfig = {
  proxies: Record<string, unknown>[]
  listeners: { name: string; port: number; listen: string; type: string; proxy: string; udp: boolean }[]
  rules: string[]
  'allow-lan': boolean
}

function observeBaseline(sample: string, input: AppState) {
  const report = process.env.ALIASMODE_BASELINE_TIMINGS === '1'
  const milliseconds: Record<string, number> = {}
  function observe<T>(phase: string, run: () => T): T {
    if (!report) return run()
    const started = performance.now()
    const result = run()
    milliseconds[phase] = Math.round(performance.now() - started)
    return result
  }

  const state = observe('stateValidation', () => AppStateSchema.parse(input))
  const dto = observe('dtoProjectionAndValidation', () => ManagerStateDtoSchema.parse(toManagerStateDto(state)))
  const compiled = observe('standaloneCompilation', () => compileStandalone(state))
  if (!compiled.ok) throw new Error(`Unexpected compiler result: ${compiled.issue}`)
  const config = JSON.parse(compiled.plan.config) as CompiledConfig

  if (report) {
    console.info('Synthetic baseline', JSON.stringify({
      sample, sources: state.sources.length, nodes: state.nodes.length, bindings: state.portBindings.length, milliseconds,
    }))
  }
  expect(isDeepStrictEqual(state, input), 'state fields and array order').toBe(true)
  expect(dto.revision).toBe(input.revision)
  expect(dto.sources.map(({ id, lastReadAt }) => [id, lastReadAt]))
    .toEqual(input.sources.map(({ id, lastReadAt }) => [id, lastReadAt]))
  expect(dto.nodes).toHaveLength(input.nodes.length)
  expect(dto.nodes.every(({ id, sourceId }, index) =>
    id === input.nodes[index].id && sourceId === input.nodes[index].sourceId), 'node IDs, ownership and order').toBe(true)
  expect(dto.portBindings.map(({ id, port, nodeId }) => [id, port, nodeId]))
    .toEqual(input.portBindings.map(({ id, port, nodeId }) => [id, port, nodeId]))

  const active = input.portBindings.filter(({ nodeId }) => nodeId !== null).sort((a, b) => a.port - b.port)
  expect(compiled.plan.ports).toEqual(active.map(({ port }) => port))
  expect(config.listeners).toEqual(active.map(({ id, port, nodeId }) => ({
    name: `am_port_${id}`, port, listen: '127.0.0.1', type: 'mixed', proxy: `am_node_${nodeId}`, udp: false,
  })))
  expect(config['allow-lan']).toBe(false)
  expect(config.rules).toEqual(['MATCH,REJECT'])
  return { dto, plan: compiled.plan, config }
}

describe('synthetic migration baseline', () => {
  it('preserves revision, the saved route and user binding order in a reproducible small state', () => {
    const input = createSmallState()
    const { dto, plan, config } = observeBaseline('small', input)
    expect(createSmallState()).toEqual(input)
    expect(compileStandalone(createSmallState())).toEqual({ ok: true, plan })
    expect(dto.revision).toBe(7)
    expect(dto.subscriptionRoute).toEqual(input.subscriptionRoute)
    expect(dto.sources[0].nodeCount).toBe(1)
    expect(dto.nodes[0]).toMatchObject({ protocol: 'socks5', boundPortCount: 2, materializationStatus: 'supported' })
    expect(dto.portBindings[1].draftTarget).toBeNull()
    expect(config.proxies).toEqual([{ ...input.nodes[0].rawMapping, name: `am_node_${input.nodes[0].id}` }])
    const publicJson = JSON.stringify(dto)
    expect(publicJson).not.toContain(input.sources[0].url)
    expect(publicJson).not.toContain(input.nodes[0].rawMapping.server)
    expect(publicJson).not.toContain(input.nodes[0].rawMapping.password)
  })

  it('resolves mixed protocols and same-named nodes in their owning sources', () => {
    const input = createMixedState()
    const { dto, config } = observeBaseline('mixed', input)
    expect(createMixedState()).toEqual(input)
    expect(dto.sources.map(({ nodeCount }) => nodeCount)).toEqual([2, 2])
    expect(dto.nodes.map(({ protocol, sourceStatus, materializationStatus, boundPortCount }) =>
      [protocol, sourceStatus, materializationStatus, boundPortCount])).toEqual([
      ['trojan', 'present', 'supported', 1],
      ['http', 'present', 'supported', 0],
      ['ss', 'present', 'supported', 1],
      ['vless', 'present', 'supported', 1],
      ['socks5', 'missing', 'unsupported', 0],
    ])
    const [entry, relay, sameName, remote] = input.nodes
    expect(dto.portBindings[0]).toMatchObject({
      draftTarget: { nodeId: sameName.id, nodeName: 'Relay', sourceName: input.sources[1].subscriptionName },
      group: 'Synthetic group', description: 'Synthetic description',
    })
    expect(config.proxies).toEqual([
      { ...relay.rawMapping, name: `am_node_${relay.id}` },
      { ...entry.rawMapping, name: `am_node_${entry.id}`, 'dialer-proxy': `am_node_${relay.id}` },
      { ...remote.rawMapping, name: `am_node_${remote.id}` },
      { ...sameName.rawMapping, name: `am_node_${sameName.id}` },
    ])
  })

  it('projects and compiles a state close to the catalog and binding limits', () => {
    const input = createNearLimitState()
    const { dto, config } = observeBaseline('near-limit', input)
    expect(dto.sources).toHaveLength(MAX_SOURCES - 1)
    expect(dto.nodes).toHaveLength(MAX_NODES - 1)
    expect(dto.portBindings).toHaveLength(MAX_BINDINGS - 1)
    expect(dto.sources[0].nodeCount).toBe(MAX_NODES_PER_SOURCE)
    expect(dto.sources.reduce((count, source) => count + source.nodeCount, 0)).toBe(MAX_NODES - 1)
    expect(dto.nodes.every((node) => node.materializationStatus === 'supported'), 'node support').toBe(true)
    expect(config.proxies.map(({ name }) => name))
      .toEqual(input.nodes.slice(0, MAX_BINDINGS - 1).map(({ id }) => `am_node_${id}`))
  })

  it.each<Damage>(['missing-source', 'missing-binding-target', 'duplicate-port'])('rejects damaged state with %s', damage => {
    const input = createDamagedState(damage)
    expect(createDamagedState(damage)).toEqual(input)
    expect(AppStateSchema.safeParse(input).success).toBe(false)
  })

  it('rejects compilation when a dependency name exists only in another source', () => {
    const input = createDamagedState('cross-source-dependency')
    expect(createDamagedState('cross-source-dependency')).toEqual(input)
    const state = AppStateSchema.parse(input)
    const dto = ManagerStateDtoSchema.parse(toManagerStateDto(state))
    expect(dto.nodes[0]).toMatchObject({
      id: input.nodes[0].id, materializationStatus: 'unsupported', materializationIssue: { code: 'dependency' },
    })
    expect(dto.nodes[3]).toMatchObject({
      sourceId: input.sources[1].id, name: 'Remote', materializationStatus: 'supported',
    })
    expect(compileStandalone(state)).toEqual({ ok: false, issue: 'notFixed' })
  })
})
