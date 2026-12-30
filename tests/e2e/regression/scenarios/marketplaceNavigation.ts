import { expect, type Page } from '@playwright/test'

import { openMarketplace, selectSidebarApp } from '../helpers/navigation'
import { openMcpServers } from '../helpers/settings'

export async function marketplaceNavigation(page: Page): Promise<void> {
  const marketplace = await openMarketplace(page)
  const skill = marketplace.getByTestId('marketplace-type-skill')
  await skill.click()
  await expect(skill).toHaveAttribute('aria-pressed', 'true')
  await marketplace.getByRole('button', { name: /^Skill source: / }).click()
  await expect(page.getByRole('menuitem', { name: 'Add subscription source', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')

  const agent = marketplace.getByTestId('marketplace-type-agent')
  await agent.click()
  await expect(agent).toHaveAttribute('aria-pressed', 'true')
  await expect(marketplace.getByRole('group', { name: 'Categories', exact: true })).toBeVisible()

  const mcp = marketplace.getByTestId('marketplace-type-mcp')
  await mcp.click()
  await expect(mcp).toHaveAttribute('aria-pressed', 'true')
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
