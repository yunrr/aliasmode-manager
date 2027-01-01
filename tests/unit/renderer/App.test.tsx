import { act, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ManagerView } from '../../../src/renderer/App'
import { PreviewEntry } from '../../../src/renderer/PreviewEntry'
import { createDemoAdapter, createDemoState } from '../../../src/renderer/demo'
import { filterNodes, pickerNodes } from '../../../src/renderer/model'
import { ManagerStateDtoSchema, safeError } from '../../../src/shared/contracts'

const dialog = () => within(screen.getByRole('dialog'))
const nav = (name: string) => screen.getByRole('button', { name })

describe('independent workspace and port drafts', () => {
  it('validates synthetic DTOs, including the virtualized 10k fixture, and filters names and subscription without locator fields', () => {
    for (const size of [120, 10_000]) expect(ManagerStateDtoSchema.safeParse(createDemoState(size)).success).toBe(true)
    const { nodes, sources } = createDemoState()
    const rows = pickerNodes(nodes, sources)
    expect(filterNodes(rows, 'mARina 01').map(row => row.name)).toEqual(['新加坡 · Marina 01'])
    expect(filterNodes(rows, 'mERiDian').every(row => row.sourceId === sources[1].id)).toBe(true)
    expect(filterNodes(rows, 'tokyo 02', sources[1].id)).toEqual([])
  })

  it('preserves synthetic metadata on omitted edits and does not expose a replacement URL', async () => {
    const adapter = createDemoAdapter()
    const { revision, sources: [source], portBindings: [binding] } = createDemoState()
    const request = { expectedRevision: revision, id: source.id }
    expect(await adapter.saveSubscription(request)).toMatchObject({ ok: true, value: { revision } })
    const url = 'https://feed.example/replacement'
    const replaced = await adapter.saveSubscription({ ...request, url })
    if (!replaced.ok) throw new Error('synthetic URL replacement failed')
    expect(replaced.value.revision).toBe(revision + 1)
    expect(replaced.value.sources[0]).toMatchObject({ id: source.id, subscriptionName: source.subscriptionName })
    expect(JSON.stringify(replaced.value)).not.toContain(url)
    const draft = { id: binding.id, port: 11808, nodeId: binding.nodeId }
    const moved = await adapter.saveBinding({ expectedRevision: replaced.value.revision, binding: draft })
    if (!moved.ok) throw new Error('synthetic port edit failed')
    expect(moved.value.portBindings[0]).toMatchObject({ ...draft, label: binding.label })
    const cleared = await adapter.saveBinding({ expectedRevision: moved.value.revision, binding: { ...draft, label: '' } })
    if (!cleared.ok) throw new Error('synthetic port label clear failed')
    expect(cleared.value.portBindings[0].label).toBe('')
  })

  it('requires explicit demo opt-in, never reads the preload bridge in demo, and uses clear loading and empty states', async () => {
    const blocked = render(<PreviewEntry search="" />)
    expect(screen.getByRole('heading', { name: '桌面接口不可用' })).toBeVisible()
    blocked.unmount()
    const loading = render(<PreviewEntry search="?demo=1&scenario=loading" />)
    expect(screen.getByRole('region', { name: '正在载入工作空间' })).toHaveAttribute('aria-busy', 'true')
    expect(nav('添加端口')).toBeDisabled()
    loading.unmount()
    render(<PreviewEntry search="?demo=1&scenario=empty" />)
    expect(await screen.findByText('从第一个稳定端口开始')).toBeVisible()
    fireEvent.click(nav('订阅管理'))
    expect(screen.getByRole('heading', { name: /订阅管理/ })).toBeVisible()
    expect(screen.getByRole('form', { name: '快速添加订阅' })).toBeVisible()
    const list = within(screen.getByRole('region', { name: '订阅列表' }))
    expect(list.getByRole('heading', { name: '添加你的第一条订阅' })).toBeVisible()
    expect(list.getByText(/Clash\/Mihomo.*明文或 Base64/)).toBeVisible()
    expect(nav('更新全部')).toBeDisabled()
    fireEvent.click(list.getByRole('button', { name: '添加第一条订阅' }))
    const link = dialog().getByLabelText('HTTPS 订阅链接')
    expect(link).toHaveAccessibleDescription(/公网 HTTPS.*Clash\/Mihomo.*明文或 Base64/)
    expect(link).not.toHaveAccessibleDescription(/Hysteria2|VLESS|WS TLS|TCP Reality/)
    expect(link).toHaveAccessibleDescription(/不支持.*原文.*单个节点链接/)
    fireEvent.change(dialog().getByRole('textbox', { name: '订阅名称' }), { target: { value: '合成订阅' } })
    fireEvent.change(link, { target: { value: 'vless://synthetic.example' } })
    fireEvent.click(dialog().getByRole('button', { name: '添加并读取' }))
    expect(dialog().getByRole('alert')).toHaveTextContent(/请输入.*公网 HTTPS 订阅链接/)
    expect(link).toHaveValue('')
  })

  it('shows a fixed format hint for subscription saves and updates without exposing link or response details', async () => {
    const adapter = createDemoAdapter()
    const state = createDemoState()
    const [source] = state.sources
    const url = 'https://feed.example/synthetic-format-check'
    const rawDetail = 'synthetic upstream detail'
    const error = safeError('SUBSCRIPTION_FORMAT', 'subscription', `${rawDetail}: ${url}`)
    const untrusted = { ...error, safeMessage: `${rawDetail}: ${url}` }
    const save = vi.spyOn(adapter, 'saveSubscription').mockResolvedValue({ ok: false, error: untrusted })
    vi.spyOn(adapter, 'updateSubscriptions').mockResolvedValue({
      ok: true, value: { state, results: [{ id: source.id, ok: false, error: untrusted }] },
    })
    render(<ManagerView adapter={adapter} mode="synthetic" />)
    fireEvent.click(nav('订阅管理'))
    fireEvent.click(await screen.findByRole('button', { name: `编辑 ${source.subscriptionName}` }))
    const link = dialog().getByLabelText('新订阅链接（可选）')
    expect(link).toHaveAccessibleDescription(/公网 HTTPS.*YAML.*Base64.*不会显示旧链接/)
    expect(link).toHaveValue('')
    fireEvent.change(link, { target: { value: url } })
    fireEvent.click(dialog().getByRole('button', { name: '保存订阅' }))
    const alert = await dialog().findByRole('alert')
    expect(alert).toHaveTextContent(error.safeMessage)
    expect(alert).toHaveTextContent(/无法识别订阅格式.*Clash\/Mihomo/)
    expect(save).toHaveBeenCalledWith({ expectedRevision: state.revision, id: source.id, url })
    expect(link).toHaveValue('')
    expect(alert).not.toHaveTextContent(rawDetail)
    expect(alert).not.toHaveTextContent(url)
    fireEvent.click(dialog().getByRole('button', { name: '取消' }))
    fireEvent.click(nav(`更新 ${source.subscriptionName}`))
    const outcome = await screen.findByText('更新失败 · 已保留上次数据')
    expect(outcome.parentElement).toHaveTextContent(error.safeMessage)
    expect(outcome.parentElement).not.toHaveTextContent(rawDetail)
    expect(outcome.parentElement).not.toHaveTextContent(url)
  })

  it('keeps a keyboard picker with grouped filtering, disabled invalid nodes, focus restoration, and draft-only assignment', async () => {
    const user = userEvent.setup()
    render(<ManagerView adapter={createDemoAdapter()} mode="synthetic" />)
    const open = await screen.findByRole('button', { name: '为端口 10809 选择节点' })
    await user.click(open)
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription('绑定仅保存在内存中，不会启动内核。一个节点可以分配给多个端口。')
    const input = dialog().getByRole('combobox')
    expect(input).toHaveFocus()
    expect(dialog().getByRole('option', { name: /Duplicate/ })).toHaveAttribute('aria-disabled', 'true')
    expect(dialog().getByRole('option', { name: /Resource/ })).toHaveAttribute('aria-disabled', 'true')
    await user.keyboard('{Escape}')
    expect(open).toHaveFocus()
    await user.keyboard('{Enter}')
    await user.click(dialog().getByRole('button', { name: /Meridian/ }))
    await user.type(dialog().getByRole('combobox'), 'mARina 01')
    await waitFor(() => expect(dialog().getAllByRole('option')).toHaveLength(1))
    await user.type(dialog().getByRole('combobox'), '{ArrowDown}{Enter}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(open).toHaveTextContent('Marina 01')
    expect(screen.getByText('端口 10809 的节点绑定已保存；尚未配置可信内核，未应用到独立端口。')).toBeVisible()
  })

  it('validates empty draft CRUD, preserves existing bindings on metadata edit, and confirms destructive actions', async () => {
    const user = userEvent.setup()
    const adapter = createDemoAdapter()
    render(<ManagerView adapter={adapter} mode="synthetic" />)
    await user.click(await screen.findByRole('button', { name: '编辑端口 10809' }))
    await user.clear(dialog().getByRole('spinbutton'))
    await user.type(dialog().getByRole('spinbutton'), '10808')
    await user.click(dialog().getByRole('button', { name: '保存草稿端口' }))
    expect(dialog().getByRole('alert')).toHaveTextContent('此端口已存在')
    await user.clear(dialog().getByRole('spinbutton'))
    await user.type(dialog().getByRole('spinbutton'), '11809')
    await user.click(dialog().getByRole('button', { name: '保存草稿端口' }))
    const binding = await screen.findByRole('button', { name: '为端口 11809 选择节点' })
    expect(binding).toHaveTextContent('Tokyo 02')
    await user.click(nav('添加端口'))
    await user.type(dialog().getByRole('spinbutton'), '70000')
    await user.click(dialog().getByRole('button', { name: '添加空端口' }))
    expect(dialog().getByRole('alert')).toHaveTextContent('唯一整数端口')
    await user.clear(dialog().getByRole('spinbutton'))
    await user.type(dialog().getByRole('spinbutton'), '12111')
    await user.click(dialog().getByRole('button', { name: '添加空端口' }))
    expect(await screen.findByRole('button', { name: '为端口 12111 选择节点' })).toHaveTextContent('不生成监听器')
    await user.click(nav('删除端口 12111'))
    await user.keyboard('{Escape}')
    expect(nav('删除端口 12111')).toHaveFocus()
    await user.keyboard('{Enter}')
    await user.click(dialog().getByRole('button', { name: '确认删除草稿' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: '删除端口 12111' })).not.toBeInTheDocument())
  })

  it('filters ports by unique group, composes search and status, and preserves or clears a group from the form', async () => {
    const state = createDemoState()
    const [first, second, third] = state.portBindings
    first.group = 'Work  Space'
    second.group = 'Work  Space'
    third.group = 'Work Space'
    const adapter = createDemoAdapter()
    vi.spyOn(adapter, 'getState').mockResolvedValue({ ok: true, value: state })
    const saveBinding = vi.spyOn(adapter, 'saveBinding').mockImplementation(async ({ binding }) => {
      const current = state.portBindings.find(item => item.id === binding.id)!
      if (binding.group !== undefined) current.group = binding.group || undefined
      if (binding.label !== undefined) current.label = binding.label
      current.port = binding.port
      state.revision++
      return { ok: true, value: state }
    })
    const user = userEvent.setup()
    render(<ManagerView adapter={adapter} mode="synthetic" />)
    await screen.findByRole('button', { name: /Work\s+Space，2 个端口/ })
    expect(screen.getAllByRole('button', { name: /Work\s+Space，2 个端口/ })).toHaveLength(1)
    await user.click(screen.getByRole('button', { name: /Work\s+Space，2 个端口/ }))
    expect(document.querySelectorAll('tbody tr[data-port]')).toHaveLength(2)
    expect(document.querySelector('tbody tr[data-port="10808"]')).toHaveTextContent('分组：Work Space')
    await user.click(screen.getByRole('button', { name: 'Work Space，1 个端口' }))
    expect(document.querySelectorAll('tbody tr[data-port]')).toHaveLength(1)
    expect(document.querySelector('tbody tr[data-port="10810"]')).toBeInTheDocument()
    const search = screen.getByRole('searchbox', { name: '搜索端口、名称或描述' })
    fireEvent.change(search, { target: { value: '  WORK  SPACE  ' } })
    expect(document.querySelectorAll('tbody tr[data-port]')).toHaveLength(0)
    await user.click(screen.getByRole('button', { name: /Work\s+Space，2 个端口/ }))
    expect(document.querySelectorAll('tbody tr[data-port]')).toHaveLength(2)

    fireEvent.change(search, { target: { value: '日常浏览 香港' } })
    expect(document.querySelectorAll('tbody tr[data-port]')).toHaveLength(1)
    expect(document.querySelector('tbody tr[data-port="10808"]')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /已绑定/ }))
    expect(document.querySelectorAll('tbody tr[data-port]')).toHaveLength(1)

    await user.clear(search)
    await user.click(nav('编辑端口 10808'))
    const groupField = dialog().getByRole('combobox', { name: /^端口分组/ })
    expect(groupField).toHaveValue('Work  Space')
    expect(groupField).toHaveAttribute('list')
    await user.click(dialog().getByRole('button', { name: '保存草稿端口' }))
    expect(saveBinding.mock.calls.at(-1)?.[0].binding).not.toHaveProperty('group')

    await user.click(nav('编辑端口 10808'))
    await user.clear(dialog().getByRole('combobox', { name: /^端口分组/ }))
    await user.click(dialog().getByRole('button', { name: '保存草稿端口' }))
    expect(saveBinding.mock.calls.at(-1)?.[0].binding).toMatchObject({ id: first.id, group: '' })
    await user.click(screen.getByRole('button', { name: /全部状态/ }))
    await user.click(screen.getByRole('button', { name: '全部，6 个端口' }))
    await user.click(screen.getByRole('button', { name: '未分组，4 个端口' }))
    expect(document.querySelectorAll('tbody tr[data-port]')).toHaveLength(4)
    fireEvent.change(search, { target: { value: '日常浏览 香港' } })
    expect(document.querySelectorAll('tbody tr[data-port]')).toHaveLength(1)
    expect(document.querySelector('tbody tr[data-port="10808"]')).toBeInTheDocument()
  })

  it('uses only visible sort anchors and preserves global order across intervening filtered ports', async () => {
    const adapter = createDemoAdapter()
    const { portBindings: [first, , third], revision } = createDemoState()
    const group = '日常测试分组'
    for (const [index, { id, port, nodeId }] of [first, third].entries()) {
      expect(await adapter.saveBinding({ expectedRevision: revision + index, binding: { id, port, nodeId, group } })).toMatchObject({ ok: true })
    }
    const move = vi.spyOn(adapter, 'moveBinding')
    const user = userEvent.setup()
    render(<ManagerView adapter={adapter} mode="synthetic" />)
    await user.click(await screen.findByRole('button', { name: `${group}，2 个端口` }))
    await user.click(screen.getByRole('button', { name: /^已绑定/ }))
    const rows = () => Array.from(document.querySelectorAll('tbody tr[data-port]'), row => row.getAttribute('data-port'))
    expect(rows()).toStrictEqual(['10808', '10810'])
    const up = nav('上移端口 10808')
    expect(up).toHaveAttribute('aria-disabled', 'true')
    up.focus()
    await user.keyboard('{Enter}')
    expect(move).not.toHaveBeenCalled()
    const down = nav('下移端口 10808')
    down.focus()
    await user.keyboard('{Enter}')
    expect(move).toHaveBeenCalledExactlyOnceWith({ expectedRevision: revision + 2, bindingId: first.id, anchorId: third.id, position: 'after' })
    await waitFor(() => expect(rows()).toStrictEqual(['10810', '10808']))
    expect(down).toHaveFocus()
    expect(down).toHaveAttribute('aria-disabled', 'true')
    await user.click(nav('全部，6 个端口'))
    await user.click(screen.getByRole('button', { name: /^全部状态/ }))
    expect(rows()).toStrictEqual(['10809', '10810', '10808', '10811', '10812', '10813'])
  })

  it('computes the drop position from the upper or lower half of the hovered row and rejects a no-op', async () => {
    const adapter = createDemoAdapter()
    const move = vi.spyOn(adapter, 'moveBinding')
    const { revision, portBindings: [first, second, third] } = createDemoState()
    render(<ManagerView adapter={adapter} mode="synthetic" />)
    await screen.findByRole('button', { name: '编辑端口 10808' })
    const row = (port: number) => document.querySelector<HTMLTableRowElement>(`tr[data-port="${port}"]`)!
    const handle = row(10808).querySelector('.port-drag-handle')!
    expect(handle).toHaveAttribute('draggable', 'true')
    const dataTransfer = { setData: vi.fn(), dropEffect: 'none', effectAllowed: 'none' }
    function point(target: HTMLTableRowElement, clientY: number, hover: boolean) {
      vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 700, 60))
      const event = (hover ? createEvent.dragOver : createEvent.drop)(target, { dataTransfer })
      Object.defineProperty(event, 'clientY', { value: clientY })
      return fireEvent(target, event)
    }
    fireEvent.dragStart(handle, { dataTransfer })
    expect(point(row(10809), 112, true)).toBe(true)
    expect(row(10809)).not.toHaveAttribute('data-drop-position')
    expect(point(row(10809), 112, false)).toBe(true)
    expect(move).not.toHaveBeenCalled()

    fireEvent.dragStart(handle, { dataTransfer })
    expect(point(row(10810), 112, true)).toBe(false)
    expect(row(10810)).toHaveAttribute('data-drop-position', 'before')
    expect(point(row(10810), 148, true)).toBe(false)
    expect(row(10810)).toHaveAttribute('data-drop-position', 'after')
    expect(point(row(10810), 148, false)).toBe(false)
    expect(move).toHaveBeenCalledExactlyOnceWith({ expectedRevision: revision, bindingId: first.id, anchorId: third.id, position: 'after' })
    await screen.findByText('端口顺序已保存。')
    expect(await adapter.getState()).toMatchObject({ ok: true, value: { portBindings: [second, third, first, ...createDemoState().portBindings.slice(3)] } })
  })

  it('disambiguates reserved group names and reports invalid group length on that field only', async () => {
    const adapter = createDemoAdapter()
    const user = userEvent.setup()
    render(<ManagerView adapter={adapter} mode="synthetic" />)
    const editFirst = await screen.findByRole('button', { name: '编辑端口 10808' })
    await user.click(editFirst)
    const form = dialog()
    const group = form.getByRole('combobox', { name: /^端口分组/ })
    await user.clear(group)
    fireEvent.change(group, { target: { value: 'x'.repeat(129) } })
    await user.click(form.getByRole('button', { name: '保存草稿端口' }))
    expect(group).toHaveAttribute('aria-invalid', 'true')
    expect(form.getByRole('spinbutton')).not.toHaveAttribute('aria-invalid', 'true')
    expect(form.getByRole('alert')).toHaveTextContent('最多 128 个字符')
    await user.clear(group)
    fireEvent.change(group, { target: { value: '全部' } })
    await user.click(form.getByRole('button', { name: '保存草稿端口' }))
    expect(await screen.findByRole('button', { name: '分组「全部」，1 个端口' })).toBeInTheDocument()

    await user.click(await screen.findByRole('button', { name: '编辑端口 10809' }))
    const nextForm = dialog()
    const nextGroup = nextForm.getByRole('combobox', { name: /^端口分组/ })
    await user.clear(nextGroup)
    fireEvent.change(nextGroup, { target: { value: '未分组' } })
    await user.click(nextForm.getByRole('button', { name: '保存草稿端口' }))
    expect(await screen.findByRole('button', { name: '分组「未分组」，1 个端口' })).toBeInTheDocument()

    await user.click(nav('编辑端口 10810'))
    fireEvent.change(dialog().getByRole('combobox', { name: /^端口分组/ }), { target: { value: '分组「全部」' } })
    await user.click(dialog().getByRole('button', { name: '保存草稿端口' }))
    const literalGroup = await screen.findByRole('button', { name: '分组「分组「全部」」，1 个端口' })
    const rows = () => Array.from(document.querySelectorAll('tbody tr[data-port]'), row => row.getAttribute('data-port'))
    await user.click(screen.getByRole('button', { name: '分组「全部」，1 个端口' }))
    expect(rows()).toEqual(['10808'])
    await user.click(literalGroup)
    expect(rows()).toEqual(['10810'])

    await user.click(nav('编辑端口 10810'))
    fireEvent.change(dialog().getByRole('combobox', { name: /^端口分组/ }), { target: { value: '全部' } })
    await user.click(dialog().getByRole('button', { name: '保存草稿端口' }))
    expect(await screen.findByRole('button', { name: '全部，6 个端口', pressed: true })).toBeInTheDocument()
    expect(literalGroup).not.toBeInTheDocument()
    expect(rows()).toHaveLength(6)
  })

  it('selects light, dark and default system theme without storing workspace data', () => {
    render(<ManagerView adapter={createDemoAdapter('loading')} mode="synthetic" />)
    fireEvent.click(nav('深色'))
    expect(document.documentElement).toHaveAttribute('data-theme', 'dark')
    fireEvent.click(nav('浅色'))
    expect(document.documentElement).toHaveAttribute('data-theme', 'light')
    fireEvent.click(nav('跟随系统'))
    expect(nav('跟随系统')).toHaveAttribute('aria-pressed', 'true')
    expect(document.documentElement).toHaveAttribute('data-theme', 'light')
  })
})

describe('port clipboard export', () => {
  const exportButton = () => nav('导出到剪贴板')
  const exportDisabled = () => exportButton().matches(':disabled, [aria-disabled="true"]')
  const writeText = vi.fn<(text: string) => Promise<void>>()
  const readText = vi.fn<() => Promise<string>>()
  let clipboardDescriptor: PropertyDescriptor | undefined
  let user: ReturnType<typeof userEvent.setup>
  const exportStatus = () => screen.queryAllByRole('status').find(status =>
    /\b6\b/.test(status.textContent ?? '') && /端口/.test(status.textContent ?? ''))

  beforeEach(() => {
    clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    user = userEvent.setup()
    writeText.mockReset().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText, readText } })
  })

  afterEach(() => {
    if (clipboardDescriptor) Object.defineProperty(navigator, 'clipboard', clipboardDescriptor)
    else Reflect.deleteProperty(navigator, 'clipboard')
  })

  it('writes all saved loopback URLs in stored order and isolates pending export from other actions', async () => {
    const adapter = createDemoAdapter()
    const { revision, portBindings } = createDemoState()
    expect(await adapter.moveBinding({
      expectedRevision: revision, bindingId: portBindings[5].id, anchorId: portBindings[0].id, position: 'before',
    })).toMatchObject({ ok: true })
    const beforeExport = await adapter.getState()
    const manageStandalone = vi.spyOn(adapter, 'manageStandalone')
    let finishWrite!: () => void
    writeText.mockReturnValueOnce(new Promise<void>(resolve => { finishWrite = resolve }))
    render(<ManagerView adapter={adapter} mode="synthetic" />)

    await screen.findByRole('button', { name: '为端口 10812 选择节点' })
    await user.click(nav('已绑定 5'))
    await user.type(screen.getByRole('searchbox', { name: '搜索端口、名称或描述' }), '10808')
    const table = within(screen.getByRole('table'))
    expect(table.getAllByRole('row')).toHaveLength(2)
    expect(table.getByRole('button', { name: '为端口 10808 选择节点' })).toBeVisible()
    const button = exportButton()
    const add = nav('添加端口')
    button.focus()
    await user.tab()
    expect(add).toHaveFocus()
    await user.tab({ shift: true })
    expect(button).toHaveFocus()

    fireEvent.click(button)
    expect(writeText).toHaveBeenCalledExactlyOnceWith(
      'http://127.0.0.1:10813\nhttp://127.0.0.1:10808\nhttp://127.0.0.1:10809\nhttp://127.0.0.1:10810\nhttp://127.0.0.1:10811\nhttp://127.0.0.1:10812',
    )
    expect(exportDisabled()).toBe(true)
    expect(add).toBeEnabled()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(exportStatus()).toBeUndefined()
    await user.click(button)
    expect(writeText).toHaveBeenCalledTimes(1)

    finishWrite()
    await waitFor(() => {
      expect(exportStatus()).toBeVisible()
      expect(exportStatus()).toHaveTextContent(/全部|所有|已保存|已添加|工作空间/)
      expect(exportDisabled()).toBe(false)
    })
    expect(readText).not.toHaveBeenCalled()
    expect(manageStandalone).not.toHaveBeenCalled()
    expect(await adapter.getState()).toEqual(beforeExport)
  })

  it.each([
    { timing: 'before', outcome: 'success' },
    { timing: 'before', outcome: 'failure' },
    { timing: 'after', outcome: 'success' },
    { timing: 'after', outcome: 'failure' },
  ] as const)('retires clipboard $outcome that settles $timing saving a new port order', async ({ timing, outcome }) => {
    const adapter = createDemoAdapter()
    const ports = createDemoState().portBindings.map(binding => binding.port)
    const urls = (ordered: number[]) => ordered.map(port => `http://127.0.0.1:${port}`).join('\n')
    const exportError = () => screen.queryByText(/^无法复制端口地址/)
    let finishWrite!: () => void
    writeText.mockReturnValueOnce(new Promise<void>((resolve, reject) => {
      finishWrite = outcome === 'success' ? resolve : () => reject(new Error('clipboard denied'))
    }))
    render(<ManagerView adapter={adapter} mode="synthetic" />)
    const move = await screen.findByRole('button', { name: '下移端口 10808' })

    await user.click(exportButton())
    expect(writeText).toHaveBeenCalledExactlyOnceWith(urls(ports))
    if (timing === 'before') {
      await act(finishWrite)
      expect(outcome === 'success' ? exportStatus() : exportError()).toBeVisible()
    }

    await user.click(move)
    const orderNotice = await screen.findByText('端口顺序已保存。')
    if (timing === 'after') {
      expect(exportDisabled()).toBe(true)
      await user.click(exportButton())
      expect(writeText).toHaveBeenCalledTimes(1)
      await act(finishWrite)
    }
    expect(exportStatus()).toBeUndefined()
    expect(exportError()).not.toBeInTheDocument()
    expect(orderNotice).toBeVisible()
    expect(writeText).toHaveBeenCalledTimes(1)

    await user.click(nav('节点目录'))
    await user.click(nav('端口分配'))
    expect(exportStatus()).toBeUndefined()
    expect(exportError()).not.toBeInTheDocument()
    expect(exportDisabled()).toBe(false)

    await user.click(exportButton())
    const [first, second, ...rest] = ports
    expect(writeText).toHaveBeenCalledTimes(2)
    expect(writeText).toHaveBeenLastCalledWith(urls([second, first, ...rest]))
    expect(exportStatus()).toBeVisible()
  })

  it('does not write when there are no saved ports', async () => {
    render(<ManagerView adapter={createDemoAdapter('empty')} mode="synthetic" />)
    await screen.findByRole('button', { name: '添加第一个端口' })
    expect(exportDisabled()).toBe(true)
    await user.click(exportButton())
    expect(writeText).not.toHaveBeenCalled()
    expect(nav('添加端口')).toBeEnabled()
  })

  it('blocks export of stale bindings until the workspace reloads', async () => {
    const adapter = createDemoAdapter()
    vi.spyOn(adapter, 'moveBinding').mockResolvedValueOnce({
      ok: false, error: safeError('REVISION_CONFLICT', 'validation', '', true),
    })
    render(<ManagerView adapter={adapter} mode="synthetic" />)
    const move = await screen.findByRole('button', { name: '下移端口 10808' })
    await user.click(exportButton())
    expect(exportStatus()).toBeVisible()

    await user.click(move)
    const reload = await screen.findByRole('button', { name: '重新载入工作空间' })
    expect(exportStatus()).toBeUndefined()
    expect(exportDisabled()).toBe(true)
    await user.click(exportButton())
    expect(writeText).toHaveBeenCalledTimes(1)

    await user.click(reload)
    await waitFor(() => expect(exportDisabled()).toBe(false))
    expect(exportStatus()).toBeUndefined()
    await user.click(exportButton())
    expect(writeText).toHaveBeenCalledTimes(2)
  })

  it.each(['unavailable', 'throwing', 'rejecting'] as const)('offers a safe retry when the clipboard is %s', async failure => {
    const clipboard = { writeText, readText }
    const detail = 'synthetic clipboard failure detail'
    const error = new DOMException(detail, 'NotAllowedError')
    if (failure === 'unavailable') Object.defineProperty(navigator, 'clipboard', { value: undefined })
    if (failure === 'throwing') writeText.mockImplementationOnce(() => { throw error })
    if (failure === 'rejecting') writeText.mockRejectedValueOnce(error)
    render(<ManagerView adapter={createDemoAdapter()} mode="synthetic" />)
    await screen.findByRole('button', { name: '为端口 10808 选择节点' })

    await user.click(exportButton())
    const alert = await screen.findByRole('alert')
    expect(alert).toBeVisible()
    expect(alert).toHaveTextContent(/重试|再试|检查|权限|设置/)
    expect(alert).not.toHaveTextContent(detail)
    expect(alert).not.toHaveTextContent(error.name)
    expect(exportStatus()).toBeUndefined()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(writeText).toHaveBeenCalledTimes(failure === 'unavailable' ? 0 : 1)

    Object.defineProperty(navigator, 'clipboard', { value: clipboard })
    expect(exportDisabled()).toBe(false)
    await user.click(exportButton())
    await waitFor(() => expect(exportStatus()).toBeVisible())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(writeText).toHaveBeenCalledTimes(failure === 'unavailable' ? 1 : 2)
    expect(readText).not.toHaveBeenCalled()
  })
})
