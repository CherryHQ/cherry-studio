import { expect, type Page } from '@playwright/test'

import { extensionsNavigation, openMarketplace, selectSidebarApp } from '../helpers/navigation'
import { closeSettings, openMcpServers } from '../helpers/settings'

export async function marketplaceNavigation(page: Page): Promise<void> {
  const marketplace = await openMarketplace(page)
  const legacyTypes = marketplace.getByRole('complementary', { name: 'Resource types', exact: true })
  const resourceTypes = marketplace.getByRole('navigation', { name: 'Resource types', exact: true }).or(legacyTypes)
  const legacy = await legacyTypes.isVisible()
  const sidebar = extensionsNavigation(page)
  const discover = sidebar.getByRole('button', { name: 'Discover', exact: true })
  const categories = marketplace.getByRole('group', { name: 'Categories', exact: true })
  const addSource = 'Add subscription source'

  const skill = resourceTypes.getByTestId('marketplace-type-skill')
  await skill.click()
  await expect(skill).toHaveAttribute('aria-pressed', 'true')
  if (legacy) {
    await expect(marketplace.getByRole('button', { name: addSource, exact: true })).toBeVisible()
  } else {
    await expect(marketplace.getByRole('button', { name: 'Add', exact: true })).toBeVisible()
    await expect(categories).toBeVisible()
    await categories.getByRole('button', { name: 'Skill source: Picks', exact: true }).click()
    const addSourceItem = page.getByRole('menuitem', { name: addSource, exact: true })
    await expect(addSourceItem).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(addSourceItem).toBeHidden()

    await sidebar.getByRole('button', { name: 'Subscription Sources', exact: true }).click()
    await expect(page.getByRole('button', { name: addSource, exact: true })).toBeVisible()
    await discover.click()
  }

  const agent = resourceTypes.getByTestId('marketplace-type-agent')
  await agent.click()
  await expect(agent).toHaveAttribute('aria-pressed', 'true')
  await expect(categories).toBeVisible()

  const mcp = resourceTypes.getByTestId('marketplace-type-mcp')
  await mcp.click()
  await expect(mcp).toHaveAttribute('aria-pressed', 'true')
  const moreSources = marketplace.getByRole('button', { name: 'More sources', exact: true })
  await moreSources.click()
  await expect(moreSources).toHaveAttribute('aria-pressed', 'true')
  const picks = marketplace.getByRole('button', { name: 'Picks', exact: true })
  await picks.click()
  await expect(picks).toHaveAttribute('aria-pressed', 'true')

  const search = marketplace.getByRole('textbox', { name: 'Search resources', exact: true })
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
  await expect(addServer).toBeVisible()
  await addServer.click()
  const createServer = page.getByRole('menuitem', { name: legacy ? /^Quick Create$/ : /^Add custom MCP server\b/ })
  await expect(createServer).toBeVisible()
  await expect(createServer).toBeEnabled()
  await page.keyboard.press('Escape')
  await expect(createServer).toBeHidden()
  if (legacy) {
    await closeSettings(page)
  } else {
    await discover.click()
    await expect(marketplace).toBeVisible()
  }
  await selectSidebarApp(page, 'Chat')
}
