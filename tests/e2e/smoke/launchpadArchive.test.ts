import type { ElectronApplication, Page } from '@playwright/test'

import uiLocale from '../../../src/renderer/i18n/locales/en-us.json'
import { ThemeMode } from '../../../src/shared/data/preference/preferenceTypes'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { expect, test } from './fixtures/electron.fixture'
import { uiLocator } from './utils/uiLocator'

const archive = uiLocale['settings.data.trash.title']
const tile = (page: Page, name = archive) =>
  uiLocator(page, 'app.content').locator('button[data-dnd-row-control]:visible').filter({ hasText: name })
const shortcuts = (page: Page) => page.evaluate(() => window.api.preference.get('ui.sidebar_shortcut'))

async function openLaunchpad(page: Page) {
  await page.evaluate(() => window.api.ipcApi.request('navigation.open_route_in_main', { path: '/app/launchpad' }))
  await expect(tile(page)).toBeVisible()
}

async function archiveAssistant(page: Page, name: string) {
  await page.evaluate(async (name) => {
    const created = await window.api.dataApi.request({
      id: crypto.randomUUID(),
      method: 'POST',
      path: '/assistants',
      body: { name }
    })
    if (created.error) throw new Error(created.error.message)
    const { id } = created.data as { id: string }
    await window.api.ipcApi.request('trash.assistant.archive', { assistantId: id, deleteTopics: false })
  }, name)
}

async function changePin(page: Page, name: string, pin: boolean) {
  await tile(page, name).click({ button: 'right' })
  await page
    .getByRole('menuitem', {
      name: uiLocale[pin ? 'launchpad.pin_to_sidebar' : 'launchpad.unpin_from_sidebar'],
      exact: true
    })
    .click()
}

async function reload(page: Page) {
  await page.reload()
  await expect(uiLocator(page, 'app.content').first()).toBeVisible({ timeout: 60000 })
}

test.beforeEach(async ({ mainWindow: page }) => {
  await page.waitForFunction(() => Boolean(window.api?.preference))
  await page.evaluate(async (version) => {
    await window.api.preference.setMultiple({
      'app.language': 'en-US',
      'app.onboarding.provider_setup.status': 'skipped',
      'app.privacy.policy_version': version
    })
  }, LATEST_PRIVACY_POLICY_VERSION)
  await reload(page)
})

test('Archive stays optional and retains its sidebar position across reload and other pins', async ({
  mainWindow: page
}, info) => {
  const sidebar = uiLocator(page, 'app.sidebar')
  const entry = sidebar.getByLabel(archive, { exact: true })
  await expect(sidebar).toBeVisible()
  await expect(entry).toHaveCount(0)
  const initial = await shortcuts(page)
  await page.evaluate(() => window.api.ipcApi.request('navigation.open_route_in_main', { path: '/settings/archive' }))
  await expect(uiLocator(page, 'settings.content').getByText(uiLocale['settings.data.trash.description'])).toBeVisible()
  await page.screenshot({ path: info.outputPath('settings.png') })
  await openLaunchpad(page)
  await changePin(page, archive, true)
  await expect(entry).toBeVisible()
  await expect.poll(async () => (await shortcuts(page)).length).toBe(initial.length + 1)
  const pinned = await shortcuts(page)
  await reload(page)
  await expect(entry).toBeVisible()
  await openLaunchpad(page)
  // Usage left Launchpad (#29187); Files ships unpinned, so it still proves pin order and restore.
  const second = uiLocale['files.title']
  await changePin(page, second, true)
  await expect(sidebar.getByLabel(second, { exact: true })).toBeVisible()
  await changePin(page, second, false)
  await expect.poll(() => shortcuts(page)).toEqual(pinned)
  await entry.click()
  await expect(entry).toHaveAttribute('aria-current', 'page')
  await expect(entry.locator('svg[fill-rule="evenodd"]')).toBeVisible()
  const tab = uiLocator(page, 'app.tab-bar').locator('[data-active="true"]').filter({ hasText: archive })
  await expect(tab.locator('svg.lucide-archive')).toBeVisible()
  const filters = page.getByLabel(uiLocale['settings.data.trash.filter.label'], { exact: true })
  for (const domain of ['all', 'assistants', 'agents', 'topics', 'sessions', 'paintings', 'files'] as const) {
    const label = domain === 'all' ? uiLocale['common.all'] : uiLocale[`settings.data.trash.domain.${domain}`]
    await expect(filters.getByText(label, { exact: true })).toBeVisible()
  }
  await page.screenshot({ path: info.outputPath('pinned.png') })
  await entry.click({ button: 'right' })
  await page.getByRole('menuitem', { name: uiLocale['launchpad.unpin_from_sidebar'], exact: true }).click()
  await expect(entry).toHaveCount(0)
  await expect.poll(() => shortcuts(page)).toEqual(initial)
  await openLaunchpad(page)
  await page.screenshot({ path: info.outputPath('unpinned.png') })
})

test('Archive opens from Launchpad in both themes and restores an archived assistant', async ({
  mainWindow: page
}, info) => {
  const name = 'Archive smoke assistant'
  await archiveAssistant(page, name)
  for (const theme of [ThemeMode.light, ThemeMode.dark]) {
    await page.evaluate((theme) => window.api.preference.set('ui.theme_mode', theme), theme)
    await reload(page)
    await openLaunchpad(page)
    await expect(page.locator('body')).toHaveClass(new RegExp(theme))
    await expect(tile(page).locator('img')).toHaveJSProperty('complete', true)
    await page.screenshot({ path: info.outputPath(`launchpad-${theme}.png`) })
    await tile(page).click()
    await expect(page.getByRole('listitem').getByText(name, { exact: true })).toBeVisible()
    await expect(page.getByRole('combobox', { name: uiLocale['settings.data.trash.retention.label'] })).toBeVisible()
    await expect(page.getByRole('button', { name: uiLocale['settings.data.trash.selection.manage'] })).toBeEnabled()
    await page.screenshot({ path: info.outputPath(`archive-${theme}.png`) })
    await page
      .getByRole('button', { name: uiLocale['settings.data.trash.permanent_delete.label'], exact: true })
      .click()
    await expect(page.getByText(uiLocale['settings.data.trash.permanent_delete.confirm_content'])).toBeVisible()
    await page.screenshot({ path: info.outputPath(`delete-${theme}.png`) })
    await page.keyboard.press('Escape')
  }
  await page.getByRole('button', { name: uiLocale['settings.data.trash.empty_trash.button'] }).click()
  await expect(page.getByText(uiLocale['settings.data.trash.empty_trash.confirm_title'])).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: uiLocale['settings.data.trash.restore.label'], exact: true }).click()
  await expect(page.getByText(uiLocale['settings.data.trash.empty.section']).filter({ visible: true })).toBeVisible()
  await expect(page.getByRole('listitem').getByText(name, { exact: true })).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('restored.png') })
})

async function checkBatchToolbar(page: Page, count: 0 | 1) {
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const restore = button(uiLocale['settings.data.trash.restore.selected'].replace('{{count}}', String(count)))
  const remove = button(uiLocale['settings.data.trash.permanent_delete.selected'].replace('{{count}}', String(count)))
  const done = button(uiLocale['settings.data.trash.selection.done'])
  const controls = [
    page.getByRole('checkbox', { name: uiLocale['settings.data.trash.selection.select_all_visible'] }),
    ...(count ? [button(uiLocale['settings.data.trash.selection.clear'])] : []),
    restore,
    remove,
    done
  ]
  await expect(restore).toBeEnabled({ enabled: count > 0 })
  await expect(remove).toBeEnabled({ enabled: count > 0 })
  const bounds = await done.evaluate(async (el) => {
    const toolbar = el.parentElement!
    toolbar.scrollIntoView({ block: 'center' })
    await Promise.allSettled(toolbar.getAnimations({ subtree: true }).map((animation) => animation.finished))
    const { left, right } = toolbar.getBoundingClientRect()
    return { left, right }
  })
  const width = await page.evaluate(() => innerWidth)
  const boxes = await Promise.all(
    controls.map((control) =>
      control.evaluate((el) => {
        const { left, right, top, bottom, width, height } = el.getBoundingClientRect()
        return {
          label: el.textContent || el.getAttribute('aria-label'),
          left,
          right,
          top,
          bottom,
          width,
          height,
          overflow: el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight
        }
      })
    )
  )
  for (const [index, box] of boxes.entries()) {
    for (const previous of boxes.slice(0, index)) {
      const overlap =
        Math.max(0, Math.min(previous.right, box.right) - Math.max(previous.left, box.left)) *
        Math.max(0, Math.min(previous.bottom, box.bottom) - Math.max(previous.top, box.top))
      expect(overlap, JSON.stringify({ width, previous, box })).toBe(0)
    }
  }
  for (const [index, box] of boxes.entries()) {
    expect(box.width).toBeGreaterThan(0)
    expect(box.height).toBeGreaterThan(0)
    expect(box.left).toBeGreaterThanOrEqual(Math.max(0, bounds.left))
    expect(box.right).toBeLessThanOrEqual(Math.min(width, bounds.right))
    expect(box.overflow, box.label ?? '').toBe(false)
    const previous = boxes[index - 1]
    if (previous)
      expect(box.top >= previous.bottom - 1 || (box.left >= previous.right && box.bottom > previous.top)).toBe(true)
    const control = controls[index]
    await expect(control).toBeVisible()
    if (await control.isEnabled()) await control.click({ trial: true })
  }
  return { restore, remove, done }
}

async function openDetachedArchive(page: Page, electronApp: ElectronApplication) {
  await openLaunchpad(page)
  await tile(page).click({ button: 'right' })
  await page.getByRole('menuitem', { name: uiLocale['tab.open_in_new_window'], exact: true }).click()

  let detached: Page | undefined
  await expect
    .poll(async () => {
      for (const window of electronApp.windows().filter((window) => /\/windows\/subWindow\//.test(window.url()))) {
        if (await window.getByText(uiLocale['settings.data.trash.description']).isVisible()) {
          detached = window
          return true
        }
      }
      return false
    })
    .toBe(true)
  if (!detached) throw new Error('Detached Archive window did not open')

  return detached
}

test('a selected topic and its inline actions fit together at minimum Archive height', async ({
  mainWindow: page,
  electronApp
}) => {
  const name = '空会话'
  const parentName = '默认助手'
  await page.evaluate(
    async ({ name, parentName }) => {
      const assistant = await window.api.dataApi.request({
        id: crypto.randomUUID(),
        method: 'POST',
        path: '/assistants',
        body: { name: parentName }
      })
      if (assistant.error) throw new Error(assistant.error.message)
      const topic = await window.api.dataApi.request({
        id: crypto.randomUUID(),
        method: 'POST',
        path: '/topics',
        body: { name, assistantId: (assistant.data as { id: string }).id }
      })
      if (topic.error) throw new Error(topic.error.message)
      await window.api.ipcApi.request('trash.topic.archive', { topicIds: [(topic.data as { id: string }).id] })
    },
    { name, parentName }
  )

  const detached = await openDetachedArchive(page, electronApp)
  const win = await electronApp.browserWindow(detached)
  const row = detached.getByRole('listitem').filter({ hasText: name })
  const title = row.getByText(name, { exact: true })
  const restore = row.getByRole('button', { name: uiLocale['settings.data.trash.restore.label'], exact: true })
  const remove = row.getByRole('button', { name: uiLocale['settings.data.trash.permanent_delete.label'], exact: true })
  await expect(row.getByTitle(parentName)).toBeAttached()
  for (const width of [400, 440, 560]) {
    await win.evaluate((window, width) => {
      window.setContentSize(width, 300)
      window.webContents.setZoomFactor(2)
    }, width)
    await expect.poll(() => detached.evaluate(() => [innerWidth, innerHeight])).toEqual([width / 2, 150])
    await detached.getByRole('button', { name: uiLocale['settings.data.trash.selection.manage'] }).click()
    const selection = row.getByRole('checkbox')
    await selection.check()
    await expect(selection).toBeChecked()
    await title.hover()
    await expect(title).toHaveAttribute('title', name)
    await remove.evaluate((el) => el.scrollIntoView({ block: 'end' }))
    const viewport = await row.evaluate((el) => {
      const bounds = el.closest('[data-slot="scroll-area-viewport"]')!.getBoundingClientRect()
      return { top: bounds.top, bottom: bounds.bottom, height: bounds.height }
    })
    const [heading, left, right] = await Promise.all(
      [title, restore, remove].map((locator) =>
        locator.evaluate((el) => {
          const { top, bottom, left, right, width, height } = el.getBoundingClientRect()
          return { top, bottom, left, right, width, height, clipped: el.scrollWidth > el.clientWidth }
        })
      )
    )
    expect(viewport.height).toBe(112)
    expect(Math.max(left.bottom, right.bottom) - heading.top).toBeLessThanOrEqual(viewport.height)
    expect(heading.width).toBeGreaterThan(0)
    expect(heading.clipped).toBe(false)
    for (const box of [heading, left, right]) {
      expect(box.top).toBeGreaterThanOrEqual(viewport.top)
      expect(box.bottom).toBeLessThanOrEqual(viewport.bottom)
      expect(box.left).toBeGreaterThanOrEqual(0)
      expect(box.right).toBeLessThanOrEqual(width / 2)
    }
    expect(left.right).toBeLessThanOrEqual(right.left)
    for (const button of [left, right]) {
      expect(button.width).toBe(32)
      expect(button.height).toBe(32)
    }
    for (const action of [restore, remove]) {
      await expect(action).toBeInViewport({ ratio: 1 })
      await action.click({ trial: true })
    }
    await detached.getByRole('button', { name: uiLocale['settings.data.trash.selection.done'] }).click()
  }
})

test('a selected assistant keeps its name and actions reachable in a narrow detached Archive', async ({
  mainWindow: page,
  electronApp
}) => {
  const name = 'MCV compact batch sample'
  await archiveAssistant(page, name)
  const detached = await openDetachedArchive(page, electronApp)
  const manage = detached.getByRole('button', { name: uiLocale['settings.data.trash.selection.manage'] })
  const win = await electronApp.browserWindow(detached)
  await manage.click()
  await checkBatchToolbar(detached, 0)
  const row = detached.getByRole('listitem').filter({ hasText: name })
  const selection = row.getByRole('checkbox')
  await selection.check()

  await checkBatchToolbar(detached, 1)
  // Leave room for window chrome to avoid the content-height clamp on macOS runners with a 720 DIP work area.
  const workAreaHeight = await electronApp.evaluate(({ screen }) => screen.getPrimaryDisplay().workAreaSize.height)
  const boundedHeight = Math.max(480, Math.min(700, workAreaHeight - 80))
  const contentHeight = boundedHeight - (boundedHeight % 2)
  const resize = async (archiveWindow: Page, width: number) => {
    await win.evaluate(
      (window, { width, contentHeight }) => {
        window.setContentSize(width * 2, contentHeight)
        window.webContents.setZoomFactor(2)
      },
      { width, contentHeight }
    )
    await expect.poll(() => archiveWindow.evaluate(() => [innerWidth, innerHeight])).toEqual([width, contentHeight / 2])
  }
  for (const width of [200, 260, 360]) {
    await resize(detached, width)
    await checkBatchToolbar(detached, 1)
    await selection.uncheck()
    await checkBatchToolbar(detached, 0)
    await selection.check()
  }

  await resize(detached, 200)
  await row.scrollIntoViewIfNeeded()
  await expect(selection).toBeChecked()
  const title = row.getByText(name, { exact: true })
  await title.hover()
  await expect(title).toHaveAttribute('title', name)
  for (const label of ['restore.label', 'permanent_delete.label'] as const) {
    const action = row.getByRole('button', { name: uiLocale[`settings.data.trash.${label}`], exact: true })
    await expect(action).toBeInViewport({ ratio: 1 })
    await action.click({ trial: true })
  }

  const { remove, restore, done } = await checkBatchToolbar(detached, 1)
  await remove.click()
  const confirmation = detached.getByRole('dialog', {
    name: uiLocale['settings.data.trash.permanent_delete.confirm_title'].replace('{{name}}', name)
  })
  await expect(confirmation).toBeVisible()
  await detached.getByRole('button', { name: uiLocale['common.cancel'], exact: true }).click()
  await expect(confirmation).toBeHidden()
  await expect(selection).toBeChecked()
  await restore.click()
  await expect(row).toHaveCount(0)
  await expect(detached.getByText(uiLocale['settings.data.trash.empty.section'])).toBeVisible()
  await done.click()
  await expect(manage).toBeVisible()
})
