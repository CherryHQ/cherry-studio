import type { Locator, Page } from '@playwright/test'
import { expect } from '@playwright/test'

const globalSidebar = (page: Page) => page.locator('#app-sidebar')

export async function resizeGlobalSidebar(page: Page, width: number): Promise<number> {
  const sidebar = globalSidebar(page)
  const renderedWidth = () => sidebar.evaluate((element) => Math.round(element.getBoundingClientRect().width))
  const previous = await renderedWidth()
  if (previous === width) return previous

  const handle = sidebar.locator('.cursor-col-resize')
  await expect(handle).toBeVisible()
  const bounds = await handle.boundingBox()
  if (!bounds) throw new Error('Global sidebar resize handle has no bounds')
  const y = bounds.y + bounds.height / 2
  const left = await sidebar.evaluate((element) => element.getBoundingClientRect().left)
  await page.mouse.move(bounds.x + bounds.width * 0.75, y)
  await page.mouse.down()
  try {
    await page.mouse.move(left + width, y, { steps: 12 })
  } finally {
    await page.mouse.up()
  }
  await page.mouse.move(left + width + 48, y)
  await expect.poll(renderedWidth).toBe(width)
  return previous
}

export async function revealGlobalSidebar(page: Page): Promise<void> {
  const sidebar = globalSidebar(page)
  const accountTrigger = sidebar.locator('button[data-notification-anchor]:not([inert] *)')
  if (await accountTrigger.isVisible()) return
  await sidebar.locator('.cursor-col-resize').hover()
  await expect(accountTrigger).toBeVisible()
}

export async function showConversationSidebar(chatView: Locator): Promise<Locator> {
  const topics = chatView.locator('[data-ui~="chat.topic-list"]:visible').first()
  const showSidebar = chatView.getByRole('button', { name: 'Show Sidebar', exact: true }).first()
  await expect(topics.or(showSidebar).first()).toBeVisible({ timeout: 20_000 })
  if (!(await topics.isVisible())) await showSidebar.click()
  await expect(topics).toBeVisible({ timeout: 20_000 })
  return topics
}

export async function openConversationListOptions(view: Locator): Promise<void> {
  const options = view.getByRole('button', { name: 'List options', exact: true })
  const showSidebar = view.getByRole('button', { name: 'Show Sidebar', exact: true })
  await expect(options.or(showSidebar).first()).toBeVisible()
  if (!(await options.isVisible())) await showSidebar.click()
  await options.click()
}

export async function selectConversationListOption(
  view: Locator,
  section: 'Group by' | 'Sort by',
  option: string
): Promise<void> {
  const page = view.page()
  await openConversationListOptions(view)
  await page.getByRole('menuitem', { name: new RegExp(`^${section}\\b`) }).press('ArrowRight')
  await page.getByRole('menuitemradio', { name: option, exact: true }).click()
  await expect(view.getByRole('button', { name: 'List options', exact: true })).toHaveAttribute(
    'aria-expanded',
    'false'
  )
}

/** Polls until no dialog is mounted; returns false when the budget runs out. */
async function waitForDialogsGone(page: Page, timeout: number): Promise<boolean> {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if ((await page.getByRole('dialog').count()) === 0) return true
    await page.waitForTimeout(100)
  }
  return (await page.getByRole('dialog').count()) === 0
}

export async function dismissTransientDialogs(page: Page): Promise<void> {
  // Escape also closes popovers; repeated presses let nested dialogs finish their exit animations.
  await page.keyboard.press('Escape')
  for (let attempt = 0; attempt < 3; attempt++) {
    // A dialog that is merely animating out still counts as mounted, so wait for the count to
    // drop before deciding another attempt is needed.
    if (await waitForDialogsGone(page, 1_500)) return
    // Some dialogs (channel config, key setup) have no Escape handler — only their own close
    // button removes them, and one left open used to fail every later test on the same page.
    const discard = page
      .getByRole('dialog')
      .getByRole('button', { name: /^(Discard changes|Discard|放弃|丢弃)$/ })
      .first()
    const close = page
      .getByRole('dialog')
      .getByRole('button', { name: /^(关闭|Close)$/ })
      .first()
    if (await discard.isVisible().catch(() => false)) {
      await discard.click({ timeout: 2_000 }).catch(() => undefined)
    } else if (await close.isVisible().catch(() => false)) {
      await close.click({ timeout: 2_000 }).catch(() => undefined)
    } else {
      await page.keyboard.press('Escape')
    }
  }
  // Keep the original 10s budget: 3 attempts plus this tail, so a slow exit never fails a test.
  if (await waitForDialogsGone(page, 5_000)) return
  const leftover = page.getByRole('dialog')
  const count = await leftover.count()
  const names = await leftover.evaluateAll((nodes) =>
    nodes.map((node) => (node.getAttribute('aria-label') || node.textContent || '').trim().slice(0, 40))
  )
  // Fail with the offending dialog named: an anonymous "expected 0, received 1" hides the leak.
  throw new Error(`dialogs survived dismissal: ${count} still open (${names.join(' | ')})`)
}

export async function dismissOnboarding(page: Page): Promise<void> {
  const button = page.getByRole('button', { name: 'Set up later', exact: true })
  if (await button.isVisible().catch(() => false)) await button.click()
  await expect(page.locator('#app-sidebar, [data-ui~="settings.view"]:visible').first()).toBeVisible({
    timeout: 30_000
  })
}

export async function openLaunchpad(page: Page): Promise<void> {
  await dismissOnboarding(page)
  if (await page.getByRole('heading', { name: 'Apps', exact: true }).isVisible()) return
  await leaveSettings(page)
  const tabBar = page.locator('[data-ui~="app.tab-bar"]')
  const tabBarLaunchpad = tabBar.locator(
    'button[data-launchpad-button], button[aria-label="Launchpad"]:not([data-tab-id])'
  )
  if (await tabBarLaunchpad.isVisible()) {
    // Move beyond the floating sidebar so it can dismiss before the click.
    const bounds = await tabBar.boundingBox()
    if (bounds) await page.mouse.move(bounds.x + bounds.width - 1, bounds.y + bounds.height / 2)
    await tabBarLaunchpad.click()
  } else {
    await revealGlobalSidebar(page)
    await globalSidebar(page)
      .getByRole('button', { name: 'Launchpad', exact: true })
      .and(page.locator('button'))
      .click()
  }
  await expect(page.getByRole('heading', { name: 'Apps', exact: true })).toBeVisible()
}

export async function openLaunchpadApp(page: Page, name: string): Promise<void> {
  await openLaunchpad(page)
  const content = page.locator('[data-ui~="app.content"]')
  const marketplaceLabel = /^(Marketplace|Extensions)$/
  if (marketplaceLabel.test(name)) {
    const apps = content
      .locator('section:visible')
      .filter({ has: page.getByRole('heading', { name: 'Apps', exact: true }) })
    await apps.getByRole('button', { name: marketplaceLabel }).and(page.locator('button')).click()
    return
  }
  await content.getByRole('button', { name, exact: true }).last().click()
}

export async function openMarketplace(page: Page): Promise<Locator> {
  await openLaunchpadApp(page, 'Extensions')
  const marketplace = page.getByTestId('marketplace-page').filter({ visible: true })
  await expect(marketplace).toBeVisible()
  return marketplace
}

async function openAccountMenu(page: Page): Promise<Locator> {
  const label = /^(Account menu|账户菜单)$/
  const accountMenu = page.getByRole('menu').and(page.locator('[aria-label="Account menu"], [aria-label="账户菜单"]'))
  if (!(await accountMenu.isVisible())) {
    const toolbarTrigger = page.locator('[data-ui~="app.tab-bar"]').getByRole('button', { name: label })
    if (await toolbarTrigger.isVisible()) {
      await toolbarTrigger.click()
    } else {
      await revealGlobalSidebar(page)
      await globalSidebar(page).locator('button[data-notification-anchor]').click()
    }
  }
  await expect(accountMenu).toBeVisible()
  return accountMenu
}

async function leaveSettings(page: Page): Promise<void> {
  const settings = page.locator('[data-ui~="settings.view"]:visible')
  if (!(await settings.isVisible())) return
  await page.locator('[data-ui~="app.tab-bar"]').getByRole('button', { name: 'Back', exact: true }).click()
  await expect(settings).toHaveCount(0)
}

export async function openHelpMenu(page: Page): Promise<void> {
  const accountMenu = await openAccountMenu(page)
  // 账户面板入口统一是 DropdownMenuItem（role=menuitem），Help 与 Settings 同款，按标签前缀匹配
  await accountMenu.getByRole('menuitem', { name: /^(Help|帮助)/ }).click({ timeout: 5_000 })
}

export async function selectSidebarApp(page: Page, name: string): Promise<void> {
  await dismissOnboarding(page)
  if (name === 'Settings') {
    const settings = page.locator('[data-ui~="settings.view"]:visible')
    // The account menu re-renders while its entry animation runs, so a single click can land on
    // a detached item and leave the menu closed; retry the whole open-then-click sequence.
    await expect(async () => {
      if (await settings.isVisible()) return
      if (await page.locator('[data-slot="dialog-overlay"]:visible').first().isVisible()) {
        await dismissTransientDialogs(page)
      }
      const toolbarSettings = page
        .locator('[data-ui~="app.tab-bar"]')
        .getByRole('button', { name: /^(Settings|设置)$/ })
        .and(page.locator('button:not([data-tab-id])'))
      if (await toolbarSettings.isVisible()) {
        await toolbarSettings.click()
      } else {
        const accountMenu = await openAccountMenu(page)
        await accountMenu.getByRole('menuitem', { name: /^(Settings|设置)/ }).click({ timeout: 5_000 })
      }
      await expect(settings).toBeVisible({ timeout: 5_000 })
    }).toPass({ timeout: 30_000 })
    return
  }
  const targetView = {
    Chat: '[data-ui~="chat.view"]:visible',
    Files: '[data-ui~="files.view"]:visible',
    Settings: '[data-ui~="settings.view"]:visible',
    Work: '[data-ui~="agent.view"]:visible'
  }[name]
  await leaveSettings(page)
  if (name === 'Files') {
    const files = page.locator('[data-ui~="files.view"]:visible')
    const activeTab = page
      .locator('[data-ui~="app.tab-bar"]')
      .getByRole('button', { name, exact: true })
      .and(page.locator('[data-tab-id][data-active="true"]'))
    // Launchpad replaces the current route, including any restored file preview.
    if (await files.or(activeTab).first().isVisible()) {
      await expect(files).toBeVisible({ timeout: 30_000 })
      return
    }
  }
  const sidebarButton = globalSidebar(page)
    .getByRole('button', { name, exact: true })
    .and(page.locator('button'))
    .first()
  if (!(await sidebarButton.isVisible())) await revealGlobalSidebar(page)
  if (await sidebarButton.isVisible()) {
    await sidebarButton.click({ noWaitAfter: true })
  } else {
    await openLaunchpadApp(page, name)
  }
  if (targetView) await expect(page.locator(targetView).first()).toBeVisible({ timeout: 30_000 })
}

export interface ActiveRoute {
  pathname: string
  params: Record<string, string>
}

/**
 * Tab routes live in a per-tab MemoryRouter; the persisted tab cache is the only place the URL shows up.
 * Query values come back decoded, so a link and its destination compare equal for any encoding.
 */
export const readActiveRoute = (page: Page): Promise<ActiveRoute | null> =>
  page.evaluate(() => {
    const raw = localStorage.getItem('cs_cache_persist')
    if (!raw) return null
    const cache = JSON.parse(raw) as {
      'ui.tab.normal_tabs'?: { id: string; url: string }[]
      'ui.tab.pinned_tabs'?: { id: string; url: string }[]
      'ui.tab.active_tab_id'?: string
    }
    const tabs = [...(cache['ui.tab.normal_tabs'] ?? []), ...(cache['ui.tab.pinned_tabs'] ?? [])]
    const tab = tabs.find((candidate) => candidate.id === cache['ui.tab.active_tab_id'])
    if (!tab) return null
    const url = new URL(tab.url, 'https://regression.invalid')
    return { pathname: url.pathname, params: Object.fromEntries(url.searchParams) }
  })
