import type { Page } from '@playwright/test'

import { openLaunchpad } from './navigation'

/** Opens Agent Services from Launchpad and selects the CLI tool named by its navigation label. */
export async function openCodeTool(page: Page, name: string): Promise<void> {
  await openLaunchpad(page)
  await page
    .locator('[data-ui~="app.content"]:visible')
    .getByRole('button', { name: /^(Agents|Agent services|Code|Code Mate)$/ })
    .last()
    .click()
  await page
    .locator('[data-ui~="code.navigation"]:visible')
    .getByRole('button', { name: new RegExp(`^${name}(?:\\s|$)`) })
    .first()
    .click()
}
