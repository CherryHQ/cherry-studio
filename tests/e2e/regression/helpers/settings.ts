import { expect, type Locator, type Page } from '@playwright/test'

import { dismissOnboarding, openLaunchpad, openMarketplace, selectSidebarApp } from './navigation'

export async function openUsage(page: Page): Promise<void> {
  await openLaunchpad(page)
  const usage = page.locator('[data-ui~="app.content"]').getByRole('button', { name: 'Usage', exact: true }).last()
  if (await usage.isVisible()) await usage.click()
  else await openSettingsSection(page, 'Usage')
}

async function openExtensionSection(page: Page, section: 'MCP' | 'Skills' | 'Plugins'): Promise<Locator> {
  const extensions = page.locator('[data-ui~="extensions.view"]:visible')
  const buttonName =
    section === 'MCP'
      ? /^(ModelContextProtocol\s+)?MCP\s+\d+$/
      : section === 'Skills'
        ? /^Skills \d+$/
        : /^Plugins \d+$/
  await extensions
    .getByRole('complementary', { name: 'Extensions', exact: true })
    .getByRole('button', { name: buttonName })
    .click()
  await expect(extensions.getByRole('heading', { name: section, exact: true })).toBeVisible()
  // The Plugins page installs packages through its own button; the other sections use a generic Add menu.
  const primaryAction = extensions.getByRole('button', {
    name: section === 'Plugins' ? 'Install Plugin' : 'Add',
    exact: true
  })
  await expect(primaryAction).toBeVisible()
  return extensions
}

export async function openMcpServers(page: Page): Promise<Locator> {
  const marketplace = await openMarketplace(page)
  const legacyTypes = marketplace.getByRole('complementary', { name: 'Resource types', exact: true })
  if (await legacyTypes.isVisible()) {
    await legacyTypes.getByRole('button', { name: /\bMCP\b/ }).click()
    await marketplace.getByRole('button', { name: 'Manage MCP', exact: true }).click()
    const settings = page.locator('[data-ui~="settings.content"]:visible')
    await expect(settings.getByRole('button', { name: 'Add', exact: true })).toBeVisible()
    return settings
  }
  return openExtensionSection(page, 'MCP')
}

export async function openSkillsLibrary(page: Page): Promise<Locator> {
  await openMarketplace(page)
  return openExtensionSection(page, 'Skills')
}

export async function openPluginsLibrary(page: Page): Promise<Locator> {
  await openMarketplace(page)
  return openExtensionSection(page, 'Plugins')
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
