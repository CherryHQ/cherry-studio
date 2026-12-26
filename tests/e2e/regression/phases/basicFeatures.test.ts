import { caseDefinition } from '../../../../scripts/e2e/regression/cases'
import { expect, test } from '../fixture'
import { dismissOnboarding, openLaunchpad, openLaunchpadApp, selectSidebarApp } from '../helpers/navigation'
import { launchpadKeyboardDragTooltip } from '../scenarios/launchpadKeyboardDragTooltip'
import { launchpadTileFocusTooltip } from '../scenarios/launchpadTileFocusTooltip'
import { marketplaceNavigation } from '../scenarios/marketplaceNavigation'
import { miniAppPinning } from '../scenarios/miniAppPinning'

test(...caseDefinition('APP-01'), async ({ mainWindow: page }) => {
  await dismissOnboarding(page)

  await openLaunchpadApp(page, 'Mini Apps')
  const miniApp = page.getByRole('main').getByRole('button', { name: 'ChatGPT', exact: true })
  await expect(miniApp).toBeVisible()
  await miniApp.click()
  await expect(page.getByRole('button', { name: 'Go Back', exact: true })).toBeVisible({ timeout: 30_000 })
  await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toBeVisible()

  await selectSidebarApp(page, 'Chat')
  await page.getByRole('button', { name: 'Mini Apps', exact: true }).last().click()
  await miniApp.click()
  await expect(page.getByRole('button', { name: 'Refresh', exact: true })).toBeVisible({ timeout: 30_000 })
})

test(...caseDefinition('N-01'), async ({ app, mainWindow }) => {
  let page = mainWindow
  await openLaunchpadApp(page, 'Notes')

  const notesView = page.locator('[data-ui~="notes.view"]').first()
  await expect(notesView).toBeVisible()
  const existing = page.getByText('Cherry Regression Note 31415', { exact: true })
  if (!(await existing.isVisible().catch(() => false))) {
    await notesView.getByRole('button', { name: 'Create a new note', exact: true }).first().click()
    const createdNote = notesView.getByRole('treeitem', { selected: true })
    await createdNote.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Rename', exact: true }).click()
    const title = createdNote.getByRole('textbox')
    await title.fill('Cherry Regression Note 31415')
    await title.press('Enter')
    const editor = page.locator('[data-ui~="notes.editor"][data-file-edit] [contenteditable="true"]')
    await expect(editor).toBeVisible({ timeout: 60_000 })
    await editor.fill('NOTE_AUTOSAVE_PASS_27182')
    await expect(page.locator('[data-ui~="notes.editor"][data-file-edit]').first()).toContainText(
      'NOTE_AUTOSAVE_PASS_27182'
    )
  }

  await selectSidebarApp(page, 'Chat')
  await openLaunchpad(page)
  await page.locator('button').filter({ hasText: 'Notes' }).last().click()
  await page.getByText('Cherry Regression Note 31415', { exact: true }).click()
  await expect(page.locator('[data-ui~="notes.view"]')).toContainText('NOTE_AUTOSAVE_PASS_27182')

  page = await app.restart('authenticated')
  await dismissOnboarding(page)
  const notesTab = page.getByRole('button', { name: 'Notes', exact: true })
  if (await notesTab.isVisible().catch(() => false)) await notesTab.click()
  else await openLaunchpadApp(page, 'Notes')
  await page.getByText('Cherry Regression Note 31415', { exact: true }).click()
  await expect(page.locator('[data-ui~="notes.view"]')).toContainText('NOTE_AUTOSAVE_PASS_27182')
})

test(...caseDefinition('MP-103'), async ({ app, mainWindow }, testInfo) => {
  await miniAppPinning(app, mainWindow, testInfo)
})

test(...caseDefinition('MARKET-01'), async ({ mainWindow: page }) => {
  await marketplaceNavigation(page)
})

test(...caseDefinition('MP-179'), async ({ mainWindow: page }, testInfo) => {
  await launchpadTileFocusTooltip(page, testInfo)
})

test(...caseDefinition('MP-202'), async ({ mainWindow: page }, testInfo) => {
  await launchpadKeyboardDragTooltip(page, testInfo)
})
