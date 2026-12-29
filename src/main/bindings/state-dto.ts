import { NodeDtoSchema, PublicBindingDescriptionSchema, SourceDtoSchema, SubscriptionRouteSchema, safeDisplayText, type ManagerStateDto, type NodeDto } from '../../shared/contracts.js'
import type { AppState } from '../../shared/state.js'
import { createNodeIssue } from '../standalone/compiler.js'

export function toManagerStateDto(state: AppState): ManagerStateDto {
  const sourceCounts = new Map<string, number>()
  const portCounts = new Map<string, number>()
  for (const node of state.nodes) {
    if (node.sourceStatus !== 'missing') sourceCounts.set(node.sourceId, (sourceCounts.get(node.sourceId) ?? 0) + 1)
  }
  for (const { nodeId } of state.portBindings) {
    if (nodeId !== null) portCounts.set(nodeId, (portCounts.get(nodeId) ?? 0) + 1)
  }
  const sources = state.sources.map(({ id, subscriptionName, lastReadAt, skippedCount, usage, autoUpdateMinutes }) => SourceDtoSchema.parse({
    id, subscriptionName, lastReadAt, nodeCount: sourceCounts.get(id) ?? 0,
    ...(skippedCount === undefined ? {} : { skippedCount }),
    ...(usage === undefined ? {} : { usage }),
    ...(autoUpdateMinutes === undefined ? {} : { autoUpdateMinutes }),
  }))
  const sourcesById = new Map(sources.map((source) => [source.id, source.subscriptionName]))
  const getNodeIssue = createNodeIssue(state)
  const nodes = state.nodes.map(({ id, sourceId, name, rawMapping, sourceStatus }): NodeDto => {
    const protocol = typeof rawMapping.type === 'string' ? NodeDtoSchema.shape.protocol.safeParse(rawMapping.type) : undefined
    const issue = getNodeIssue(id)
    return {
      id, sourceId, name: safeDisplayText(name, '节点名称已隐藏'), protocol: protocol?.success ? protocol.data : null,
      sourceStatus, materializationStatus: issue === undefined ? 'supported' : 'unsupported', boundPortCount: portCounts.get(id) ?? 0,
      ...(sourceStatus === 'present' && issue !== undefined ? { materializationIssue: issue } : {}),
    }
  })
  const nodesById = new Map(nodes.map((node) => [node.id, node]))
  return {
    revision: state.revision, sources, nodes,
    ...(state.subscriptionRoute === undefined ? {} : { subscriptionRoute: SubscriptionRouteSchema.parse(state.subscriptionRoute) }),
    ...(state.pingUrl === undefined ? {} : { pingUrl: state.pingUrl }),
    ...(state.pingTargetId === undefined ? {} : { pingTargetId: state.pingTargetId }),
    portBindings: state.portBindings.map(({ id, port, label, description, group, nodeId }) => {
      const node = nodeId === null ? undefined : nodesById.get(nodeId)
      const sourceName = node && sourcesById.get(node.sourceId)
      return {
        id, port, label: safeDisplayText(label, '标签内容已隐藏'), ...(group === undefined || group === '' ? {} : { group }), nodeId,
        ...(description === undefined || description === '' ? {} : { description: PublicBindingDescriptionSchema.parse(description) }),
        draftTarget: node && sourceName !== undefined ? { nodeId: node.id, nodeName: node.name, sourceName } : null,
      }
    }),
  }
}
