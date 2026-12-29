import { describe, expect, it, vi } from 'vitest'
import { createCommittedRepository, createManagerApi } from '../../../src/main/bindings/manager-api.js'
import type { ApplyBindingChanges } from '../../../src/main/standalone/controller.js'
import { deferred, fakeStandalone, harness, id, seed, value } from './fixture.js'

async function setup() {
  const initial = seed()
  const binding = { id: id(9), nodeId: id(2), port: 21001, label: '' }
  initial.portBindings.push(binding)
  const h = await harness(initial)
  const standalone = {
    ...fakeStandalone(),
    applyBindingChanges: vi.fn<ApplyBindingChanges>().mockResolvedValue({ outcome: 'applied', issue: null }),
  }
  let window = new AbortController()
  const app = createManagerApi({
    repository: createCommittedRepository(h.backing, h.snapshot),
    loadSubscription: vi.fn(),
    standalone,
    getWindowSignal: () => window.signal,
  })
  await app.boot()
  return { ...h, ...app, binding, standalone, replaceWindow: () => { window.abort(); window = new AbortController() } }
}

describe('deferred listener application', () => {
  it('acknowledges the durable save while native application is still blocked', async () => {
    const h = await setup()
    const write = deferred<void>()
    const apply = deferred<Awaited<ReturnType<ApplyBindingChanges>>>()
    const writeAtomic = h.files.writeAtomic.getMockImplementation()!
    h.files.writeAtomic.mockImplementationOnce(async (path, bytes) => {
      await write.promise
      await writeAtomic(path, bytes)
    })
    h.standalone.applyBindingChanges.mockReturnValueOnce(apply.promise)
    const reply = vi.fn()
    const saving = h.api.saveBinding({ expectedRevision: 0, binding: { ...h.binding, port: 21100 }, deferApply: true }).then(reply)
    try {
      await vi.waitFor(() => expect(h.files.writeAtomic).toHaveBeenCalledTimes(2))
      expect(value(await h.api.getState()).revision).toBe(0)
      expect(reply).not.toHaveBeenCalled()
      expect(h.standalone.applyBindingChanges).not.toHaveBeenCalled()

      write.resolve()
      await vi.waitFor(() => expect(reply).toHaveBeenCalledExactlyOnceWith({
        ok: true,
        value: expect.objectContaining({ revision: 1, bindingApply: { outcome: 'pending', issue: null } }),
      }))
      expect((await h.open()).snapshot.portBindings[0].port).toBe(21100)
      expect(value(await h.api.getState()).revision).toBe(1)
      expect(await h.api.getStandalone()).toMatchObject({ ok: true })
      expect(h.standalone.applyBindingChanges).toHaveBeenCalledExactlyOnceWith(1, expect.any(AbortSignal))
    } finally {
      write.resolve()
      apply.resolve({ outcome: 'applied', issue: null })
      await saving
      await h.shutdown()
    }
  })

  it('keeps the legacy request open until native application completes', async () => {
    const h = await setup()
    const apply = deferred<Awaited<ReturnType<ApplyBindingChanges>>>()
    h.standalone.applyBindingChanges.mockReturnValueOnce(apply.promise)
    const reply = vi.fn()
    const saving = h.api.selectNode({ expectedRevision: 0, bindingId: h.binding.id, nodeId: id(3) }).then(reply)
    try {
      await vi.waitFor(() => expect(h.standalone.applyBindingChanges).toHaveBeenCalledOnce())
      expect((await h.open()).snapshot.portBindings[0].nodeId).toBe(id(3))
      expect(reply).not.toHaveBeenCalled()
    } finally {
      apply.resolve({ outcome: 'applied', issue: null })
      await saving
      await h.shutdown()
    }
    expect(reply).toHaveBeenCalledExactlyOnceWith({
      ok: true,
      value: expect.objectContaining({ revision: 1, bindingApply: { outcome: 'applied', issue: null } }),
    })
  })

  it('keeps one revision-bound apply across windows, contains native failure and releases the gate', async () => {
    const h = await setup()
    const apply = deferred<void>()
    h.standalone.applyBindingChanges.mockImplementationOnce(async () => {
      await apply.promise
      throw new Error('synthetic native diagnostic')
    })
    try {
      const saved = value(await h.api.selectNode({ expectedRevision: 0, bindingId: h.binding.id, nodeId: id(3), deferApply: true }))
      expect(saved).toMatchObject({ revision: 1, bindingApply: { outcome: 'pending', issue: null } })
      const signal = h.standalone.applyBindingChanges.mock.calls[0][1]
      h.replaceWindow()
      expect(signal.aborted).toBe(false)

      const receipt = { expectedRevision: saved.revision }
      const first = vi.fn()
      const waiting = h.api.waitBindingApply(receipt).then(first)
      expect(await h.api.waitBindingApply({ expectedRevision: 0 })).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } })
      expect(await h.api.manageStandalone({ action: 'stop' })).toMatchObject({ ok: false, error: { code: 'BUSY' } })
      expect(await h.api.deleteBinding({ ...receipt, bindingId: h.binding.id, deferApply: true }))
        .toMatchObject({ ok: false, error: { code: 'BUSY' } })
      expect(first).not.toHaveBeenCalled()
      expect(h.files.writeAtomic).toHaveBeenCalledTimes(2)
      expect(h.standalone.applyBindingChanges).toHaveBeenCalledOnce()

      apply.resolve()
      const failed = { ok: true, value: { outcome: 'failed', issue: 'launchFailed' } }
      await waiting
      expect(first).toHaveBeenCalledExactlyOnceWith(failed)
      expect(await h.api.waitBindingApply(receipt)).toEqual(failed)
      expect((await h.open()).snapshot.portBindings[0].nodeId).toBe(id(3))

      const deleted = value(await h.api.deleteBinding({ ...receipt, bindingId: h.binding.id, deferApply: true }))
      expect(deleted).toMatchObject({ revision: 2, portBindings: [], bindingApply: { outcome: 'pending', issue: null } })
      expect(value(await h.api.waitBindingApply({ expectedRevision: 2 }))).toEqual({ outcome: 'applied', issue: null })
      expect(await h.api.waitBindingApply(receipt)).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } })
      expect(h.standalone.applyBindingChanges.mock.calls.map(([revision]) => revision)).toEqual([1, 2])
    } finally {
      apply.resolve()
      await h.shutdown()
    }
  })

  it('preserves the exit barrier after acknowledging a deferred save', async () => {
    const h = await setup()
    const apply = deferred<Awaited<ReturnType<ApplyBindingChanges>>>()
    h.standalone.applyBindingChanges.mockReturnValueOnce(apply.promise)
    const closed = vi.fn()
    let shuttingDown: Promise<unknown> | undefined
    try {
      const saved = value(await h.api.saveBinding({ expectedRevision: 0, binding: { ...h.binding, port: 21100 }, deferApply: true }))
      expect(saved.bindingApply).toEqual({ outcome: 'pending', issue: null })
      const signal = h.standalone.applyBindingChanges.mock.calls[0][1]
      shuttingDown = h.shutdown().then(closed)
      expect(signal.aborted).toBe(true)
      expect(h.standalone.shutdown).toHaveBeenCalledOnce()
      expect(await h.api.manageStandalone({ action: 'stop' })).toMatchObject({ ok: false, error: { code: 'NOT_READY' } })
      expect(closed).not.toHaveBeenCalled()
      expect((await h.open()).snapshot.revision).toBe(1)
    } finally {
      apply.resolve({ outcome: 'failed', issue: 'cancelled' })
      await (shuttingDown ?? h.shutdown())
    }
    expect(closed).toHaveBeenCalledOnce()
  })
})
