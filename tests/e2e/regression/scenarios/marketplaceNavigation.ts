import { expect, type Page } from '@playwright/test'

import { openMarketplace, selectSidebarApp } from '../helpers/navigation'
import { openMcpServers } from '../helpers/settings'

export async function marketplaceNavigation(page: Page): Promise<void> {
  const marketplace = await openMarketplace(page)
  const navigation = marketplace.getByRole('complementary', { name: 'Extensions', exact: true })
  await expect(marketplace.getByRole('heading', { name: 'Plugins', exact: true })).toBeVisible()
  const skill = navigation.getByRole('button', { name: /^Skills \d+$/ })
  await skill.click()
  await marketplace.getByRole('radio', { name: 'Get More', exact: true }).click()
  await expect(skill).toHaveAttribute('aria-current', 'page')
  await marketplace.getByRole('button', { name: /^Skill source: / }).click()
  await expect(page.getByRole('menuitem', { name: 'Add subscription source', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')

  const agent = navigation.getByRole('button', { name: /^Agents \d+$/ })
  await agent.click()
  await marketplace.getByRole('radio', { name: 'Templates', exact: true }).click()
  await expect(agent).toHaveAttribute('aria-current', 'page')
  await expect(marketplace.getByRole('group', { name: 'Categories', exact: true })).toBeVisible()

  await navigation.getByRole('button', { name: /^Plugins \d+$/ }).click()
  await expect(marketplace.getByRole('radio', { name: 'Get More', exact: true })).toBeChecked()
  const search = marketplace.getByRole('textbox', { name: 'Search plugins', exact: true })
  await search.fill('@cherry/filesystem')
  await expect(marketplace.getByText('Filesystem', { exact: true })).toBeVisible()
  await search.fill('MARKET_01_NO_MATCH_31415')
  await expect(marketplace.getByText('No resources found', { exact: true })).toBeVisible()
  await search.clear()
  await expect(marketplace.getByText('Filesystem', { exact: true })).toBeVisible()
  await openMcpServers(page)
  await expect(marketplace.getByRole('radio', { name: 'Installed', exact: true })).toBeChecked()
  await agent.click()
  await expect(marketplace.getByRole('radio', { name: 'Templates', exact: true })).toBeChecked()
  await selectSidebarApp(page, 'Chat')
}
