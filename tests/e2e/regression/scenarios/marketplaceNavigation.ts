import { expect, type Page } from '@playwright/test'

import { extensionsNavigation, openMarketplace, selectSidebarApp } from '../helpers/navigation'
import { closeSettings, openMcpServers } from '../helpers/settings'

export async function marketplaceNavigation(page: Page): Promise<void> {
  const marketplace = await openMarketplace(page)
  const legacyTypes = marketplace.getByRole('complementary', { name: 'Resource types', exact: true })
  const legacy = await legacyTypes.isVisible()
  const sidebar = extensionsNavigation(page)
  const categories = marketplace.getByRole('group', { name: 'Categories', exact: true })
  const addSource = page.getByRole('button', { name: 'Add subscription source', exact: true })
  // The Discover buttons precede the matching My Extensions buttons.
  const discoverMcp = sidebar.getByRole('button', { name: /^MCP(?: \d+)?$/ }).first()
  if (legacy) {
    await legacyTypes.getByTestId('marketplace-type-skill').click()
    await expect(addSource).toBeVisible()

    const agent = legacyTypes.getByTestId('marketplace-type-agent')
    await agent.click()
    await expect(agent).toHaveAttribute('aria-pressed', 'true')
    await expect(categories).toBeVisible()
    await legacyTypes.getByTestId('marketplace-type-mcp').click()
  } else {
    await sidebar
      .getByRole('button', { name: /^Skills(?: \d+)?$/ })
      .first()
      .click()
    await expect(marketplace.getByRole('heading', { name: 'Skills', exact: true })).toBeVisible()
    await expect(marketplace.getByRole('button', { name: 'Add', exact: true })).toBeVisible()
    await expect(categories).toBeVisible()
    await sidebar.getByRole('button', { name: 'Sources', exact: true }).click()
    await expect(addSource).toBeVisible()

    const agent = sidebar.getByRole('button', { name: /^Agents(?: \d+)?$/ }).first()
    await agent.click()
    await expect(agent).toHaveAttribute('data-active', 'true')
    await expect(marketplace.getByRole('heading', { name: 'Agents', exact: true })).toBeVisible()
    await expect(categories).toBeVisible()
    await discoverMcp.click()
    await expect(marketplace.getByRole('heading', { name: 'MCP', exact: true })).toBeVisible()
  }

  const sourceRole = legacy ? 'button' : 'tab'
  const selectedAttribute = legacy ? 'aria-pressed' : 'aria-selected'
  const moreSources = marketplace.getByRole(sourceRole, { name: 'More sources', exact: true })
  await moreSources.click()
  await expect(moreSources).toHaveAttribute(selectedAttribute, 'true')
  const picks = marketplace.getByRole(sourceRole, { name: 'Picks', exact: true })
  await picks.click()
  await expect(picks).toHaveAttribute(selectedAttribute, 'true')

  const search = marketplace.getByRole('textbox', {
    name: legacy ? 'Search resources' : 'Search MCP servers',
    exact: true
  })
  await search.fill('@cherry/filesystem')
  await expect(marketplace.getByText('@cherry/filesystem', { exact: true })).toBeVisible()
  await search.fill('MARKET_01_NO_MATCH_31415')
  await expect(marketplace.getByText('No resources found', { exact: true })).toBeVisible()
  await search.clear()
  await expect(marketplace.getByText('@cherry/filesystem', { exact: true })).toBeVisible()

  if (legacy) await marketplace.getByRole('button', { name: 'Manage MCP', exact: true }).click()
  const management = legacy ? page.locator('[data-ui~="settings.content"]:visible') : await openMcpServers(page)
  await expect(management.getByRole('heading', { name: 'MCP', exact: true })).toBeVisible()
  const addServer = management.getByRole('button', { name: 'Add', exact: true })
  if (legacy) await expect(addServer).toBeVisible()
  await addServer.click()
  const createServer = page.getByRole('menuitem', { name: legacy ? /^Quick Create$/ : /^Add custom MCP server\b/ })
  await expect(createServer).toBeVisible()
  await expect(createServer).toBeEnabled()
  await page.keyboard.press('Escape')
  await expect(createServer).toBeHidden()
  if (legacy) {
    await closeSettings(page)
  } else {
    await discoverMcp.click()
    await expect(marketplace).toBeVisible()
  }
  await selectSidebarApp(page, 'Chat')
}
