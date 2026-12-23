import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { ManagerView } from '../../../src/renderer/App'
import { createDemoAdapter, createDemoState } from '../../../src/renderer/demo'
import { safeError, type ApiResult, type ManagerApi, type ManagerStateDto } from '../../../src/shared/contracts'

const fixtureUrl = 'https://feed.example/fixture?opaque=synthetic'
const alternateUrl = 'https://next.example/fixture'
const sourceName = 'Northstar · 北辰'
const nav = (name: string) => screen.getByRole('button', { name })
const dialog = () => within(screen.getByRole('dialog'))
const quickLink = () => screen.getByLabelText('粘贴订阅链接', { exact: true })
const row = (name: string) => screen.getByRole('heading', { name }).closest('li')!
const ok = (value: ManagerStateDto): ApiResult<ManagerStateDto> => ({ ok: true, value })
const windowFocus = () => act(async () => { window.dispatchEvent(new Event('focus')) })

async function visit(adapter: ManagerApi) {
  render(<ManagerView adapter={adapter} mode="desktop" />)
  fireEvent.click(nav('订阅管理'))
  await screen.findByRole('form', { name: '快速添加订阅' })
}

function scheduledState() {
  const state = createDemoState()
  state.sources[0].autoUpdateMinutes = 30
  return state
}

function deferredState() {
  let resolve!: (result: ApiResult<ManagerStateDto>) => void
  const promise = new Promise<ApiResult<ManagerStateDto>>(done => { resolve = done })
  return { promise, resolve }
}

describe('SR1 subscription management', () => {
  it('adds from only a pasted link by keyboard; omits preferences, clears the secret, and gives unique default names', async () => {
    const adapter = createDemoAdapter('empty')
    const save = vi.spyOn(adapter, 'saveSubscription')
    const getState = vi.spyOn(adapter, 'getState')
    const updates = vi.spyOn(adapter, 'updateSubscriptions')
    const user = userEvent.setup()
    await visit(adapter)
    const link = quickLink()
    expect(link).toHaveAttribute('type', 'password')
    expect(link).toHaveAttribute('autocomplete', 'off')
    fireEvent.change(link, { target: { value: 'https://user:synthetic@feed.example/' } })
    await user.click(nav('快速添加'))
    expect(link).toHaveValue('')
    expect(link).toHaveFocus()
    expect(link).toHaveAccessibleDescription(/有效的公网 HTTPS/)
    expect(save).not.toHaveBeenCalled()

    fireEvent.change(link, { target: { value: ` ${fixtureUrl} ` } })
    await user.keyboard('{Enter}')
    expect(link).toHaveValue('')
    expect(save).toHaveBeenCalledExactlyOnceWith({ expectedRevision: 0, url: fixtureUrl })
    await screen.findByRole('heading', { name: '订阅 1' })
    expect(row('订阅 1')).toHaveTextContent('自动更新关闭')
    expect(screen.queryByText(fixtureUrl, { exact: false })).not.toBeInTheDocument()
    fireEvent.change(link, { target: { value: alternateUrl } })
    await user.click(nav('快速添加'))
    await screen.findByRole('heading', { name: '订阅 2' })
    expect(save).toHaveBeenNthCalledWith(2, { expectedRevision: 1, url: alternateUrl })
    await windowFocus()
    expect(getState).toHaveBeenCalledTimes(1)
    expect(updates).not.toHaveBeenCalled()

    await user.click(nav('添加订阅'))
    const advanced = dialog().getByLabelText('HTTPS 订阅链接')
    expect(advanced).toHaveFocus()
    expect(advanced).toHaveValue('')
    await user.selectOptions(dialog().getByLabelText('自动更新'), '1440')
    fireEvent.change(advanced, { target: { value: 'https://third.example/fixture' } })
    await user.click(dialog().getByRole('button', { name: '添加并读取' }))
    expect(save).toHaveBeenNthCalledWith(3, { expectedRevision: 2, url: 'https://third.example/fixture', autoUpdateMinutes: 1440 })
    await screen.findByRole('heading', { name: '订阅 3' })
    expect(row('订阅 3')).toHaveTextContent('自动更新每 1 天')
  })

  it('shows used and total separately from expiry and node eligibility, and preserves failed metadata', async () => {
    const adapter = createDemoAdapter()
    const update = vi.spyOn(adapter, 'updateSubscriptions')
    await visit(adapter)
    const northstar = row(sourceName)
    const meridian = row('Meridian · 子午线')
    const archive = row('Archive · 存档')
    const timestamps = () => [...archive.querySelectorAll('time')].map(time => time.dateTime)
    const before = timestamps()
    expect(northstar).toHaveTextContent(/已用 20 GiB\s*\/\s*总额 100 GiB/)
    expect(northstar.querySelector('time[datetime="2099-04-30T12:00:00.000Z"]')).not.toBeNull()
    expect(northstar).toHaveTextContent('1 个不可新绑定')
    expect(archive).toHaveTextContent('已用未提供 / 总额未提供')
    fireEvent.click(nav('更新全部'))
    expect(await screen.findByText(/成功 2 项，失败 1 项.*其中 1 项跳过了部分条目/)).toBeVisible()
    expect(northstar).toHaveTextContent('已更新')
    expect(meridian).toHaveTextContent('跳过 2 项')
    expect(meridian).toHaveTextContent('已更新 · 部分条目已跳过')
    expect(archive).toHaveTextContent('更新失败 · 已保留上次数据')
    expect(update).toHaveBeenCalledExactlyOnceWith({ expectedRevision: 12 })
    expect(timestamps()).toEqual(before)
  })

  it('renders partial and extreme numeric metadata without assuming missing upload or a valid timestamp', async () => {
    const state = createDemoState()
    state.sources[0].usage = { download: 0, total: 1024, expire: 0 }
    state.sources[1].usage = { expire: Number.MAX_SAFE_INTEGER }
    await visit({ ...createDemoAdapter(), getState: async () => ok(state) })
    expect(row(sourceName)).toHaveTextContent('已用未提供 / 总额 1 KiB')
    expect(row(sourceName)).toHaveTextContent('下载 0 B')
    expect(row(sourceName)).toHaveTextContent('已到期')
    expect(row('Meridian · 子午线')).toHaveTextContent('日期不可用')
  })

  it('saves only changed scheduling preferences, keeps URL and metadata, and stops read-only synchronization when disabled', async () => {
    const adapter = createDemoAdapter()
    const save = vi.spyOn(adapter, 'saveSubscription')
    const read = vi.spyOn(adapter, 'getState')
    const updates = vi.spyOn(adapter, 'updateSubscriptions')
    await visit(adapter)
    const originalRead = row(sourceName).querySelector('time')?.dateTime
    fireEvent.click(nav(`编辑 ${sourceName}`))
    expect(dialog().getByLabelText('新订阅链接（可选）')).toHaveValue('')
    expect(dialog().getByLabelText('自动更新')).toHaveValue('0')
    fireEvent.change(dialog().getByLabelText('自动更新'), { target: { value: '30' } })
    fireEvent.click(dialog().getByRole('button', { name: '保存订阅' }))
    await screen.findByText('已保存订阅设置。')
    const id = createDemoState().sources[0].id
    expect(save).toHaveBeenNthCalledWith(1, { expectedRevision: 12, id, autoUpdateMinutes: 30 })
    expect(row(sourceName).querySelector('time')?.dateTime).toBe(originalRead)
    await windowFocus()
    expect(read).toHaveBeenCalledTimes(2)
    fireEvent.click(nav(`编辑 ${sourceName}`))
    expect(dialog().getByLabelText('自动更新')).toHaveValue('30')
    fireEvent.change(dialog().getByLabelText('自动更新'), { target: { value: '0' } })
    fireEvent.click(dialog().getByRole('button', { name: '保存订阅' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(save).toHaveBeenNthCalledWith(2, { expectedRevision: 13, id, autoUpdateMinutes: 0 })
    expect(row(sourceName)).toHaveTextContent('自动更新关闭')
    expect(row(sourceName)).toHaveTextContent('已用 20 GiB')
    await windowFocus()
    expect(read).toHaveBeenCalledTimes(2)
    expect(updates).not.toHaveBeenCalled()
  })

  it('reads committed snapshots on idle intervals and focus without rolling back to an older revision', async () => {
    const initial = scheduledState()
    const pending = deferredState()
    const latest = structuredClone(initial)
    latest.revision++
    latest.sources[0].lastReadAt = '2026-09-01T12:00:00.000Z'
    latest.sources[0].skippedCount = 3
    const read = vi.fn<ManagerApi['getState']>().mockResolvedValueOnce(ok(initial)).mockReturnValueOnce(pending.promise).mockResolvedValue(ok(initial))
    const adapter = { ...createDemoAdapter(), getState: read }
    const updates = vi.spyOn(adapter, 'updateSubscriptions')
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      await visit(adapter)
      await act(async () => { vi.advanceTimersByTime(60_000) })
      expect(read).toHaveBeenCalledTimes(2)
      await windowFocus()
      expect(read).toHaveBeenCalledTimes(2)
      await act(async () => pending.resolve(ok(latest)))
      expect(row(sourceName)).toHaveTextContent('跳过 3 项')
      await windowFocus()
      expect(read).toHaveBeenCalledTimes(3)
      expect(row(sourceName).querySelector('time')?.dateTime).toBe(latest.sources[0].lastReadAt)
      expect(updates).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not apply a focus read across an edit; conflicts require explicit reload and never replay a draft or URL', async () => {
    const initial = scheduledState()
    const refreshed = structuredClone(initial)
    refreshed.revision++
    refreshed.sources[0].lastReadAt = '2026-09-01T12:00:00.000Z'
    const pending = deferredState()
    const read = vi.fn<ManagerApi['getState']>().mockResolvedValueOnce(ok(initial)).mockReturnValueOnce(pending.promise).mockResolvedValue(ok(refreshed))
    const save = vi.fn<ManagerApi['saveSubscription']>().mockResolvedValue({ ok: false, error: safeError('REVISION_CONFLICT', 'validation', '') })
    await visit({ ...createDemoAdapter(), getState: read, saveSubscription: save })
    await windowFocus()
    fireEvent.click(nav(`编辑 ${sourceName}`))
    const name = dialog().getByLabelText('订阅名称')
    const field = dialog().getByLabelText('新订阅链接（可选）')
    fireEvent.change(name, { target: { value: '合成草稿' } })
    fireEvent.change(field, { target: { value: fixtureUrl } })
    await act(async () => pending.resolve(ok(refreshed)))
    await windowFocus()
    expect(read).toHaveBeenCalledTimes(2)
    expect(name).toHaveValue('合成草稿')
    expect(field).toHaveValue(fixtureUrl)
    fireEvent.click(dialog().getByRole('button', { name: '保存订阅' }))
    expect(field).toHaveValue('')
    expect(save).toHaveBeenCalledExactlyOnceWith({ expectedRevision: 12, id: initial.sources[0].id, subscriptionName: '合成草稿', url: fixtureUrl })
    expect(await dialog().findByRole('alert')).toHaveTextContent('重新载入')
    expect(dialog().queryByRole('button', { name: '保存订阅' })).not.toBeInTheDocument()
    await windowFocus()
    expect(read).toHaveBeenCalledTimes(2)
    fireEvent.click(dialog().getByRole('button', { name: '关闭并重新载入' }))
    await waitFor(() => expect(row(sourceName).querySelector('time')?.dateTime).toBe(refreshed.sources[0].lastReadAt))
    expect(read).toHaveBeenCalledTimes(3)
    expect(save).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('合成草稿')).not.toBeInTheDocument()
    expect(screen.queryByText(fixtureUrl, { exact: false })).not.toBeInTheDocument()
  })
})
