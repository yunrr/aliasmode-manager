import { describe, expect, it } from 'vitest'
import { toManagerStateDto } from '../../../src/main/bindings/state-dto.js'
import { ManagerStateDtoSchema, NodeDtoSchema, safeMaterializationField, type NodeDto } from '../../../src/shared/contracts.js'
import { createInitialAppState, type NodeRecord } from '../../../src/shared/state.js'
import { id, source } from '../catalog/fixture.js'

const legacyNode: NodeDto = {
  id: id(2), sourceId: id(1), name: 'Legacy', protocol: 'vmess',
  sourceStatus: 'present', materializationStatus: 'unsupported', boundPortCount: 0,
}

describe('materialization issue contract', () => {
  it('accepts legacy DTOs and closed issue fields', () => {
    expect(NodeDtoSchema.parse(legacyNode)).toStrictEqual(legacyNode)
    const annotated = { ...legacyNode, materializationIssue: { code: 'invalidField', field: 'grpc-opts.ping-interval' } }
    expect(NodeDtoSchema.parse(annotated)).toStrictEqual(annotated)
    expect(safeMaterializationField('grpc-opts.ping-interval')).toBe('grpc-opts.ping-interval')
    expect(safeMaterializationField('alterId')).toBe('alterId')
  })

  it('accepts a known VMess spelling as a diagnostic field', () => {
    const materializationIssue = { code: 'unsupportedField', field: 'alterid' }
    expect(NodeDtoSchema.parse({ ...legacyNode, materializationIssue }).materializationIssue).toStrictEqual(materializationIssue)
    expect(safeMaterializationField('alterid')).toBe('alterid')
  })

  it.each([
    { code: 'invalidField', field: 'ws-opts.synthetic-header' },
    { code: 'invalidField', field: '/synthetic/private.pem' },
    { code: 'invalidField', field: 'ALTERID' },
    { code: 'synthetic-server.invalid' },
    { code: 'invalidField', field: 'certificate', value: '/synthetic/private.pem' },
  ])('rejects unsafe or unrecognized issue data %#', (materializationIssue) => {
    expect(NodeDtoSchema.safeParse({ ...legacyNode, materializationIssue }).success).toBe(false)
  })

  it.each(['ws-opts.synthetic-header', '/synthetic/private.pem', 'ALTERID', '__proto__', 'constructor'])(
    'omits unlisted field names such as %s',
    (key) => expect(safeMaterializationField(key)).toBeUndefined(),
  )
})

describe('materialization issue DTO projection', () => {
  const origin = source(1)
  const server = 'synthetic-vmess.example.invalid'
  const unknownField = 'synthetic-private-option'
  const invalidValue = '/synthetic/private.pem'

  function vmess(
    serial: number, options: Record<string, unknown> = {}, sourceStatus: NodeRecord['sourceStatus'] = 'present',
  ): NodeRecord {
    const name = `Test node ${serial}`
    return {
      id: id(serial), sourceId: origin.id, name, sourceStatus,
      rawMapping: { name, type: 'vmess', server, port: 443, uuid: id(50), alterId: 0, cipher: 'auto', ...options },
    }
  }

  it('includes safe issues only for present unsupported nodes', () => {
    const dto = toManagerStateDto({
      ...createInitialAppState(), sources: [origin],
      nodes: [
        vmess(2, { network: 'ws', 'ws-path': '/synthetic', xudp: true }),
        vmess(3, { xudp: invalidValue }),
        vmess(4, { [unknownField]: invalidValue }),
        vmess(5, { [unknownField]: invalidValue }, 'missing'),
        vmess(6, { [unknownField]: invalidValue }, 'ambiguous'),
        vmess(7, { 'shadow-tls-opts': { path: invalidValue } }),
      ],
    })

    expect(ManagerStateDtoSchema.parse(dto)).toStrictEqual(dto)
    expect(dto.nodes.map(({ sourceStatus, materializationStatus }) => [sourceStatus, materializationStatus])).toEqual([
      ['present', 'supported'], ['present', 'unsupported'], ['present', 'unsupported'],
      ['missing', 'unsupported'], ['ambiguous', 'unsupported'], ['present', 'unsupported'],
    ])
    expect(dto.nodes[0]).not.toHaveProperty('materializationIssue')
    expect(dto.nodes[1].materializationIssue).toStrictEqual({ code: 'invalidField', field: 'xudp' })
    expect(dto.nodes[2].materializationIssue).toStrictEqual({ code: 'unsupportedField' })
    expect(dto.nodes[3]).not.toHaveProperty('materializationIssue')
    expect(dto.nodes[4]).not.toHaveProperty('materializationIssue')
    expect(dto.nodes[5].materializationIssue).toStrictEqual({ code: 'unsupportedField', field: 'shadow-tls-opts' })

    const serialized = JSON.stringify(dto)
    for (const raw of [unknownField, invalidValue, server, id(50)]) expect(serialized).not.toContain(raw)
  })
})
