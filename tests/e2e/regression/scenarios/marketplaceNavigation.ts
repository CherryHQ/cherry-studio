import { expect, type Page } from '@playwright/test'

import { openMarketplace, selectSidebarApp } from '../helpers/navigation'
import { openMcpServers } from '../helpers/settings'

export async function marketplaceNavigation(page: Page): Promise<void> {
  const marketplace = await openMarketplace(page)
  const select = async (type: 'Plugins' | 'Skills' | 'Agents') => {
    const tab = marketplace.getByRole('radio', { name: type, exact: true })
    await tab.click()
    await expect(tab).toBeChecked()
  }

  await expect(marketplace.getByRole('radio', { name: 'Plugins', exact: true })).toBeChecked()
  await select('Skills')
  await marketplace.getByRole('button', { name: /^Skill source: / }).click()
  await expect(page.getByRole('menuitem', { name: 'Add subscription source', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')

  await select('Agents')
  await expect(marketplace.getByRole('group', { name: 'Categories', exact: true })).toBeVisible()

  await select('Plugins')
  const search = marketplace.getByRole('textbox', { name: 'Search plugins', exact: true })
  await search.fill('@cherry/filesystem')
  await expect(marketplace.getByText('Filesystem', { exact: true })).toBeVisible()
  await search.fill('MARKET_01_NO_MATCH_31415')
  await expect(marketplace.getByText('No resources found', { exact: true })).toBeVisible()
  await search.clear()
  await expect(marketplace.getByText('Filesystem', { exact: true })).toBeVisible()
  await openMcpServers(page)
  await selectSidebarApp(page, 'Chat')
}
