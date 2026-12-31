import type { Locator, Page } from '@playwright/test'
import { expect } from '@playwright/test'

import type { RegressionApp } from '../RegressionApp'
import { ensureCustomChatProvider, selectVisibleModel } from './models'
import { selectSidebarApp, showConversationSidebar } from './navigation'
import { closeSettings } from './settings'

export function customAssistantName(app: RegressionApp): string {
  return app.resourceName('Cherry Regression Agent 31415')
}

/**
 * Create the regression agent through the manual wizard.
 *
 * The create dialog opens on an entry view (avatar, name, purpose, model) whose footer offers
 * "Manual create" / "Auto create". Filling the purpose field prefills System Prompt on transition
 * to manual steps.
 */
export async function ensureCustomAssistant(app: RegressionApp, page: Page): Promise<void> {
  const name = customAssistantName(app)
  const providerId = await ensureCustomChatProvider(app, page)
  await closeSettings(page)
  await selectSidebarApp(page, 'Work')
  const view = page.locator('[data-ui~="agent.view"]:visible').first()
  const sidebar = await showConversationSidebar(view)
  const agent = sidebar.getByText(name, { exact: true }).first()

  if (!(await agent.isVisible().catch(() => false))) {
    await view.getByRole('button', { name: 'Add Agent', exact: true }).click({ noWaitAfter: true })
    const newAgentMenuItem = page.getByRole('option', { name: 'New Agent', exact: true })
    if (await newAgentMenuItem.isVisible({ timeout: 500 }).catch(() => false)) {
      await newAgentMenuItem.click()
    }

    const dialog = page.getByRole('dialog').last()
    await expect(dialog).toBeVisible()

    await dialog.getByPlaceholder(/^(Name your agent|Enter a name|Name this resource)$/).fill(name)
    const purpose = dialog.getByPlaceholder(/^What should it help you with\?/)
    if (await purpose.isVisible().catch(() => false)) {
      await purpose.fill('You must always include the exact phrase ASSISTANT_PROMPT_PASS in every response.')
    }

    await dialog.locator('[aria-label="Model"]').click()
    await selectVisibleModel(page, app.config.customProvider.chatModel, providerId)

    const manual = dialog.getByRole('button', { name: 'Manual create', exact: true })
    if (await manual.isVisible().catch(() => false)) {
      await manual.click()
    }

    const createButton = dialog.getByRole('button', { name: 'Create', exact: true })
    const nextButton = dialog.getByRole('button', { name: 'Next', exact: true })
    for (let step = 0; step < 8 && !(await createButton.isVisible().catch(() => false)); step++) {
      await nextButton.click()
    }
    await createButton.click()

    const startConversation = dialog.getByRole('button', { name: 'Start conversation', exact: true })
    if (await startConversation.isVisible({ timeout: 5_000 }).catch(() => false)) {
      await startConversation.click()
      await expect(dialog).toBeHidden()
    } else {
      await expect(dialog).toBeHidden()
    }
  } else {
    await agent.click({ noWaitAfter: true })
  }

  await expect(agent).toBeVisible()
}

export async function openAssistantEditor(page: Page, name: string): Promise<Locator> {
  const chat = page.locator('[data-ui~="chat.view"]:visible')
  const topics = await showConversationSidebar(chat)
  const group = topics
    .locator('[data-ui~="chat.group-header"][data-ui~="part:context-menu-trigger"]')
    .filter({ has: page.getByText(name, { exact: true }) })
  await group.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Edit Assistant', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Edit Assistant', exact: true })
  await expect(dialog.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue(name)
  return dialog
}

export async function linkAssistantKnowledge(page: Page, name: string): Promise<void> {
  await page
    .getByRole('dialog', { name: 'Edit Agent', exact: true })
    .getByRole('button', { name: /^Knowledge\b/ })
    .click()
  const dialog = page.getByRole('dialog', { name: 'Edit Agent', exact: true })
  const link = dialog.getByRole('switch', { name, exact: true })
  if (await link.isVisible({ timeout: 2_000 }).catch(() => false)) {
    await link.setChecked(true)
    await expect(link).toBeChecked()
    await dialog.getByRole('button', { name: 'Close', exact: true }).first().click()
    return
  }
  const knowledge = page.getByRole('dialog', { name: 'Knowledge', exact: true })
  const kbSwitch = knowledge.getByRole('switch', { name, exact: true })
  await kbSwitch.setChecked(true)
  await expect(kbSwitch).toBeChecked()
  await knowledge.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(knowledge).toBeHidden()
}
