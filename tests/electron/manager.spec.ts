import { execFile } from 'node:child_process'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { _electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import type { ManagerApi, ManagerStateDto } from '../../src/shared/contracts'

const root = process.env.T08_RUN_ROOT!
const runtime = join(root, 'electron')
const documentUrl = pathToFileURL(join(runtime, 'resources/app/out/renderer/index.html')).href
const port = 45208 // A synthetic draft value only: never probed, bound, or connected.
const editedLabel = 'T08 synthetic edited draft'
const draftDescription = 'T08 synthetic port purpose'
const emptyWorkspace: ManagerStateDto = { revision: 0, sources: [], nodes: [], portBindings: [] }
interface IsolationEvidence {
  pathsBeforeReady: boolean; sessionGuard: boolean; safeStorage: boolean; deniedRequests: number
  mainGuardBeforeImport: boolean; builtinExportsSynced: boolean; guardSelfChecks: number; productImported: boolean
  denied: { fetch: number; nodeNetwork: number; childProcess: number; electronNetwork: number; nativeUi: number }
}

async function isolation(application: ElectronApplication) {
  const evidence = await application.evaluate(() => Reflect.get(globalThis, 't08Isolation') as IsolationEvidence)
  expect(evidence).toMatchObject({
    pathsBeforeReady: true, sessionGuard: true, safeStorage: true, deniedRequests: 0,
    mainGuardBeforeImport: true, builtinExportsSynced: true, productImported: true,
  })
  expect(evidence.guardSelfChecks).toBeGreaterThan(30)
  expect(evidence.denied).toEqual({ fetch: 0, nodeNetwork: 0, childProcess: 0, electronNetwork: 0, nativeUi: 0 })
}

function launch() {
  return _electron.launch({
    executablePath: join(runtime, 'electron.exe'),
    cwd: root,
    env: Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
    args: [
      `--user-data-dir=${join(root, 'user-data')}`,
      '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-extensions',
      '--no-first-run', '--no-default-browser-check', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND',
    ],
    acceptDownloads: false, bypassCSP: false, timeout: 18_000,
  })
}

async function verifyWindow(application: ElectronApplication) {
  const page = await application.firstWindow({ timeout: 12_000 })
  page.setDefaultTimeout(7_000)
  await expect(page.getByRole('button', { name: '添加端口' })).toBeEnabled()
  expect(page.url() === documentUrl).toBe(true)
  expect(await page.evaluate(() => {
    const api = Reflect.get(window, 'managerApi') as ManagerApi | undefined
    const allowed = ['deleteBinding', 'deleteSubscription', 'getStandalone', 'getState', 'manageStandalone', 'moveBinding', 'pingNodes', 'renameBindingGroup', 'saveBinding', 'saveSubscription', 'selectNode', 'setPingUrl', 'setSubscriptionRoute', 'updateSubscriptions', 'waitBindingApply']
    return !!api && Object.isFrozen(api) && Object.keys(api).sort().join() === allowed.join() &&
      !Reflect.has(window, 'require') && !Reflect.has(window, 'process') && !Reflect.has(window, 'ipcRenderer')
  })).toBe(true)
  const shell = await application.evaluate(({ app, BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows()
    const renderer = windows[0]?.webContents.getOSProcessId()
    // Metrics cover only the application-owned processes, not host processes.
    const sandboxed = !!renderer && app.getAppMetrics().some(metric => metric.pid === renderer && metric.sandboxed === true)
    return { windowCount: windows.length, sandboxed, lock: app.hasSingleInstanceLock() }
  })
  expect(shell).toEqual({ windowCount: 1, sandboxed: true, lock: true })
  await isolation(application)
  return page
}

async function state(page: Page): Promise<ManagerStateDto> {
  const result = await page.evaluate(() => (Reflect.get(window, 'managerApi') as ManagerApi).getState())
  expect(result.ok, 'real preload getState succeeded').toBe(true)
  if (!result.ok) throw new Error('Real getState did not succeed')
  return result.value
}

async function close(application: ElectronApplication) {
  const child = application.process()
  const timer = new AbortController()
  try {
    await Promise.race([
      application.close(),
      delay(6_000, undefined, { signal: timer.signal }).then(() => { throw new Error('Manager shutdown timed out') }),
    ])
    expect(child.exitCode).toBe(0)
  } catch (error) {
    // Original isolation harness recovery: only the Playwright-owned child is eligible.
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      await promisify(execFile)(join(process.env.SystemRoot!, 'System32/taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { timeout: 4_000, windowsHide: true })
    }
    throw error
  } finally { timer.abort() }
}

async function withManager(
  openStep: string, closeStep: string,
  use: (page: Page, app: ElectronApplication, snapshot: ManagerStateDto) => Promise<void>,
) {
  let owned: ElectronApplication | undefined
  try {
    const opened = await test.step(openStep, async () => {
      const app = await launch()
      owned = app
      const page = await verifyWindow(app)
      return { app, page, snapshot: await state(page) }
    })
    await use(opened.page, opened.app, opened.snapshot)
  } finally {
    const app = owned
    if (app) await test.step(closeStep, () => close(app))
  }
}

test('desktop security, independent drafts and encrypted restart in a synthetic-only workspace', async () => {
  let saved: ManagerStateDto | undefined
  await withManager('start security instance and verify sandboxed preload', 'close security instance', async (page, application, initial) => {
    expect(initial).toEqual(emptyWorkspace)
    await test.step('skip content without breaking IPC', async () => {
      await page.keyboard.press('Tab')
      await expect(page.getByRole('link', { name: '跳到主要内容' })).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(page.getByRole('main')).toBeFocused()
      expect(page.url() === documentUrl).toBe(true)
      expect(await state(page)).toEqual(initial)
    })
    await test.step('trusted document rejects navigation and popups', async () => {
      await test.step('navigation.create-link', async () => {
        expect(await page.evaluate(() => {
          const link = document.createElement('a')
          link.id = 't08-untrusted-link'
          link.href = `${window.location.href}?demo=1`
          link.textContent = 'T08 synthetic untrusted navigation'
          Object.assign(link.style, {
            position: 'fixed', top: '50%', left: '50%', transform: 'translate(-50%, -50%)', zIndex: '101',
            display: 'block', width: 'min(24rem, calc(100vw - 32px))', minHeight: '44px', padding: '12px',
            background: '#fff', color: '#000',
          })
          document.body.append(link)
          const rect = link.getBoundingClientRect()
          const style = getComputedStyle(link)
          return document.querySelectorAll('#t08-untrusted-link').length === 1 &&
            style.visibility === 'visible' && Number(style.opacity) > 0 && rect.width > 0 && rect.height > 0 &&
            rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight &&
            document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) === link
        })).toBe(true)
      })
      await test.step('navigation.click-link', async () => {
        await page.getByRole('link', { name: 'T08 synthetic untrusted navigation', exact: true }).click({ noWaitAfter: true })
      })
      await test.step('navigation.wait', async () => { await page.waitForTimeout(150) })
      await test.step('navigation.assert-document', async () => {
        expect(await page.evaluate(expected => {
          const badge = document.querySelector('.demo-badge')
          const text = document.body.textContent?.replace(/\s+/g, ' ')
          return window.location.href === expected && document.querySelectorAll('#t08-untrusted-link').length === 1 &&
            badge?.textContent?.trim() === '桌面 · 独立运行' &&
            text !== undefined && !text.includes('合成数据 · 交互预览')
        }, documentUrl)).toBe(true)
      })
      await test.step('popup.open', async () => {
        await page.evaluate(() => { document.getElementById('t08-untrusted-link')?.remove(); window.open('about:blank') })
      })
      await test.step('popup.wait', async () => { await page.waitForTimeout(150) })
      await test.step('popup.assert-window-count', async () => {
        expect(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1)
      })
      await test.step('navigation-popup.assert-state', async () => { expect(await state(page)).toEqual(initial) })
      await test.step('navigation-popup.assert-isolation', async () => { await isolation(application) })
    })
  })

  // The navigation-denial scenario runs in a separate application lifetime.
  await withManager('start and verify sandboxed preload', 'close first instance', async (page, application, initial) => {
    expect(initial).toEqual(emptyWorkspace)
    await test.step('independent defaults have no startup effects', async () => {
      await page.getByRole('button', { name: '设置', exact: true }).click()
      await expect(page.getByRole('region', { name: '独立端口' })).toContainText('未选择内核')
      await expect(page.getByRole('switch', { name: '关闭窗口到托盘' })).toHaveAttribute('aria-checked', 'false')
      await page.getByRole('button', { name: '订阅管理', exact: true }).click()
      await expect(page.getByText('添加你的第一条订阅')).toBeVisible()
      await expect(page.getByRole('button', { name: '更新全部' })).toBeDisabled()
      expect(await state(page)).toEqual(initial)
      await isolation(application)
      await page.getByRole('button', { name: '端口分配', exact: true }).click()
    })
    await test.step('create and edit a draft', async () => {
      await page.getByRole('button', { name: '添加端口' }).click()
      const dialog = page.getByRole('dialog')
      await dialog.getByRole('spinbutton', { name: /^端口号/ }).fill(String(port))
      await dialog.getByRole('textbox', { name: '端口名称' }).fill('T08 synthetic initial draft')
      await dialog.getByRole('textbox', { name: '端口描述' }).fill(`  ${draftDescription}  `)
      await dialog.getByRole('button', { name: '添加空端口' }).click()
      await expect(dialog).toHaveCount(0)
      const created = await state(page)
      expect(created.portBindings).toHaveLength(1)
      await page.getByRole('button', { name: `编辑端口 ${port}` }).click()
      await expect(dialog.getByRole('textbox', { name: '端口描述' })).toHaveValue(draftDescription)
      await dialog.getByRole('textbox', { name: '端口名称' }).fill(editedLabel)
      await dialog.getByRole('button', { name: '保存草稿端口' }).click()
      await expect(dialog).toHaveCount(0)
      saved = await state(page)
      expect(saved.revision).toBeGreaterThan(created.revision)
      expect(saved).toMatchObject({ sources: [], nodes: [], portBindings: [{
        id: created.portBindings[0].id, port, label: editedLabel, description: draftDescription, nodeId: null, draftTarget: null,
      }] })
    })
    await test.step('invalid subscription is write-only and has no external effect', async () => {
      await page.getByRole('button', { name: '订阅管理', exact: true }).click()
      await page.getByRole('button', { name: '添加订阅', exact: true }).click()
      const dialog = page.getByRole('dialog')
      const field = dialog.getByLabel('HTTPS 订阅链接', { exact: true })
      await expect(field).toHaveAttribute('type', 'password')
      await dialog.getByLabel('订阅名称').fill('Synthetic feed')
      await field.fill('http://feed.example/synthetic')
      await dialog.getByRole('button', { name: '添加并读取' }).click()
      await expect(dialog.getByRole('alert')).toBeVisible()
      await expect(field).toHaveValue('')
      await page.keyboard.press('Escape')
      expect(await state(page)).toEqual(saved)
      await isolation(application)
    })
  })

  await test.step('verify encrypted state file', async () => {
    const path = join(root, 'user-data/subscriptions-v2.bin')
    expect((await lstat(path)).isFile() && relative(path, await realpath(path)) === '').toBe(true)
    const bytes = await readFile(path)
    expect(bytes.length).toBeGreaterThan(0)
    expect([editedLabel, draftDescription, '"portBindings"', '"schemaVersion"'].some(value => bytes.includes(Buffer.from(value)))).toBe(false)
  })

  await withManager('restart and read persisted draft', 'close restarted instance', async (page, application, restored) => {
    await test.step('restarts without subscription updates or core startup', async () => {
      expect(restored).toEqual(saved)
      await expect(page.getByRole('row').filter({ hasText: editedLabel })).toContainText(draftDescription)
      await expect(page.getByRole('region', { name: '独立端口' })).toHaveCount(0)
      await page.getByRole('button', { name: '设置', exact: true }).click()
      await expect(page.getByRole('region', { name: '独立端口' })).toContainText('未选择内核')
      await isolation(application)
    })
    await test.step('reject duplicate through real IPC', async () => {
      const duplicate = await page.evaluate(({ expectedRevision, port }) => (Reflect.get(window, 'managerApi') as ManagerApi).saveBinding({
        expectedRevision, binding: { port, label: 'T08 rejected duplicate', nodeId: null },
      }), { expectedRevision: restored.revision, port })
      expect(duplicate).toMatchObject({ ok: false, error: { code: 'PORT_DUPLICATE' } })
      expect(await state(page)).toEqual(restored)
    })
    await test.step('reject malformed requests before external effects', async () => {
      const replies = await page.evaluate(async expectedRevision => {
        const api = Reflect.get(window, 'managerApi') as ManagerApi
        const id = '30000000-0000-4000-8000-000000000003'
        return [
          await Reflect.apply(api.pingNodes, api, [{ expectedRevision, nodeIds: [id], port: 1 }]),
          await Reflect.apply(api.manageStandalone, api, [{ action: 'chooseCore', expectedRevision, path: 'synthetic' }]),
          await Reflect.apply(api.saveSubscription, api, [{ expectedRevision, subscriptionName: 'Synthetic', url: 'https://feed.example/synthetic', path: 'synthetic' }]),
        ]
      }, restored.revision)
      expect(replies).toHaveLength(3)
      for (const reply of replies) expect(reply).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
      expect(await state(page)).toEqual(restored)
      await isolation(application)
    })
  })
})
