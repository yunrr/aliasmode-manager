import { expect, it, vi } from 'vitest'
import { createDesktopAdapter } from '../../../src/renderer/adapter'
import { createDemoAdapter } from '../../../src/renderer/demo'
import { DEFAULT_PING_URL } from '../../../src/shared/ping-target'

it('opts desktop binding writes into deferral and forwards the new methods', async () => {
  const demo = createDemoAdapter('empty')
  const api = {
    ...demo,
    saveBinding: vi.fn(demo.saveBinding),
    selectNode: vi.fn(demo.selectNode),
    deleteBinding: vi.fn(demo.deleteBinding),
    waitBindingApply: vi.fn(demo.waitBindingApply),
    renameBindingGroup: vi.fn(demo.renameBindingGroup),
    setPingUrl: vi.fn(demo.setPingUrl),
  }
  const adapter = createDesktopAdapter(api)
  const save = { expectedRevision: 0, binding: { port: 4001, label: '', nodeId: null } }
  const bindingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const selection = { expectedRevision: 1, bindingId, nodeId: null }
  const deletion = { expectedRevision: 1, bindingId }
  const revision = { expectedRevision: 1 }
  const rename = { ...revision, from: '全部', to: '工作' }
  const target = { ...revision, url: DEFAULT_PING_URL }

  await adapter.saveBinding(save)
  await adapter.selectNode(selection)
  await adapter.deleteBinding(deletion)
  await adapter.waitBindingApply(revision)
  await adapter.renameBindingGroup(rename)
  await adapter.setPingUrl(target)
  expect(api.saveBinding).toHaveBeenCalledExactlyOnceWith({ ...save, deferApply: true })
  expect(api.selectNode).toHaveBeenCalledExactlyOnceWith({ ...selection, deferApply: true })
  expect(api.deleteBinding).toHaveBeenCalledExactlyOnceWith({ ...deletion, deferApply: true })
  expect(api.waitBindingApply).toHaveBeenCalledExactlyOnceWith(revision)
  expect(api.renameBindingGroup).toHaveBeenCalledExactlyOnceWith(rename)
  expect(api.setPingUrl).toHaveBeenCalledExactlyOnceWith(target)
})
