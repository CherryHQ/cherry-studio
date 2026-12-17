import { expect, type Page } from '@playwright/test'

import { openMarketplace, selectSidebarApp } from '../helpers/navigation'
import { openMcpServers } from '../helpers/settings'

export async function marketplaceNavigation(page: Page): Promise<void> {
  const marketplace = await openMarketplace(page)
  const types = marketplace.getByRole('navigation', { name: 'Resource types' })
  await types.getByRole('button', { name: /^Skill\b/ }).click()
  await expect(marketplace.getByRole('button', { name: 'Add subscription source', exact: true })).toBeVisible()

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
