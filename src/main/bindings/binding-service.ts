import { randomUUID } from 'node:crypto'
import { renameBindingGroup } from '../../shared/binding-group.js'
import { moveBindingOrder } from '../../shared/binding-order.js'
import { ManagerApiSchemas, MAX_BINDINGS, safeError, type ApiResult, type ManagerApi, type SafeError } from '../../shared/contracts.js'
import type { AppState, PortBinding } from '../../shared/state.js'
import { createNodeSupport } from '../standalone/compiler.js'
import type { StateRepository } from '../storage/state-repository.js'

type Repository = Pick<StateRepository, 'read' | 'mutate'>
type BindingApi = Pick<ManagerApi, 'saveBinding' | 'deleteBinding' | 'selectNode' | 'moveBinding' | 'renameBindingGroup'>
type Request<M extends keyof BindingApi> = Parameters<BindingApi[M]>[0]
type Edit = (state: AppState) => ApiResult<boolean>

const failure = (code: SafeError['code'], retryable = false): ApiResult<never> => ({
  ok: false, error: safeError(code, 'validation', '', retryable),
})
const changed = (value: boolean): ApiResult<boolean> => ({ ok: true, value })

function checkNewTarget(state: AppState, nodeId: string): ApiResult<true> {
  const node = state.nodes.find((entry) => entry.id === nodeId)
  if (!node) return failure('NOT_FOUND', true)
  if (node.sourceStatus === 'ambiguous') return failure('NODE_NAME_AMBIGUOUS')
  if (node.sourceStatus === 'missing') return failure('VALIDATION_FAILED', true)
  // Check only this target; unrelated invalid drafts must remain editable and repairable.
  return createNodeSupport(state)(nodeId) ? { ok: true, value: true } : failure('CORE_SEMANTICS_UNVERIFIED')
}

export class BindingService {
  constructor(private readonly repository: Repository) {}

  async saveBinding(request: Request<'saveBinding'>): Promise<ApiResult<AppState>> {
    const parsed = ManagerApiSchemas.saveBinding.request.safeParse(request)
    if (!parsed.success) return failure('INVALID_REQUEST')
    const { expectedRevision, binding } = parsed.data
    return this.edit(expectedRevision, (state) => {
      const index = binding.id === undefined ? -1 : state.portBindings.findIndex((entry) => entry.id === binding.id)
      const existing = index === -1 ? undefined : state.portBindings[index]
      if (binding.id !== undefined && !existing) return failure('NOT_FOUND', true)
      const label = binding.label ?? existing?.label
      if (label === undefined) return failure('INVALID_REQUEST')
      const nextGroup = binding.group === undefined ? existing?.group : binding.group === '' ? undefined : binding.group
      const nextDescription = binding.description === undefined ? existing?.description : binding.description || undefined
      if (existing && existing.nodeId !== null && binding.nodeId === null) return failure('VALIDATION_FAILED')
      if (!existing && state.portBindings.length >= MAX_BINDINGS) return failure('VALIDATION_FAILED')
      if (state.portBindings.some((entry) => entry.port === binding.port && entry.id !== existing?.id)) return failure('PORT_DUPLICATE')
      if (existing && existing.port === binding.port && existing.label === label && existing.nodeId === binding.nodeId &&
        existing.group === nextGroup && (existing.description ?? '') === (nextDescription ?? '')) return changed(false)
      const next: PortBinding = {
        id: existing?.id ?? randomUUID(), port: binding.port, label, nodeId: binding.nodeId,
        ...(nextGroup === undefined ? {} : { group: nextGroup }),
        ...(nextDescription === undefined ? {} : { description: nextDescription }),
      }
      // A metadata edit can retain an anomalous reference, but not assign it to a new port.
      if (next.nodeId !== null && (!existing || next.nodeId !== existing.nodeId || next.port !== existing.port)) {
        const valid = checkNewTarget(state, next.nodeId)
        if (!valid.ok) return valid
      }
      if (existing) state.portBindings[index] = next
      else state.portBindings.push(next)
      return changed(true)
    })
  }

  async deleteBinding(request: Request<'deleteBinding'>): Promise<ApiResult<AppState>> {
    const parsed = ManagerApiSchemas.deleteBinding.request.safeParse(request)
    if (!parsed.success) return failure('INVALID_REQUEST')
    const { expectedRevision, bindingId } = parsed.data
    return this.edit(expectedRevision, (state) => {
      const index = state.portBindings.findIndex((entry) => entry.id === bindingId)
      if (index < 0) return failure('NOT_FOUND', true)
      state.portBindings.splice(index, 1)
      return changed(true)
    })
  }

  async selectNode(request: Request<'selectNode'>): Promise<ApiResult<AppState>> {
    const parsed = ManagerApiSchemas.selectNode.request.safeParse(request)
    if (!parsed.success) return failure('INVALID_REQUEST')
    const { expectedRevision, bindingId, nodeId } = parsed.data
    return this.edit(expectedRevision, (state) => {
      const row = state.portBindings.find((entry) => entry.id === bindingId)
      if (!row) return failure('NOT_FOUND', true)
      if (row.nodeId === nodeId) return changed(false)
      if (nodeId === null) return failure('VALIDATION_FAILED')
      const valid = checkNewTarget(state, nodeId)
      if (!valid.ok) return valid
      row.nodeId = nodeId
      return changed(true)
    })
  }

  async moveBinding(request: Request<'moveBinding'>): Promise<ApiResult<AppState>> {
    const parsed = ManagerApiSchemas.moveBinding.request.safeParse(request)
    if (!parsed.success) return failure('INVALID_REQUEST')
    const { expectedRevision, bindingId, anchorId, position } = parsed.data
    return this.edit(expectedRevision, (state) => {
      const reordered = moveBindingOrder(state.portBindings, bindingId, anchorId, position)
      if (reordered === null) return failure('NOT_FOUND', true)
      if (reordered === state.portBindings) return changed(false)
      state.portBindings = reordered
      return changed(true)
    })
  }

  async renameBindingGroup(request: Request<'renameBindingGroup'>): Promise<ApiResult<AppState>> {
    const parsed = ManagerApiSchemas.renameBindingGroup.request.safeParse(request)
    if (!parsed.success) return failure('INVALID_REQUEST')
    const { expectedRevision, from, to } = parsed.data
    return this.edit(expectedRevision, (state) => {
      const result = renameBindingGroup(state.portBindings, from, to)
      if (result === 'NOT_FOUND' || result === 'GROUP_DUPLICATE') return failure(result, result === 'NOT_FOUND')
      return changed(result === 'renamed')
    })
  }

  private async edit(expectedRevision: number, edit: Edit): Promise<ApiResult<AppState>> {
    if ((await this.repository.read()).revision !== expectedRevision) return failure('REVISION_CONFLICT', true)
    let skipped: ApiResult<AppState> | undefined
    const saved = await this.repository.mutate(expectedRevision, (state) => {
      const result = edit(state)
      if (!result.ok || !result.value) {
        skipped = result.ok ? { ok: true, value: state } : result
        // The serialized repository aborts rejected edits and no-ops without writing a revision.
        throw new Error('Binding edit skipped')
      }
      return state
    })
    return skipped ?? saved
  }
}
