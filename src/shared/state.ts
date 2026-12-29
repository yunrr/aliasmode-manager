import { z } from 'zod'
import {
  DateTimeSchema, MAX_BINDINGS, MAX_NODES, MAX_NODES_PER_SOURCE, MAX_SOURCES, PortSchema,
  BindingDescriptionSchema, BindingGroupSchema, RevisionSchema, SourceStatusSchema, SubscriptionMetadataFields, SubscriptionNameSchema, SubscriptionRouteSchema, SubscriptionUrlSchema, UUIDSchema,
} from './contracts.js'
import { PingUrlSchema } from './ping-target.js'

const MAX_VALUE_DEPTH = 64
const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype'])

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === null || prototype === Object.prototype
}

// Validate the input before Zod or cloning could omit properties or invoke getters.
function isJsonTree(root: unknown): boolean {
  const active = new WeakSet<object>()
  const visit = (value: unknown, depth: number): boolean => {
    if (depth > MAX_VALUE_DEPTH) return false
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
    if (typeof value === 'number') return Number.isFinite(value)
    if (typeof value !== 'object' || active.has(value)) return false
    const array = Array.isArray(value)
    if (array ? Object.getPrototypeOf(value) !== Array.prototype : !isRecord(value)) return false
    active.add(value)
    const keys = Reflect.ownKeys(value)
    if (array && keys.length !== value.length + 1) return false
    for (const key of keys) {
      if (array && key === 'length') continue
      if (typeof key !== 'string' || forbiddenKeys.has(key)) return false
      if (array && (!/^(?:0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)) return false
      const item = Object.getOwnPropertyDescriptor(value, key)
      if (!item?.enumerable || !('value' in item) || !visit(item.value, depth + 1)) return false
    }
    active.delete(value)
    return true
  }
  return visit(root, 0)
}

const JsonMappingSchema = z.custom<Record<string, unknown>>(isRecord)

const SourceRecordSchema = z.strictObject({
  id: UUIDSchema,
  subscriptionName: SubscriptionNameSchema,
  url: SubscriptionUrlSchema,
  lastReadAt: DateTimeSchema,
  groups: z.array(JsonMappingSchema),
  ...SubscriptionMetadataFields,
})

const NodeRecordSchema = z.strictObject({
  id: UUIDSchema,
  sourceId: UUIDSchema,
  name: z.string().min(1).max(1024),
  rawMapping: JsonMappingSchema,
  sourceStatus: SourceStatusSchema,
})

const PortBindingSchema = z.strictObject({
  id: UUIDSchema,
  port: PortSchema,
  label: z.string().max(256),
  description: BindingDescriptionSchema.optional(),
  group: BindingGroupSchema.optional(),
  nodeId: UUIDSchema.nullable(),
})

const StateShape = z.strictObject({
  schemaVersion: z.literal(2),
  revision: RevisionSchema,
  sources: z.array(SourceRecordSchema).max(MAX_SOURCES),
  nodes: z.array(NodeRecordSchema).max(MAX_NODES),
  portBindings: z.array(PortBindingSchema).max(MAX_BINDINGS),
  // Absence means direct; a selected node ID may outlive its catalog entry.
  subscriptionRoute: SubscriptionRouteSchema.optional(),
  pingUrl: PingUrlSchema.optional(),
  pingTargetId: UUIDSchema.optional(),
})

function uniqueIds(entries: { id: string }[]): boolean {
  return new Set(entries.map(({ id }) => id.toLowerCase())).size === entries.length
}

export const AppStateSchema = z.custom<z.input<typeof StateShape>>(isJsonTree)
  .pipe(StateShape)
  .refine(({ sources, nodes, portBindings }) => {
    if (!uniqueIds(sources) || !uniqueIds(nodes) || !uniqueIds(portBindings)) return false
    const sourceCounts = new Map(sources.map(({ id }) => [id, 0]))
    const nodeIds = new Set<string>()
    for (const { id, sourceId } of nodes) {
      const count = sourceCounts.get(sourceId)
      if (count === undefined || count >= MAX_NODES_PER_SOURCE) return false
      sourceCounts.set(sourceId, count + 1)
      nodeIds.add(id)
    }
    const ports = new Set<number>()
    for (const { port, nodeId } of portBindings) {
      if (ports.has(port) || (nodeId !== null && !nodeIds.has(nodeId))) return false
      ports.add(port)
    }
    return true
  })
  .transform((state) => structuredClone(state))

export type SourceRecord = z.infer<typeof SourceRecordSchema>
export type NodeRecord = z.infer<typeof NodeRecordSchema>
export type PortBinding = z.infer<typeof PortBindingSchema>
export type AppState = z.infer<typeof AppStateSchema>

export function createInitialAppState(): AppState {
  return { schemaVersion: 2, revision: 0, sources: [], nodes: [], portBindings: [] }
}
