import { expect, type Page } from '@playwright/test'

import { openMarketplace, selectSidebarApp } from '../helpers/navigation'
import { openMcpServers } from '../helpers/settings'

export async function marketplaceNavigation(page: Page): Promise<void> {
  const marketplace = await openMarketplace(page)
  const legacyTypes = marketplace.getByRole('complementary', { name: 'Resource types', exact: true })
  const types = marketplace.getByRole('navigation', { name: 'Resource types', exact: true }).or(legacyTypes)
  await types.getByRole('button', { name: /^Skill\b/ }).click()
  const addSource = 'Add subscription source'
  if (await legacyTypes.isVisible()) {
    await expect(marketplace.getByRole('button', { name: addSource, exact: true })).toBeVisible()
  } else {
    const sourceMenu = marketplace.getByRole('button', { name: /^Skill source: .+$/ })
    await sourceMenu.click()
    const addSourceItem = page.getByRole('menuitem', { name: addSource, exact: true })
    await expect(addSourceItem).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(addSourceItem).toBeHidden()
  }

  const agent = types.getByRole('button', { name: /^Agent\b/ })
  await agent.click()
  await expect(agent).toHaveAttribute('aria-pressed', 'true')
  await expect(marketplace.getByRole('group', { name: 'Categories', exact: true })).toBeVisible()

  await types.getByRole('button', { name: /^(ModelContextProtocol\s+)?MCP\b/ }).click()
  await expect(marketplace.getByRole('button', { name: 'More sources', exact: true })).toBeVisible()
  const search = marketplace.getByRole('textbox', { name: 'Search resources', exact: true })
  await search.fill('@cherry/filesystem')
  await expect(marketplace.getByText('@cherry/filesystem', { exact: true })).toBeVisible()
  await search.fill('MARKET_01_NO_MATCH_31415')
  await expect(marketplace.getByText('No resources found', { exact: true })).toBeVisible()
  await search.clear()
  await expect(marketplace.getByText('@cherry/filesystem', { exact: true })).toBeVisible()
  await openMcpServers(page)
  await selectSidebarApp(page, 'Chat')
}
