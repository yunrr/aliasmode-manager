import { readFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test, type Locator } from '@playwright/test'
import { build } from 'vite'

const project = fileURLToPath(new URL('../../', import.meta.url))
const entryQueries = ['', '?demo=1', '?demo=1&scenario=large', '?demo=1&scenario=empty']
const asset = /^\/assets\/[\w.-]+\.(css|js)$/
const csp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
let server: Server | undefined
let origin: string
let blocked = 0
let pageErrors = 0

function allows(url: URL) {
  return url.pathname === '/' ? entryQueries.includes(url.search)
    : !url.search && (asset.test(url.pathname) || url.pathname === '/favicon.ico')
}

test.beforeAll(async () => {
  const site = resolve(test.info().project.outputDir, 'renderer-site')
  await build({ mode: 'synthetic-preview', configFile: resolve(project, 'src/renderer/preview.vite.config.ts'), build: { outDir: site, emptyOutDir: true }, logLevel: 'warn' })
  server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', origin)
    if (request.method !== 'GET' || url.origin !== origin || !allows(url)) { response.writeHead(403).end(); return }
    if (url.pathname === '/favicon.ico') { response.writeHead(204).end(); return }
    const path = url.pathname === '/' ? 'index.html' : url.pathname.slice(1)
    try {
      const data = await readFile(resolve(site, path))
      const mime = path.endsWith('.css') ? 'text/css' : path.endsWith('.js') ? 'text/javascript' : 'text/html'
      response.writeHead(200, { 'Content-Type': `${mime}; charset=utf-8`, 'Cache-Control': 'no-store', 'Content-Security-Policy': csp }).end(data)
    } catch { response.writeHead(404).end() }
  })
  const preview = server
  await new Promise<void>((ready, reject) => { preview.once('error', reject); preview.listen(0, '127.0.0.1', ready) })
  const address = preview.address()
  if (!address || typeof address === 'string') throw new Error('Preview has no loopback address')
  origin = `http://127.0.0.1:${address.port}`
})

test.afterAll(async () => {
  const preview = server
  if (preview?.listening) await new Promise<void>((done, reject) => preview.close(error => error ? reject(error) : done()))
})

test.beforeEach(async ({ context, page }) => {
  blocked = 0
  pageErrors = 0
  await context.route('**/*', route => {
    const request = route.request()
    const url = new URL(request.url())
    if (request.method() === 'GET' && url.origin === origin && allows(url)) return route.continue()
    blocked++
    return route.abort()
  })
  await context.routeWebSocket('**/*', socket => { blocked++; socket.close() })
  await context.addInitScript(() => {
    let reads = 0
    Object.defineProperty(window, 't06BridgeReads', { get: () => reads })
    Object.defineProperty(window, 'managerApi', { get() { reads++; throw new Error('Synthetic preview read a desktop bridge') } })
  })
  page.on('pageerror', () => { pageErrors++ })
})

test.afterEach(async ({ page }) => {
  const bridgeReads = await page.evaluate(() => Number(Reflect.get(window, 't06BridgeReads') ?? 0))
  expect({ blocked, bridgeReads, pageErrors }).toEqual({ blocked: 0, bridgeReads: 0, pageErrors: 0 })
})

test('plain preview entry fails closed without an explicit demo query', async ({ page }) => {
  await page.goto(origin)
  await expect(page.getByRole('heading', { name: '桌面接口不可用' })).toBeVisible()
})

test('keyboard picker and draft-only binding, with focus trapping and restoration', async ({ page }) => {
  await page.goto(`${origin}/?demo=1`)
  const picker = page.getByRole('button', { name: '为端口 10809 选择节点' })
  const modal = page.getByRole('dialog')
  const field = modal.getByRole('combobox')
  await picker.click()
  await expect(field).toBeFocused()
  for (let i = 0; i < 14; i++) {
    await page.keyboard.press('Tab')
    expect(await modal.evaluate(node => node.contains(document.activeElement))).toBe(true)
  }
  await page.keyboard.press('Escape')
  await expect(picker).toBeFocused()
  await picker.press('Enter')
  await field.fill('MARINA 01')
  await expect(modal.getByRole('option')).toHaveCount(1)
  await field.press('ArrowDown')
  await field.press('Enter')
  await expect(modal).toHaveCount(0)
  const row = page.locator('tr[data-port="10809"]')
  await expect(row.locator('.draft-target')).toContainText('Marina 01')
  await expect(row.locator('.active-port')).toHaveText('未报告监听')
})

async function compactPing(control: Locator) {
  const value = control.locator('.ping-value')
  await value.scrollIntoViewIfNeeded()
  await expect(value).toBeInViewport({ ratio: 1 })
  await expect(control.getByRole('button')).toHaveAccessibleDescription('130 ms 全程 160 ms')
  expect(await control.evaluate(node => {
    const area = node.getBoundingClientRect()
    const row = node.closest('tr, [role="row"]')!.getBoundingClientRect()
    const trigger = node.querySelector('.ping-trigger')!.getBoundingClientRect()
    const label = node.querySelector('.ping-value')!
    const text = label.getBoundingClientRect()
    return area.width <= 60 && [trigger, text].every(rect => rect.left >= area.left && rect.right <= area.right) &&
      trigger.top >= row.top && text.bottom <= row.bottom && trigger.bottom <= text.top &&
      label.contains(document.elementFromPoint(text.left + text.width / 2, text.top + text.height / 2))
  })).toBe(true)
}

async function expectNearbyFeedback(trigger: Locator, feedback: Locator) {
  await expect(feedback).toBeVisible()
  await feedback.scrollIntoViewIfNeeded()
  await expect(feedback).toBeInViewport({ ratio: 1 })
  await expect(trigger).toBeInViewport({ ratio: 1 })
  const [button, note] = await Promise.all([trigger.boundingBox(), feedback.boundingBox()])
  if (!button || !note) throw new Error('Missing control or feedback geometry')
  const gap = note.y - button.y - button.height
  expect(gap).toBeGreaterThanOrEqual(-1)
  expect(gap).toBeLessThanOrEqual(32)
  expect(Math.min(note.x + note.width, button.x + button.width) - Math.max(note.x, button.x)).toBeGreaterThan(0)
  expect(await feedback.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true)
}

test('port groups edit and filter accessibly at desktop and narrow widths', async ({ page }) => {
  const groupName = `Work  Space ${'x'.repeat(116)}`
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport)
    await page.goto(`${origin}/?demo=1`)
    for (const port of [10808, 10810]) {
      const edit = page.getByRole('button', { name: `编辑端口 ${port}` })
      await edit.click()
      const dialog = page.getByRole('dialog')
      const group = dialog.getByLabel(/^端口分组/)
      await expect(group).toHaveAccessibleDescription(/选择已有分组或输入新名称/)
      await group.fill(groupName)
      await dialog.getByRole('textbox', { name: '端口名称', exact: true }).fill(`固定用途 ${port}`)
      await dialog.getByRole('textbox', { name: '端口描述', exact: true }).fill(`  合成用途说明 ${port}  `)
      await dialog.getByRole('button', { name: '保存草稿端口' }).press('Enter')
      await expect(edit).toBeFocused()
    }
    const groupButton = page.getByRole('button', { name: /^Work\s+Space x{116}，2 个端口$/ })
    await groupButton.press('Enter')
    const rows = page.locator('tbody tr[data-port]')
    await expect(rows).toHaveCount(2)
    expect(await groupButton.locator('span').innerText()).toBe(groupName)
    const membership = page.locator('tr[data-port="10808"] .port-group-membership')
    const membershipText = `分组：${groupName}`
    expect(await membership.innerText()).toBe(membershipText)
    await expect(membership).toHaveAttribute('title', membershipText)
    await expect(membership).toHaveCSS('white-space', 'pre')
    await expect(membership).toHaveCSS('text-overflow', 'ellipsis')
    expect(await membership.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true)
    const positions = await Promise.all([10808, 10810].map(port => page.locator(`tr[data-port="${port}"]`).evaluate(row => row.getBoundingClientRect().top)))
    expect(positions[0]).not.toBe(positions[1])
    await expect(rows.first()).toContainText('固定用途 10808')
    await expect(rows.first()).toContainText('合成用途说明 10808')
    const search = page.getByRole('searchbox', { name: '搜索端口、名称或描述' })
    await search.fill('合成用途说明 10808')
    await expect(rows).toHaveCount(1)
    await expect(page.getByRole('button', { name: '下移端口 10808' })).toBeDisabled()
    await groupButton.dblclick()
    const rename = page.getByRole('dialog', { name: '重命名端口分组' })
    const name = rename.getByRole('textbox', { name: '新分组名称' })
    await expect(name).toBeFocused()
    await name.fill('团队端口')
    await rename.getByRole('button', { name: '保存名称' }).click()
    await expect(rename).toHaveCount(0)
    const renamed = page.getByRole('button', { name: '团队端口，2 个端口' })
    await expect(renamed).toHaveAttribute('aria-pressed', 'true')
    await expect(renamed).toBeFocused()
    await expect(rows).toHaveCount(1)
    await renamed.press('F2')
    await expect(name).toHaveValue('团队端口')
    await name.press('Escape')
    await search.clear()
    await expect(rows).toHaveCount(2)
    await expect(rows.last().locator('.port-group-membership')).toHaveText('分组：团队端口')
    await page.getByRole('button', { name: /^已绑定/ }).click()
    const up = page.getByRole('button', { name: '上移端口 10810' })
    await up.press('Enter')
    await expect(rows.first()).toHaveAttribute('data-port', '10810')
    await expect(up).toBeFocused()
    await expect(up).toBeDisabled()
    if (viewport.width === 1280) {
      const target = rows.last()
      const box = await target.boundingBox()
      if (!box) throw new Error('Missing port drop target geometry')
      await rows.first().locator('.port-drag-handle').dragTo(target, { targetPosition: { x: box.width / 4, y: box.height * 0.75 } })
      await expect(rows.first()).toHaveAttribute('data-port', '10808')
    }
    await search.fill('no-such-port')
    await expect(page.getByText('没有匹配的端口')).toBeVisible()
    await page.getByRole('button', { name: '清除筛选' }).click()
    await expect(rows).toHaveCount(6)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width)
  }
})

test('Ping settings save presets and custom sites and restore the default at desktop and narrow widths', async ({ page }) => {
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport)
    await page.goto(`${origin}/?demo=1`)
    await page.getByRole('button', { name: '设置' }).click()
    const settings = page.getByRole('region', { name: '测速站点' })
    const presets = settings.getByRole('combobox', { name: '选择测速站点' })
    const save = settings.getByRole('button', { name: '保存测速站点' })
    await expect(presets).toHaveValue('https://www.gstatic.com/generate_204')
    await presets.selectOption({ label: 'Cloudflare' })
    await save.click()
    await expect(settings.getByText('https://cp.cloudflare.com/generate_204')).toBeVisible()
    await presets.selectOption('custom')
    const custom = settings.getByRole('textbox', { name: '自定义测速网址' })
    await custom.fill('https://127.0.0.1/ping')
    await save.click()
    await expect(custom).toHaveAttribute('aria-invalid', 'true')
    await expect(settings.getByRole('alert')).toContainText('公网网址')
    await custom.fill('https://example.com/ping')
    await save.click()
    await expect(settings.getByText('https://example.com/ping')).toBeVisible()
    await expect(custom).toHaveValue('https://example.com/ping')
    await settings.getByRole('button', { name: '恢复默认' }).click()
    await expect(presets).toHaveValue('https://www.gstatic.com/generate_204')
    await expect(save).toBeDisabled()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width)
  }
})

test('isolated synthetic Ping remains readable in ports and catalog at desktop and narrow widths', async ({ page }) => {
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport)
    await page.goto(`${origin}/?demo=1`)
    const port = page.locator('tr[data-port="10808"]')
    await port.getByRole('button', { name: 'Ping 端口 10808 的草稿目标' }).click()
    await expect(page.getByRole('status').filter({ hasText: '模拟 · Ping 结果：130 ms' })).toBeVisible()
    await compactPing(port.locator('.ping-control'))
    await page.getByRole('button', { name: '节点目录', exact: true }).click()
    const catalog = page.getByRole('table', { name: '节点状态与引用' })
    const node = catalog.getByRole('row').filter({ has: page.getByRole('button', { name: /^重测 Ping 节点 香港 · Central 01/ }) })
    await compactPing(node.locator('.ping-control'))
    const nodeList = page.getByRole('region', { name: '节点列表' })
    const batch = nodeList.getByRole('button', { name: '批量 Ping' })
    await batch.click()
    const result = /模拟 · 批量 Ping.*成功 [1-9]\d*/
    await expectNearbyFeedback(batch, nodeList.getByRole('status').filter({ hasText: result }))
    await expect(page.getByRole('status').filter({ hasText: result })).toHaveCount(1)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width)

    await page.getByRole('button', { name: '设置', exact: true }).click()
    const settings = page.getByRole('region', { name: '独立运行与托盘' })
    const tray = settings.getByRole('switch', { name: '关闭窗口到托盘' })
    await expect(tray).not.toBeChecked()
    await tray.click()
    await expect(tray).toBeChecked()
    await expectNearbyFeedback(tray, settings.getByText('关闭窗口到托盘：已开启。'))
    await expect(tray).toHaveAccessibleDescription(/关闭窗口到托盘：已开启/)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width)
  }
})

test('synthetic subscription route editor fits desktop and narrow viewports', async ({ page }) => {
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport)
    await page.goto(`${origin}/?demo=1&scenario=large`)
    await page.getByRole('button', { name: '订阅管理', exact: true }).click()
    const summary = page.getByRole('region', { name: '订阅下载方式' })
    const edit = summary.getByRole('button', { name: '更改下载方式' })
    const dialog = page.getByRole('dialog', { name: '更改下载方式' })
    const mode = dialog.getByRole('combobox', { name: '下载方式', exact: true })
    const save = dialog.getByRole('button', { name: '保存下载方式' })
    const assertFits = async () => {
      await expect(dialog).toBeInViewport({ ratio: 1 })
      await expect(save).toBeInViewport({ ratio: 1 })
      expect(await dialog.evaluate(element => Array.from(element.querySelectorAll('form, fieldset, .subscription-route-scroll'))
        .every(part => part.scrollWidth <= part.clientWidth + 1))).toBe(true)
    }

    await expect(summary).toContainText('不使用代理')
    await edit.press('Enter')
    await mode.selectOption('node')
    const scheduleHelp = '使用已有节点时需手动更新；定时更新请用直连或本机代理。'
    await expect(mode).toHaveAccessibleDescription(scheduleHelp)
    const search = dialog.getByRole('searchbox', { name: '搜索节点或订阅' })
    await expect(search).toBeInViewport({ ratio: 1 })
    await search.fill('Taipei 01')
    const node = dialog.getByRole('radio', { name: /Taipei 01.*Meridian/ })
    await expect(node).toBeInViewport({ ratio: 1 })
    await node.press('Space')
    await expect(node).toBeChecked()
    await assertFits()
    await save.press('Enter')
    await expect(summary).toContainText('台湾 · Taipei 01')
    await expect(summary).toContainText('Meridian · 子午线')
    await expect(summary).toContainText(scheduleHelp)
    await expect(edit).toBeFocused()

    await edit.click()
    await mode.selectOption('local')
    const protocol = dialog.getByRole('combobox', { name: '代理协议', exact: true })
    const port = dialog.getByLabel('代理端口', { exact: true })
    await expect(protocol).toBeInViewport({ ratio: 1 })
    await expect(port).toBeInViewport({ ratio: 1 })
    await expect(dialog.getByText('127.0.0.1', { exact: true })).toBeInViewport({ ratio: 1 })
    await protocol.selectOption('socks5')
    await port.fill('7890')
    await assertFits()
    await save.click()
    await expect(summary).toContainText('SOCKS5 · 127.0.0.1:7890')
    await expect(summary).not.toContainText(scheduleHelp)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width)
  }
})

test('keyboard tray, explicit restart/stop and independent evidence on both desk widths', async ({ page }) => {
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport)
    await page.goto(`${origin}/?demo=1`)
    const runtime = page.getByRole('region', { name: '独立端口' })
    const settings = page.getByRole('region', { name: '独立运行与托盘' })
    const dialog = page.getByRole('dialog')
    await expect(runtime).toHaveCount(0)
    await page.getByRole('button', { name: '删除端口 10811' }).click()
    await dialog.getByRole('button', { name: '确认删除草稿' }).click()
    await page.getByRole('button', { name: '设置', exact: true }).press('Enter')
    await expect(runtime.getByRole('status')).toContainText('未选择内核')
    const tray = settings.getByRole('switch', { name: '关闭窗口到托盘' })
    await expect(tray).toHaveAttribute('aria-checked', 'false')
    await tray.press('Space')
    await expect(tray).toHaveAttribute('aria-checked', 'true')
    await settings.getByRole('button', { name: '模拟选择内核' }).press('Enter')
    await expect(runtime.getByRole('status')).toContainText('模拟 · 正在监听')
    await expect(runtime.getByRole('status')).toContainText('监听不代表外部连通或出口已验证')
    await runtime.getByText('查看模拟端口').click()
    await expect(runtime.getByRole('listitem').filter({ hasText: '10808' })).toBeVisible()
    await page.getByRole('button', { name: '端口分配', exact: true }).click()
    await expect(runtime).toHaveCount(0)
    await expect(page.locator('tr[data-port="10808"]')).toContainText('模拟监听')
    await page.getByRole('button', { name: '设置', exact: true }).click()
    const restart = runtime.getByRole('button', { name: '重启独立端口' })
    await restart.press('Enter')
    await expect(dialog).toHaveAccessibleDescription(/现有独立连接会中断/)
    await dialog.getByRole('button', { name: '确认重启' }).press('Enter')
    await expect(runtime.getByRole('status')).toContainText('模拟 · 正在监听')
    const stop = runtime.getByRole('button', { name: '停止本次运行' })
    await stop.press('Enter')
    await expect(dialog).toHaveAccessibleDescription(/当前独立连接会中断/)
    await page.keyboard.press('Escape')
    await expect(stop).toBeFocused()
    await stop.press('Enter')
    await dialog.getByRole('button', { name: '确认停止' }).press('Enter')
    await expect(runtime.getByRole('status')).toContainText('模拟 · 本次已停止')
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width)
  }
})

for (const { width, height, scale } of [{ width: 390, height: 844, scale: 1 }, { width: 1280, height: 800, scale: 1.5 }, { width: 1280, height: 800, scale: 2 }]) {
  test.describe(`viewport ${width}x${height}, emulated DPR ${scale}`, () => {
    test.use({ viewport: { width, height }, deviceScaleFactor: scale })
    test('subscription partial updates and write-only entry, plus directory and picker geometry', async ({ page }) => {
      const output = test.info().project.outputDir
      await page.goto(`${origin}/?demo=1`)
      expect(await page.evaluate(() => devicePixelRatio)).toBe(scale)
      await page.getByRole('button', { name: '订阅管理', exact: true }).click()
      const list = page.getByRole('region', { name: '订阅列表' })
      await page.getByRole('button', { name: '更新全部', exact: true }).click()
      await expect(page.getByText(/成功 2 项，失败 1 项.*其中 1 项跳过了部分条目/)).toBeVisible()
      await expect(list.getByText('更新失败 · 已保留上次数据')).toBeVisible()
      await expect(list.getByText('已更新 · 部分条目已跳过')).toBeVisible()
      await expect(list.getByText('跳过 2 项')).toBeVisible()
      await expect(list.getByText(/已用 20 GiB.*总额 100 GiB/)).toBeVisible()

      const quick = page.getByLabel('粘贴订阅链接', { exact: true })
      const fixture = 'https://add.example/fixture?value=synthetic'
      await expect(quick).toHaveAttribute('type', 'password')
      await quick.fill(fixture)
      await quick.press('Enter')
      await expect(quick).toHaveValue('')
      await expect(list.getByRole('heading', { name: '订阅 1', exact: true })).toBeVisible()
      await expect(page.getByText(fixture)).toHaveCount(0)
      const edit = page.getByRole('button', { name: '编辑 订阅 1', exact: true })
      await edit.press('Enter')
      const form = page.getByRole('dialog', { name: '编辑订阅' })
      const field = form.getByLabel('新订阅链接（可选）', { exact: true })
      await expect(field).toHaveAttribute('type', 'password')
      await expect(field).toHaveValue('')
      await expect(form).toBeInViewport({ ratio: 1 })
      const interval = form.getByLabel('自动更新', { exact: true })
      await expect(interval).toHaveValue('0')
      await interval.selectOption('60')
      await form.getByRole('button', { name: '保存订阅' }).press('Enter')
      await expect(edit).toBeFocused()
      await expect(list.getByRole('listitem').filter({ has: page.getByRole('heading', { name: '订阅 1', exact: true }) })).toContainText('每 1 小时')
      await edit.press('Enter')
      await expect(interval).toHaveValue('60')
      await expect(field).toHaveValue('')
      await page.keyboard.press('Escape')
      await expect(edit).toBeFocused()
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
      await page.screenshot({ path: resolve(output, `subscriptions-${width}x${height}-dpr${scale}.png`) })
      await page.getByRole('button', { name: '节点目录', exact: true }).click()
      await expect(page.getByRole('searchbox')).toBeVisible()
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
      await page.getByRole('button', { name: '端口分配', exact: true }).click()
      await page.getByRole('button', { name: '为端口 10809 选择节点' }).click()
      const box = await page.getByRole('dialog').boundingBox()
      expect(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height).toBe(true)
      await page.screenshot({ path: resolve(output, `picker-${width}x${height}-dpr${scale}.png`) })
    })
  })
}

test('node Ping sorts in both views and the picker keeps five aligned, readable columns', async ({ page }) => {
  for (const viewport of [{ width: 1280, height: 800 }, { width: 900, height: 620 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport)
    await page.goto(`${origin}/?demo=1`)
    await page.getByRole('button', { name: 'Ping 端口 10808 的草稿目标' }).click()
    await expect(page.getByRole('button', { name: '重测 Ping 端口 10808 的草稿目标' })).toHaveAccessibleDescription('130 ms 全程 160 ms')
    await page.getByRole('button', { name: '为端口 10809 选择节点' }).click()
    const modal = page.getByRole('dialog')
    const headers = modal.getByRole('group', { name: '节点排序' })
    const sortPing = headers.getByRole('button', { name: 'Ping', exact: true })
    const options = modal.getByRole('listbox').getByRole('option')
    const tokyo = modal.getByRole('option', { name: /^日本 · Tokyo 02/ })
    await expect(headers.getByRole('button')).toHaveCount(5)
    await modal.getByRole('button', { name: 'Ping 选择器中的节点', exact: true }).click()
    await expect(tokyo).toHaveAccessibleDescription('131 ms 全程 161 ms')
    await sortPing.press('Enter')
    await expect(sortPing).toHaveAccessibleDescription('升序')
    await expect(options.first()).toHaveAccessibleDescription('130 ms 全程 160 ms')
    await sortPing.press('Space')
    await expect(sortPing).toHaveAccessibleDescription('降序')
    await expect(options.first()).toHaveAccessibleDescription('131 ms 全程 161 ms')
    await expect(tokyo).toHaveAttribute('aria-selected', 'true')
    await expect(tokyo.getByRole('button')).toHaveCount(0)
    await expect(tokyo.locator('.picker-ping-value')).toBeInViewport({ ratio: 1 })
    await expect(sortPing).toBeInViewport({ ratio: 1 })
    expect(await tokyo.evaluate(node => {
      const head = node.closest('.picker-results')!.querySelector('.picker-sort-head')!
      const cells = [...node.children]
      const value = node.querySelector<HTMLElement>('.picker-ping-value')!
      const row = node.getBoundingClientRect()
      const aligned = cells.length === 5 && cells.every((cell, index) => {
        const cellBox = cell.getBoundingClientRect()
        const headerBox = head.children[index].getBoundingClientRect()
        return Math.abs(cellBox.left - headerBox.left) < 1 && cellBox.right <= headerBox.right + 1 &&
          cellBox.top >= row.top && cellBox.bottom <= row.bottom
      })
      const label = node.querySelector('strong')!
      const probe = label.cloneNode() as HTMLElement
      probe.textContent = label.textContent!.repeat(30)
      label.after(probe)
      const ellipsis = label.title === label.textContent && probe.scrollWidth > probe.clientWidth &&
        getComputedStyle(probe).textOverflow === 'ellipsis' && getComputedStyle(probe).whiteSpace === 'nowrap'
      probe.remove()
      return { aligned, ellipsis, readable: value.scrollWidth <= value.clientWidth + 1 }
    })).toEqual({ aligned: true, ellipsis: true, readable: true })

    const search = modal.getByRole('combobox')
    const activeId = await tokyo.getAttribute('id')
    await search.press('Home')
    await expect(search).toHaveAttribute('aria-activedescendant', activeId!)
    await headers.getByRole('button', { name: '绑定', exact: true }).click()
    await expect(search).toHaveAttribute('aria-activedescendant', activeId!)
    await expect(tokyo).toBeInViewport({ ratio: 1 })
    expect(Number(await tokyo.getAttribute('aria-posinset'))).toBeGreaterThan(100)
    await page.keyboard.press('Escape')

    await page.getByRole('button', { name: '节点目录', exact: true }).click()
    const table = page.getByRole('table', { name: '节点状态与引用' })
    const catalogHeader = table.getByRole('columnheader', { name: 'Ping', exact: true })
    await catalogHeader.getByRole('button').click()
    await expect(catalogHeader).toHaveAttribute('aria-sort', 'ascending')
    await expect(table.getByRole('row').nth(1)).toContainText('130 ms')
    await catalogHeader.getByRole('button').click()
    await expect(catalogHeader).toHaveAttribute('aria-sort', 'descending')
    await expect(table.getByRole('row').nth(1)).toContainText('131 ms')
  }
})

test('10k search P95 < 200 ms including debounce (Edge, not native paint)', async ({ page }) => {
  await page.goto(`${origin}/?demo=1&scenario=large`)
  await page.getByRole('button', { name: '节点目录', exact: true }).click()
  const table = page.getByRole('table', { name: '节点状态与引用' })
  const search = page.getByRole('searchbox')
  await expect(table).toHaveAttribute('aria-rowcount', '10001')
  expect(await table.getByRole('row').count()).toBeLessThan(35)
  await search.evaluate(field => {
    const table = document.querySelector('.catalog-table')!
    const samples: number[] = []
    Object.defineProperty(field, 't06Samples', { value: samples })
    let started: number | undefined
    field.addEventListener('input', () => { started = performance.now() }, { capture: true })
    new MutationObserver(() => {
      if (started === undefined || table.getAttribute('aria-rowcount') !== '2' || table.getAttribute('aria-busy') !== 'false') return
      const from = started
      started = undefined
      requestAnimationFrame(() => samples.push(performance.now() - from))
    }).observe(table, { attributes: true, childList: true, subtree: true })
  })
  const getSamples = () => search.evaluate(field => (field as unknown as { t06Samples: number[] }).t06Samples)
  for (let index = 0; index < 20; index++) {
    const serial = 9870 + index
    const name = `${['Central', 'Tokyo', 'Marina', 'Seattle'][(serial - 10) % 4]} ${serial}`
    await search.fill(name)
    await expect(table.getByRole('row').nth(1)).toContainText(name)
    await expect.poll(async () => (await getSamples()).length).toBe(index + 1)
  }
  const sorted = (await getSamples()).sort((a, b) => a - b)
  expect(sorted[Math.ceil(sorted.length * .95) - 1]).toBeLessThan(200)
})
