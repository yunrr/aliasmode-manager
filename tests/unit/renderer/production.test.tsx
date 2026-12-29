import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RendererEntry } from '../../../src/renderer/Entry'
import { createDemoAdapter, createDemoState } from '../../../src/renderer/demo'
import { safeError, type ApiResult, type ManagerApi, type ManagerStateDto } from '../../../src/shared/contracts'

const resolveOk = <T,>(value: T): ApiResult<T> => ({ ok: true, value })
const dialog = () => within(screen.getByRole('dialog'))
const nav = (name: string) => screen.getByRole('button', { name })
function bridge(api: Partial<ManagerApi> = {}, scenario: Parameters<typeof createDemoAdapter>[0] = 'normal') {
  const fake = createDemoAdapter(scenario)
  const implementation = { ...fake, getState: vi.fn(fake.getState), getStandalone: vi.fn(fake.getStandalone), manageStandalone: vi.fn(fake.manageStandalone),
    saveSubscription: vi.fn(fake.saveSubscription), deleteSubscription: vi.fn(fake.deleteSubscription), updateSubscriptions: vi.fn(fake.updateSubscriptions), ...api }
  Object.defineProperty(window, 'managerApi', { configurable: true, value: implementation })
  return implementation
}
afterEach(() => Reflect.deleteProperty(window, 'managerApi'))

const url = 'https://feed.example/synthetic?opaque=not-a-credential'
const mutex = () => {
  let settle!: (value: ApiResult<ManagerStateDto>) => void
  const promise = new Promise<ApiResult<ManagerStateDto>>(resolve => { settle = resolve })
  return { promise, settle }
}

describe('desktop entry and independent subscriptions', () => {
  it('only reads state at startup, fails closed without synthetic fallback, and retries on explicit action', async () => {
    const pending = mutex()
    const getState = vi.fn<ManagerApi['getState']>().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(resolveOk(createDemoState()))
    const api = bridge({ getState })
    render(<RendererEntry />)
    expect(nav('添加端口')).toBeDisabled()
    await act(async () => pending.settle({ ok: false, error: safeError('NOT_READY', 'storage', 'synthetic private failure') }))
    expect(screen.getByRole('alert')).toHaveTextContent('暂时无法载入')
    expect(screen.queryByText('synthetic private failure')).not.toBeInTheDocument()
    expect(screen.queryByText('合成数据 · 交互预览')).not.toBeInTheDocument()
    expect(api.updateSubscriptions).not.toHaveBeenCalled()
    expect(api.manageStandalone).not.toHaveBeenCalled()
    await userEvent.setup().click(nav('重新载入工作空间'))
    expect(await screen.findByRole('button', { name: '编辑端口 10808' })).toBeVisible()
    expect(getState).toHaveBeenCalledTimes(2)
  })

  it('uses a write-only field, clears it synchronously, omits the URL on rename, and never initiates background updates', async () => {
    const api = bridge({}, 'empty')
    const user = userEvent.setup()
    render(<RendererEntry />)
    await user.click(nav('订阅管理'))
    await user.click(await screen.findByRole('button', { name: '添加第一条订阅' }))
    const field = dialog().getByLabelText('HTTPS 订阅链接')
    expect(field).toHaveAttribute('type', 'password')
    expect(field).toHaveAttribute('autocomplete', 'off')
    fireEvent.change(field, { target: { value: 'http://bad.example/invalid' } })
    fireEvent.change(dialog().getByLabelText('订阅名称'), { target: { value: '  合成订阅  ' } })
    await user.click(dialog().getByRole('button', { name: '添加并读取' }))
    expect(field).toHaveValue('')
    expect(api.saveSubscription).not.toHaveBeenCalled()
    expect(dialog().getByRole('alert')).toHaveTextContent('HTTPS')
    fireEvent.change(field, { target: { value: url } })
    await user.click(dialog().getByRole('button', { name: '添加并读取' }))
    expect(api.saveSubscription).toHaveBeenCalledExactlyOnceWith({ expectedRevision: 0, subscriptionName: '合成订阅', url })
    await user.click(await screen.findByRole('button', { name: '编辑 合成订阅' }))
    const editField = dialog().getByLabelText('新订阅链接（可选）')
    expect(editField).toHaveValue('')
    expect(editField).toHaveAccessibleDescription(/更换链接可能影响已有绑定/)
    fireEvent.change(dialog().getByLabelText('订阅名称'), { target: { value: '合成改名' } })
    await user.click(dialog().getByRole('button', { name: '保存订阅' }))
    const saved = await api.getState()
    if (!saved.ok) throw new Error('synthetic fixture unavailable')
    expect(api.saveSubscription).toHaveBeenLastCalledWith({ expectedRevision: 1, id: saved.value.sources[0].id, subscriptionName: '合成改名' })
    expect(await screen.findByRole('heading', { name: '合成改名' })).toBeVisible()
    expect(screen.getByRole('region', { name: '订阅列表' })).toHaveTextContent('1 个节点')
    expect(screen.queryByText(url)).not.toBeInTheDocument()
    expect(api.updateSubscriptions).not.toHaveBeenCalled()
    expect(api.manageStandalone).not.toHaveBeenCalled()
  })

  it('keeps a failed replacement recoverable without retaining the link and prevents duplicate actions in flight', async () => {
    const pending = mutex()
    const saveSubscription = vi.fn<ManagerApi['saveSubscription']>().mockReturnValue(pending.promise)
    const api = bridge({ saveSubscription })
    const user = userEvent.setup()
    render(<RendererEntry />)
    await user.click(nav('订阅管理'))
    const edit = await screen.findByRole('button', { name: /编辑 Northstar/ })
    await user.click(edit)
    const field = dialog().getByLabelText('新订阅链接（可选）')
    fireEvent.change(field, { target: { value: url } })
    const save = dialog().getByRole('button', { name: '保存订阅' })
    await user.click(save)
    expect(field).toHaveValue('')
    expect(save).toBeDisabled()
    expect(saveSubscription).toHaveBeenCalledExactlyOnceWith({ expectedRevision: 12, id: createDemoState().sources[0].id, url })
    await user.keyboard('{Escape}')
    expect(screen.getByRole('dialog')).toBeVisible()
    await act(async () => pending.settle({ ok: false, error: safeError('SUBSCRIPTION_FETCH', 'subscription', url) }))
    expect(dialog().getByRole('alert')).not.toHaveTextContent(url)
    expect(field).toHaveValue('')
    expect(save).toBeEnabled()
    await user.keyboard('{Escape}')
    expect(edit).toHaveFocus()
    expect(api.updateSubscriptions).not.toHaveBeenCalled()
  })

  it('omits unchanged masked subscription names on no-op and URL replacement, but submits a real rename', async () => {
    const state = createDemoState()
    const masked = '订阅名称已隐藏'
    const [first, second, archive] = state.sources
    const firstMasked = { ...first, subscriptionName: masked }
    const secondMasked = { ...second, subscriptionName: masked }
    const initial = { ...state, sources: [firstMasked, secondMasked, archive] }
    const replaced = { ...initial, revision: 13, sources: [firstMasked, { ...secondMasked, lastReadAt: '2026-07-01T12:00:00.000Z' }, archive] }
    const name = '独立合成改名'
    const saveSubscription = vi.fn<ManagerApi['saveSubscription']>()
      .mockResolvedValueOnce(resolveOk(initial))
      .mockResolvedValueOnce(resolveOk(replaced))
      .mockResolvedValueOnce(resolveOk({ ...replaced, revision: 14, sources: [firstMasked, { ...secondMasked, subscriptionName: name }, archive] }))
    bridge({ getState: async () => resolveOk(initial), saveSubscription })
    const user = userEvent.setup()
    render(<RendererEntry />)
    await user.click(nav('订阅管理'))
    const edit = () => screen.getAllByRole('button', { name: `编辑 ${masked}` })
    const nameField = () => dialog().getByLabelText('订阅名称')
    const linkField = () => dialog().getByLabelText('新订阅链接（可选）')
    const save = () => user.click(dialog().getByRole('button', { name: '保存订阅' }))

    await user.click((await screen.findAllByRole('button', { name: `编辑 ${masked}` }))[0])
    expect(nameField()).toHaveValue(masked)
    await save()
    expect(saveSubscription.mock.calls[0]?.[0]).toStrictEqual({ expectedRevision: 12, id: first.id })
    expect(await screen.findByText('订阅未更改。')).toBeVisible()

    await user.click(edit()[1])
    expect(linkField()).toHaveValue('')
    fireEvent.change(nameField(), { target: { value: ` ${masked} ` } })
    const link = linkField()
    fireEvent.change(link, { target: { value: url } })
    await save()
    expect(saveSubscription.mock.calls[1]?.[0]).toStrictEqual({ expectedRevision: 12, id: second.id, url })
    expect(link).toHaveValue('')
    expect(await screen.findByText(/节点目录已更新/)).toBeVisible()

    await user.click(edit()[1])
    expect(linkField()).toHaveValue('')
    fireEvent.change(nameField(), { target: { value: '  ' } })
    await save()
    expect(dialog().getByRole('alert')).toHaveTextContent('请输入订阅名称')
    expect(saveSubscription).toHaveBeenCalledTimes(2)
    fireEvent.change(nameField(), { target: { value: name } })
    await save()
    expect(saveSubscription).toHaveBeenNthCalledWith(3, { expectedRevision: 13, id: second.id, subscriptionName: name })
    expect(await screen.findByRole('heading', { name })).toBeVisible()
    expect(edit()).toHaveLength(1)
  })

  it('omits masked name and description, submits intentional replacement and clearing, and rejects an oversized description', async () => {
    const state = createDemoState()
    const masked = '标签内容已隐藏'
    const maskedDescription = '描述内容已隐藏'
    const [binding, ...rest] = state.portBindings
    const snapshot = (revision: number, port: number, label: string, description = maskedDescription) => ({
      ...state, revision, portBindings: [{ ...binding, port, label, ...(description ? { description } : {}) }, ...rest],
    })
    const initial = snapshot(12, 10808, masked)
    const retag = '合成名称'
    const description = '合成用途说明'
    const cleared = snapshot(15, 11808, '', '')
    const draft = { port: 11810, label: '', nodeId: null }
    const added = { ...cleared, revision: 16, portBindings: [...cleared.portBindings, { ...draft, id: '00000000-0000-4000-8000-000000000999', draftTarget: null }] }
    const saveBinding = vi.fn<ManagerApi['saveBinding']>()
      .mockResolvedValueOnce(resolveOk(initial))
      .mockResolvedValueOnce(resolveOk(snapshot(13, 11808, masked)))
      .mockResolvedValueOnce(resolveOk(snapshot(14, 11808, retag, description)))
      .mockResolvedValueOnce(resolveOk(cleared))
      .mockResolvedValueOnce(resolveOk(added))
    bridge({ getState: async () => resolveOk(initial), saveBinding })
    const user = userEvent.setup()
    render(<RendererEntry />)
    const identity = { id: binding.id, nodeId: binding.nodeId }
    const labelField = () => dialog().getByLabelText('端口名称')
    const descriptionField = () => dialog().getByRole('textbox', { name: /^端口描述$/ })
    const save = () => user.click(dialog().getByRole('button', { name: '保存草稿端口' }))

    await user.click(await screen.findByRole('button', { name: '编辑端口 10808' }))
    expect(labelField()).toHaveValue(masked)
    expect(descriptionField()).toHaveValue(maskedDescription)
    await save()
    expect(saveBinding.mock.calls[0]?.[0]).toStrictEqual({ expectedRevision: 12, deferApply: true, binding: { ...identity, port: 10808 } })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    await user.click(nav('编辑端口 10808'))
    fireEvent.change(dialog().getByRole('spinbutton'), { target: { value: '11808' } })
    fireEvent.change(labelField(), { target: { value: ` ${masked} ` } })
    fireEvent.change(descriptionField(), { target: { value: ` ${maskedDescription} ` } })
    await save()
    expect(saveBinding.mock.calls[1]?.[0]).toStrictEqual({ expectedRevision: 12, deferApply: true, binding: { ...identity, port: 11808 } })

    await user.click(await screen.findByRole('button', { name: '编辑端口 11808' }))
    expect(labelField()).toHaveValue(masked)
    fireEvent.change(labelField(), { target: { value: ` ${retag} ` } })
    fireEvent.change(descriptionField(), { target: { value: 'x'.repeat(1025) } })
    await save()
    expect(descriptionField()).toBeInvalid()
    expect(dialog().getByRole('alert')).toHaveTextContent('端口描述最多 1024 个字符。')
    expect(saveBinding).toHaveBeenCalledTimes(2)
    fireEvent.change(descriptionField(), { target: { value: ` ${description} ` } })
    await save()
    expect(saveBinding).toHaveBeenNthCalledWith(3, { expectedRevision: 13, deferApply: true, binding: { ...identity, port: 11808, label: retag, description } })
    expect(await screen.findByText(retag)).toBeVisible()
    expect(screen.getByText(description)).toBeVisible()

    await user.click(nav('编辑端口 11808'))
    await user.clear(labelField())
    await user.clear(descriptionField())
    await save()
    expect(saveBinding).toHaveBeenNthCalledWith(4, { expectedRevision: 14, deferApply: true, binding: { ...identity, port: 11808, label: '', description: '' } })
    expect(await screen.findByText('未命名端口')).toBeVisible()
    expect(screen.queryByText(description)).not.toBeInTheDocument()

    await user.click(nav('添加端口'))
    fireEvent.change(dialog().getByRole('spinbutton'), { target: { value: String(draft.port) } })
    await user.click(dialog().getByRole('button', { name: '添加空端口' }))
    expect(saveBinding).toHaveBeenNthCalledWith(5, { expectedRevision: 15, deferApply: true, binding: draft })
    expect(await screen.findByRole('button', { name: `编辑端口 ${draft.port}` })).toBeVisible()
  })

  it.each(['applied', 'failed'] as const)('keeps browsing and form editing available while a saved change is pending, then reports %s', async outcome => {
    const state = createDemoState()
    let settle!: (value: Awaited<ReturnType<ManagerApi['waitBindingApply']>>) => void
    const completion = new Promise<Awaited<ReturnType<ManagerApi['waitBindingApply']>>>(resolve => { settle = resolve })
    const waitBindingApply = vi.fn<ManagerApi['waitBindingApply']>().mockReturnValue(completion)
    const saveBinding = vi.fn<ManagerApi['saveBinding']>().mockResolvedValue(resolveOk({
      ...state, revision: 13, bindingApply: { outcome: 'pending', issue: null },
    }))
    const getStandalone = vi.fn(createDemoAdapter().getStandalone)
    bridge({ saveBinding, waitBindingApply, getStandalone })
    const user = userEvent.setup()
    render(<RendererEntry />)
    await user.click(await screen.findByRole('button', { name: '编辑端口 10808' }))
    await user.click(dialog().getByRole('button', { name: '保存草稿端口' }))
    await screen.findByText(/端口 10808 已保存；正在应用/)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(waitBindingApply).toHaveBeenCalledExactlyOnceWith({ expectedRevision: 13 })
    await user.click(nav('编辑端口 10809'))
    expect(dialog().getByRole('textbox', { name: '端口名称' })).toBeEnabled()
    expect(dialog().getByRole('button', { name: '保存草稿端口' })).toBeDisabled()
    expect(dialog().getByRole('status')).toHaveTextContent('正在应用上一次保存的端口配置')
    await user.click(dialog().getByRole('button', { name: '取消' }))
    const reads = getStandalone.mock.calls.length
    await act(async () => settle(resolveOk(outcome === 'applied'
      ? { outcome, issue: null } : { outcome, issue: 'occupied' })))
    if (outcome === 'failed') expect(await screen.findByRole('alert')).toHaveTextContent('未能应用独立端口配置')
    else expect(await screen.findByText(/端口 10808 已保存；独立端口配置已应用/)).toBeVisible()
    await waitFor(() => expect(getStandalone.mock.calls.length).toBeGreaterThan(reads))
    await user.click(nav('编辑端口 10809'))
    expect(dialog().getByRole('button', { name: '保存草稿端口' })).toBeEnabled()
    expect(saveBinding).toHaveBeenCalledTimes(1)
  })

  it.each(['failed', 'missing', 'different revision'] as const)('reopens a saved pending apply and handles %s without replaying a receipt', async outcome => {
    let state = createDemoState()
    const revision = state.revision + 1
    type ApplyResult = Awaited<ReturnType<ManagerApi['waitBindingApply']>>
    let settle!: (value: ApplyResult) => void
    const completion = new Promise<ApplyResult>(resolve => { settle = resolve })
    const waitBindingApply = vi.fn<ManagerApi['waitBindingApply']>().mockReturnValue(completion)
    const getStandalone = vi.fn(createDemoAdapter().getStandalone)
    bridge({
      getState: async () => resolveOk(state),
      getStandalone,
      saveBinding: async () => {
        state = { ...state, revision }
        return resolveOk({ ...state, bindingApply: { outcome: 'pending', issue: null } })
      },
      waitBindingApply,
    })
    const user = userEvent.setup()
    const firstWindow = render(<RendererEntry />)
    await user.click(await screen.findByRole('button', { name: '编辑端口 10808' }))
    await user.click(dialog().getByRole('button', { name: '保存草稿端口' }))
    await screen.findByText(/端口 10808 已保存；正在应用/)
    expect(waitBindingApply).toHaveBeenCalledExactlyOnceWith({ expectedRevision: revision })
    firstWindow.unmount()
    expect(Object.values(localStorage)).toEqual([String(revision)])

    if (outcome === 'different revision') state = { ...state, revision: revision + 1 }
    const reopened = render(<RendererEntry />)
    if (outcome === 'different revision') {
      await screen.findByRole('button', { name: '编辑端口 10809' })
      expect(waitBindingApply).toHaveBeenCalledTimes(1)
    } else {
      await screen.findByText(/端口配置已保存；正在应用/)
      expect(waitBindingApply).toHaveBeenNthCalledWith(2, { expectedRevision: revision })
      await user.click(nav('编辑端口 10809'))
      expect(dialog().getByRole('button', { name: '保存草稿端口' })).toBeDisabled()
      await user.click(dialog().getByRole('button', { name: '取消' }))
    }
    const reads = getStandalone.mock.calls.length
    await act(async () => settle(outcome === 'missing'
      ? { ok: false, error: safeError('NOT_FOUND', 'standalone', '') }
      : resolveOk({ outcome: 'failed', issue: 'occupied' })))
    if (outcome === 'failed') {
      expect(await screen.findByRole('alert')).toHaveTextContent('至少一个本地端口不可用')
      await waitFor(() => expect(getStandalone.mock.calls.length).toBeGreaterThan(reads))
    } else expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(localStorage.length).toBe(0)
    await user.click(nav('编辑端口 10809'))
    expect(dialog().getByRole('button', { name: '保存草稿端口' })).toBeEnabled()
    reopened.unmount()

    const requests = waitBindingApply.mock.calls.length
    render(<RendererEntry />)
    await screen.findByRole('button', { name: '编辑端口 10809' })
    expect(waitBindingApply).toHaveBeenCalledTimes(requests)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('updates a single source or all on request, preserving failed counts/timestamps and showing per-source outcomes', async () => {
    const api = bridge()
    const user = userEvent.setup()
    render(<RendererEntry />)
    await user.click(nav('订阅管理'))
    const archive = (await screen.findByRole('heading', { name: /Archive/ })).closest('li')!
    const oldTime = archive.querySelector('time')?.dateTime
    expect(api.updateSubscriptions).not.toHaveBeenCalled()
    await user.click(nav('更新全部'))
    expect(await screen.findByText(/成功 2 项，失败 1 项/)).toBeVisible()
    expect(archive).toHaveTextContent('已保留上次数据')
    expect(archive.querySelector('time')?.dateTime).toBe(oldTime)
    expect(api.updateSubscriptions).toHaveBeenNthCalledWith(1, { expectedRevision: 12 })
    await user.click(within(archive).getByRole('button', { name: /更新 Archive/ }))
    expect(await screen.findByText(/成功 0 项，失败 1 项/)).toBeVisible()
    expect(api.updateSubscriptions).toHaveBeenNthCalledWith(2, { expectedRevision: 13, id: createDemoState().sources[2].id })
    expect(archive.querySelector('time')?.dateTime).toBe(oldTime)
    expect(api.manageStandalone).not.toHaveBeenCalled()
  })

  it('confirms deletion, protects in-use sources, keeps the dialog recoverable, and updates the directory on success', async () => {
    const api = bridge()
    const user = userEvent.setup()
    render(<RendererEntry />)
    await user.click(nav('订阅管理'))
    await user.click(await screen.findByRole('button', { name: /删除 Archive/ }))
    await user.keyboard('{Escape}')
    expect(api.deleteSubscription).not.toHaveBeenCalled()
    await user.keyboard('{Enter}')
    await user.click(dialog().getByRole('button', { name: '确认删除订阅' }))
    expect(await dialog().findByRole('alert')).toHaveTextContent('先改绑')
    await user.keyboard('{Escape}')
    await user.click(nav('端口分配'))
    await user.click(nav('删除端口 10811'))
    await user.click(dialog().getByRole('button', { name: '确认删除草稿' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await user.click(nav('订阅管理'))
    await user.click(screen.getByRole('button', { name: /删除 Archive/ }))
    await user.click(dialog().getByRole('button', { name: '确认删除订阅' }))
    await screen.findByText(/已删除订阅/)
    expect(screen.queryByRole('heading', { name: /Archive/ })).not.toBeInTheDocument()
  })

  it('renders hostile names only as text and keeps the skip link on the trusted URL', async () => {
    const data = createDemoState(10_000)
    data.sources[0].subscriptionName = '<svg onload=bad()>'
    bridge({ getState: async () => resolveOk(data) })
    const user = userEvent.setup()
    render(<RendererEntry />)
    await screen.findByRole('button', { name: '编辑端口 10808' })
    const before = window.location.href
    await user.tab()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('main')).toHaveFocus()
    expect(window.location.href).toBe(before)
    await user.click(nav('节点目录'))
    const table = screen.getByRole('table', { name: '节点状态与引用' })
    expect(table).toHaveAttribute('aria-rowcount', '10001')
    expect(within(table).getAllByRole('row').length).toBeLessThan(35)
    expect(screen.getByRole('button', { name: /^<svg onload/ })).toBeVisible()
    expect(document.querySelector('svg[onload]')).toBeNull()
  })
})
