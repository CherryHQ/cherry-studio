import { expect, type Locator, type Page } from '@playwright/test'

import { dismissOnboarding, openLaunchpad, openMarketplace, selectSidebarApp } from './navigation'

export async function openUsage(page: Page): Promise<void> {
  await openLaunchpad(page)
  const usage = page.locator('[data-ui~="app.content"]').getByRole('button', { name: 'Usage', exact: true }).last()
  if (await usage.isVisible()) await usage.click()
  else await openSettingsSection(page, 'Usage')
}

async function openExtensionSection(page: Page, section: 'Plugins' | 'Skills'): Promise<Locator> {
  await openMarketplace(page)
  const extensions = page.locator('[data-ui~="extensions.view"]:visible')
  const navigation = extensions.getByRole('complementary', { name: 'Extensions', exact: true })
  const myExtensionsItems = navigation.locator(
    ':text-is("My Extensions") ~ [data-slot="menu-item"]:not(:text-is("My Extensions") ~ [data-slot="menu-divider"] ~ *)'
  )
  await myExtensionsItems.and(navigation.getByRole('button', { name: new RegExp(`^${section}\\s+\\d+$`) })).click()
  await expect(extensions.getByRole('heading', { name: section, exact: true })).toBeVisible()
  await expect(extensions.getByRole('button', { name: 'Custom', exact: true })).toBeVisible()
  return extensions
}

/** MCP servers are listed together with the installed plugins. */
export async function openMcpServers(page: Page): Promise<Locator> {
  return openExtensionSection(page, 'Plugins')
}

export async function openSkillsLibrary(page: Page): Promise<Locator> {
  return openExtensionSection(page, 'Skills')
}

export async function closeOpenSettingsDrawer(page: Page): Promise<void> {
  const drawer = page.locator('[data-slot="page-side-panel"][role="dialog"]:visible').first()
  if (!(await drawer.isVisible().catch(() => false))) return

  await page.keyboard.press('Escape')
  if (await drawer.isVisible().catch(() => false)) {
    const closed = await drawer
      .waitFor({ state: 'hidden', timeout: 1_000 })
      .then(() => true)
      .catch(() => false)
    if (!closed) await drawer.getByRole('button', { name: 'Close', exact: true }).click()
  }
  await expect(drawer).toBeHidden()
}

export async function openSettingsSection(page: Page, section: string): Promise<void> {
  await dismissOnboarding(page)
  await page.keyboard.press('Escape')
  await closeOpenSettingsDrawer(page)
  await selectSidebarApp(page, 'Settings')
  const navigation = page.locator('[data-ui~="settings.navigation"]:visible')
  const sectionButton = navigation.locator('[data-slot="menu-item"]').filter({ hasText: section }).first()
  if (await sectionButton.count()) {
    await sectionButton.click()
    return
  }
  const toolsName = /^(Tools|Built-in Tools)$/
  await navigation.getByRole('button', { name: toolsName }).click()
  await page.getByRole('navigation', { name: toolsName }).getByRole('button', { name: section, exact: true }).click()
}

export async function openWebSearchProviderConfiguration(page: Page, capability: 'search' | 'fetch'): Promise<Locator> {
  const name =
    capability === 'search' ? /^(Keyword search|Search service provider)$/ : /^(Read web pages|URL fetch provider)$/
  const section = page.getByRole('region', { name })
  await expect(section).toBeVisible()
  const configure = section.getByRole('button', { name: /^Configure / })
  if (await configure.isVisible()) await configure.click()
  return section
}

export async function closeSettings(page: Page): Promise<void> {
  await closeOpenSettingsDrawer(page)
  const tabBar = page.locator('[data-ui~="app.tab-bar"]')
  await tabBar.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(page.locator('[data-ui~="settings.view"]:visible')).toHaveCount(0)
  await expect(tabBar.locator('button[data-tab-id][data-active="true"]')).toBeVisible()
}
