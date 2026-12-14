import { expect, type Page } from '@playwright/test'

import { dismissTransientDialogs, selectSidebarApp, showConversationSidebar } from './helpers/navigation'

export async function prepareScenario(page: Page): Promise<void> {
  await page.bringToFront()
  await dismissTransientDialogs(page)
  await page.evaluate(async () => {
    await window.api.preference.setMultiple({
      'app.language': 'en-US',
      'app.onboarding.provider_setup.status': 'skipped',
      'app.privacy.data_collection.enabled': false,
      'feature.quick_assistant.enabled': false,
      'feature.selection.enabled': false
    })
  })
  await expect(page.locator('html')).toHaveAttribute('lang', 'en-US')
  await selectSidebarApp(page, 'Work')
  const view = page.locator('[data-ui~="agent.view"]:visible').first()
  const back = view.getByRole('button', { name: 'Back', exact: true })
  if (await back.isVisible()) await back.click()
  await showConversationSidebar(view)
}
