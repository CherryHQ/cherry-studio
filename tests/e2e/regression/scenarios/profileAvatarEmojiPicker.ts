import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { test } from '../fixture'
import { openSettingsSection } from '../helpers/settings'

/** Accessible name that emoji-picker-react hard-codes on its search field. */
const SEARCH_LABEL = 'Type to search for an emoji'
/** U+1F600 leads the Smileys & Emotion grid, so it renders without scrolling. */
const FIRST_EMOJI = { unified: '1f600', glyph: '😀' }
/** U+1F642 is the only emoji whose CLDR annotation contains "slightly smiling face". */
const SECOND_EMOJI = { unified: '1f642', glyph: '🙂', annotation: 'slightly smiling face' }

/**
 * MP-210: Settings → Account avatar menu. Once an emoji has been picked the picker chunk is cached, and a
 * second mouse opening used to be dismissed at once because the closing menu returned focus to the avatar
 * button, which lies outside the just-opened picker. The picker must now stay open until a selection,
 * Escape or an outside click; selection and Escape return focus to the avatar button, and an outside click
 * leaves focus on the clicked control.
 */
export async function profileAvatarEmojiPicker(mainWindow: Page, testInfo: TestInfo): Promise<void> {
  const page = mainWindow
  const originalAvatar = (await page.evaluate(() => window.api.preference.get('app.user.avatar'))) ?? ''
  const readAvatar = () => page.evaluate(() => window.api.preference.get('app.user.avatar'))
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }

  const editor = page.locator('#setting-profile-profile')
  const avatarButton = editor.getByRole('button', { name: en['common.avatar'], exact: true })
  const menu = page
    .locator('[data-slot="dropdown-menu-content"]')
    .filter({ hasText: en['settings.general.emoji_picker'] })
  const menuItem = (label: string) => menu.getByRole('menuitem', { name: label, exact: true })
  const picker = page
    .locator('[data-slot="popover-content"]')
    .filter({ has: page.getByRole('textbox', { name: SEARCH_LABEL }) })
  const search = picker.getByRole('textbox', { name: SEARCH_LABEL })
  const emojiCell = (unified: string) => picker.locator(`button.epr-emoji[data-unified="${unified}"]`).first()
  const navigationItem = page
    .locator('[data-ui~="settings.navigation"]:visible [data-slot="menu-item"]')
    .filter({ hasText: en['settings.profile.title'] })
    .first()

  const openPickerWithMouse = async (opening: string) => {
    await avatarButton.click()
    await expect(menu).toBeVisible()
    await expect(menuItem(en['settings.general.emoji_picker'])).toBeEnabled()
    await menuItem(en['settings.general.emoji_picker']).click()
    // The picker opens from the menu's close callback, so the menu is gone before the search field appears.
    await expect(menu).toBeHidden()
    await expect(search, `${opening}: the picker must stay open once the avatar menu has closed`).toBeVisible()
    await expect(search, `${opening}: the auto-focused search field must keep focus`).toBeFocused()
  }

  try {
    testInfo.annotations.push({
      type: 'uncovered',
      description:
        'Image Upload opens the native file chooser, which needs desktop automation; only its menu entry is checked. ' +
        'Keyboard reopening of the picker is covered by the UserProfileEditor renderer tests added with the fix.'
    })

    await test.step('1) Open Settings → Account and the avatar menu', async () => {
      await openSettingsSection(page, en['settings.profile.title'])
      await expect(editor).toBeVisible()
      await avatarButton.click()
      await expect(menu).toBeVisible()
      await expect(menuItem(en['settings.general.image_upload'])).toBeEnabled()
      await expect(menuItem(en['settings.general.emoji_picker'])).toBeEnabled()
      await expect(menuItem(en['settings.general.avatar.reset'])).toBeEnabled()
      await screenshot('01-avatar-menu')
      await page.keyboard.press('Escape')
      await expect(menu).toBeHidden()
    })

    await test.step('2) First (cold) mouse opening: pick an emoji', async () => {
      await openPickerWithMouse('Cold opening')
      await emojiCell(FIRST_EMOJI.unified).click()
      await expect(picker).toBeHidden()
      await expect.poll(readAvatar).toBe(FIRST_EMOJI.glyph)
      await expect(avatarButton).toHaveText(FIRST_EMOJI.glyph)
      await expect(avatarButton).toBeFocused()
      await screenshot('02-first-emoji-selected')
    })

    await test.step('3) Second (warm) mouse opening keeps the picker open and selectable', async () => {
      await openPickerWithMouse('Warm reopening')
      await screenshot('03-warm-reopening-stays-open')
      await search.fill(SECOND_EMOJI.annotation)
      await emojiCell(SECOND_EMOJI.unified).click()
      await expect(picker).toBeHidden()
      await expect.poll(readAvatar).toBe(SECOND_EMOJI.glyph)
      await expect(avatarButton).toHaveText(SECOND_EMOJI.glyph)
      await expect(avatarButton).toBeFocused()
    })

    await test.step('4) Escape closes the picker and returns focus to the avatar button', async () => {
      await openPickerWithMouse('Third opening')
      await page.keyboard.press('Escape')
      await expect(picker).toBeHidden()
      await expect(avatarButton).toBeFocused()
      expect(await readAvatar()).toBe(SECOND_EMOJI.glyph)
    })

    await test.step('5) Clicking outside closes the picker and keeps focus on the clicked control', async () => {
      await openPickerWithMouse('Fourth opening')
      await navigationItem.click()
      await expect(picker).toBeHidden()
      await expect(navigationItem).toBeFocused()
      await expect(avatarButton).not.toBeFocused()
      await expect(editor).toBeVisible()
      expect(await readAvatar()).toBe(SECOND_EMOJI.glyph)
    })

    await test.step('6) Reset avatar still restores the default avatar', async () => {
      await avatarButton.click()
      await expect(menu).toBeVisible()
      await menuItem(en['settings.general.avatar.reset']).click()
      await expect(menu).toBeHidden()
      await expect.poll(readAvatar).toBe('')
      await expect(avatarButton).not.toHaveText(SECOND_EMOJI.glyph)
      await expect(avatarButton.locator('img')).toBeVisible()
    })
  } finally {
    await page.evaluate((avatar) => window.api.preference.set('app.user.avatar', avatar), originalAvatar)
  }
}
