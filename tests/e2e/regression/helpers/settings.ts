import { expect, type Locator, type Page } from '@playwright/test'

import { dismissOnboarding, extensionsNavigation, openLaunchpad, openMarketplace, selectSidebarApp } from './navigation'

export async function openUsage(page: Page): Promise<void> {
  await openLaunchpad(page)
  const usage = page.locator('[data-ui~="app.content"]').getByRole('button', { name: 'Usage', exact: true }).last()
  if (await usage.isVisible()) await usage.click()
  else await openSettingsSection(page, 'Usage')
}

async function openExtensionSection(page: Page, section: 'MCP' | 'Skills'): Promise<Locator> {
  const extensions = page.locator('[data-ui~="extensions.view"]:visible')
  if (!(await extensions.isVisible())) await openMarketplace(page)
  // Discover precedes My Extensions, whose buttons repeat the labels with their own counts.
  const buttons = extensionsNavigation(page).getByRole('button', { name: new RegExp(`^${section}(?: \\d+)?$`) })
  await buttons.nth(1).click()
  await expect(extensions.getByTestId('marketplace-page')).toBeHidden()
  await expect(extensions.getByRole('heading', { name: section, exact: true })).toBeVisible()
  await expect(extensions.getByRole('button', { name: 'Add', exact: true })).toBeVisible()
  return extensions
}

export async function openMcpServers(page: Page): Promise<Locator> {
  return openExtensionSection(page, 'MCP')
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
  await page.locator('[data-ui~="app.tab-bar"]').getByRole('button', { name: 'Back', exact: true }).click()
  await expect(page.locator('[data-ui~="settings.view"]:visible')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Chat', exact: true }).first()).toBeVisible()
}
