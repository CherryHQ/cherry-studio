import { selectSidebarApp } from '../regression/navigation'
import { expect, test } from './fixtures/electron.fixture'
import { createSmokeAgent, createSmokeSession, deleteSmokeAgentPermanently } from './utils/agentConversation'

test('Work tabs display their own session names and update a background tab after renaming', async ({
  mainWindow: page
}, testInfo) => {
  const firstName = 'Tab title Alpha'
  const secondName = 'Tab title Beta'
  const renamedName = 'Renamed Alpha'
  let agentId: string | undefined

  await page.evaluate(() =>
    window.api.preference.setMultiple({
      'app.language': 'en-US',
      'app.onboarding.provider_setup.status': 'skipped',
      'app.privacy.data_collection.enabled': false,
      'feature.quick_assistant.enabled': false,
      'feature.selection.enabled': false,
      'agent.session.display_mode': 'time'
    })
  )

  try {
    const agent = await createSmokeAgent(page, { name: 'Tab title agent' })
    agentId = agent.id
    for (const name of [firstName, secondName]) {
      await createSmokeSession(page, { agentId: agent.id, name })
    }

    await page.reload()
    await selectSidebarApp(page, 'Work')
    const sessionList = page.getByTestId('resource-list-session').filter({ visible: true }).first()
    const firstRow = sessionList.getByTestId('agent-session-row').filter({ hasText: firstName })
    const secondRow = sessionList.getByTestId('agent-session-row').filter({ hasText: secondName })
    const tabBar = page.locator('[data-ui~="app.tab-bar"]')
    const firstTab = tabBar.getByRole('button', { name: firstName, exact: true })
    const secondTab = tabBar.getByRole('button', { name: secondName, exact: true })

    await firstRow.click()
    await expect(firstTab).toBeVisible()
    await expect(firstTab).toContainText(firstName)

    await secondRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open in new tab', exact: true }).click()
    await expect(secondTab).toBeVisible()
    await expect(secondTab).toContainText(secondName)
    await expect(firstTab).toContainText(firstName)

    await firstTab.click()
    await expect(firstTab).toContainText(firstName)
    await secondTab.click()
    await expect(secondTab).toContainText(secondName)

    await firstRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Edit task name', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Edit task name', exact: true })
    await dialog.getByRole('textbox').fill(renamedName)
    await dialog.getByRole('textbox').press('Enter')
    await expect(dialog).not.toBeVisible()

    const renamedTab = tabBar.getByRole('button', { name: renamedName, exact: true })
    await expect(renamedTab).toBeVisible()
    await expect(renamedTab).toContainText(renamedName)
    await expect(firstTab).toHaveCount(0)
    await expect(secondTab).toContainText(secondName)
    await renamedTab.click()
    await expect(renamedTab).toContainText(renamedName)
    await expect(secondTab).toContainText(secondName)
    const screenshot = testInfo.outputPath('conversation-tab-titles.png')
    await page.screenshot({ path: screenshot })
    await testInfo.attach('conversation-tab-titles', { path: screenshot, contentType: 'image/png' })
  } finally {
    if (agentId) await deleteSmokeAgentPermanently(page, agentId).catch(() => {})
  }
})
