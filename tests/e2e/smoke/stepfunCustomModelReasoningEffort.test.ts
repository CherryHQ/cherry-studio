import { expect, test } from './fixtures/electron.fixture'
import { openSettings } from './utils/navigation'

test('manually added StepFun preview exposes low, medium and high reasoning effort', async ({
  mainWindow
}, testInfo) => {
  const composer = mainWindow.locator('[data-ui~="chat.composer"]').filter({ visible: true }).first()
  const language = mainWindow.getByRole('combobox')
  await expect(composer.or(language).first()).toBeVisible()
  if (await language.isVisible()) {
    await language.click()
    await mainWindow.getByRole('option', { name: 'English', exact: false }).click()
    await mainWindow.getByRole('button', { name: 'Set up later', exact: true }).click()
  }

  await openSettings(mainWindow)
  await mainWindow
    .locator('[data-ui~="settings.navigation"]')
    .getByRole('button', { name: 'Model Provider', exact: true })
    .click()
  await mainWindow.getByTestId('provider-list-item-stepfun').click()
  const enabled = mainWindow.getByTestId('provider-detail-shell').getByRole('switch').last()
  if ((await enabled.getAttribute('aria-checked')) !== 'true') await enabled.click()
  await expect(enabled).toBeChecked()
  await mainWindow.getByRole('button', { name: 'Add model manually', exact: true }).click()
  const dialog = mainWindow.getByTestId('provider-settings-model-add-dialog')
  await dialog.getByRole('textbox', { name: 'Model ID', exact: true }).fill('step-5-preview')
  await dialog.getByRole('button', { name: 'More Settings', exact: true }).click()
  const reasoning = dialog
    .locator('[data-ui~="settings.model-classification-controls"]')
    .getByRole('button', { name: 'Reasoning', exact: true })
  await reasoning.click()
  await expect(reasoning).toHaveAttribute('aria-pressed', 'true')
  await dialog.getByRole('button', { name: 'Add Model', exact: true }).click()
  await expect(dialog).toBeHidden()

  await mainWindow.getByRole('button', { name: 'Back', exact: true }).first().click()
  await mainWindow.getByRole('button', { name: 'Chat', exact: true }).first().click()
  await expect(composer).toBeVisible()
  await mainWindow.getByRole('button', { name: 'Selected models', exact: true }).click()
  const selector = mainWindow.getByTestId('model-selector-content').filter({ visible: true })
  await selector.getByTestId('model-selector-search').fill('step-5-preview')
  await selector.getByTestId('model-selector-item-stepfun::step-5-preview').click()
  await expect(selector).toBeHidden()
  await composer.getByRole('button', { name: 'Response settings', exact: true }).click()

  // Since #27155 the compact composer exposes reasoning effort as a segmented
  // radiogroup instead of the full-size effort slider.
  const effort = mainWindow.getByRole('radiogroup', { name: 'Effort', exact: true })
  await expect(effort).toBeVisible()
  const low = effort.getByRole('radio', { name: 'Low', exact: true })
  const medium = effort.getByRole('radio', { name: 'Medium', exact: true })
  const high = effort.getByRole('radio', { name: 'High', exact: true })
  await expect(low).toBeVisible()
  await expect(medium).toBeVisible()
  await expect(high).toBeVisible()
  await high.click()
  await expect(high).toHaveAttribute('aria-checked', 'true')
  await medium.click()
  await expect(medium).toHaveAttribute('aria-checked', 'true')
  await expect(high).toHaveAttribute('aria-checked', 'false')
  await low.click()
  await expect(low).toHaveAttribute('aria-checked', 'true')
  await expect(medium).toHaveAttribute('aria-checked', 'false')

  const screenshotPath = testInfo.outputPath('stepfun-custom-model-effort.png')
  await mainWindow.screenshot({ path: screenshotPath })
  await testInfo.attach('StepFun custom model effort', { path: screenshotPath, contentType: 'image/png' })
})
