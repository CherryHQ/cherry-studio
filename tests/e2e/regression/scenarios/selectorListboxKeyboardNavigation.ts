import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, type Page, type TestInfo, test } from '@playwright/test'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { selectSidebarApp } from '../helpers/navigation'
import type { RegressionApp } from '../RegressionApp'

const PREVIEW = en['notes.settings.editor.edit_mode.preview_mode']
const SOURCE = en['notes.settings.editor.edit_mode.source_mode']
const READ = en['notes.settings.editor.view_mode.read_mode']

/**
 * MP-196: the renderer `Selector` combobox (PR #27081) opens from the keyboard
 * on the selected option, moves focus with the arrow, Home and End keys without
 * wrapping, selects with Enter or Space and closes with Escape without changes.
 *
 * The Notes editor view-mode selector is a shipped `Selector` outside any modal
 * dialog, so keyboard focus is not pulled back by a dialog focus trap.
 */
export async function selectorListboxKeyboardNavigation(
  app: RegressionApp,
  initialPage: Page,
  testInfo: TestInfo
): Promise<void> {
  let page = initialPage
  const directory = await mkdtemp(join(app.paths.fixtures, 'mp196-'))
  const noteName = 'MP-196 Selector keyboard note'
  const heading = 'MP-196 selector keyboard note'
  const markdown = `# ${heading}\n\nOpened through the Notes editor view-mode selector.\n`
  const preferences = await page.evaluate(async () => ({
    path: await window.api.preference.get('feature.notes.path'),
    view: await window.api.preference.get('feature.notes.default_view_mode'),
    edit: await window.api.preference.get('feature.notes.default_edit_mode')
  }))
  const screenshot = async (label: string) => {
    const path = testInfo.outputPath(`${label}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(label, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push(
    {
      type: 'uncovered',
      description:
        'No shipped Selector offers a disabled option; skipping disabled options while moving focus is covered by the renderer unit test only.'
    },
    {
      type: 'uncovered',
      description:
        'The Notes view-mode selector always has a value, so focusing the first option when nothing is selected is covered by the renderer unit test only.'
    },
    {
      type: 'uncovered',
      description:
        'The Notes settings popup and the Mini App display settings panel are modal dialogs: their focus trap returns focus from the option to the popover surface at mount, so arrow keys and Enter do not reach the listbox there (reproduced with the real Popover and Dialog in jsdom). Keyboard navigation stays uncovered on those surfaces.'
    },
    {
      type: 'coverage',
      description:
        'The Notes view mode is a transient per-note override, so the saved selection is verified by reopening the listbox rather than by reloading.'
    }
  )
  try {
    await writeFile(join(directory, `${noteName}.md`), markdown)
    await page.evaluate(
      (path) =>
        window.api.preference.setMultiple({
          'feature.notes.path': path,
          'feature.notes.default_view_mode': 'edit',
          'feature.notes.default_edit_mode': 'preview'
        }),
      directory
    )
    await page.reload()
    await selectSidebarApp(page, 'Notes')
    const notes = page.locator('[data-ui~="notes.view"]:visible')
    const editor = notes.locator('[data-ui~="notes.editor"][data-file-edit]')
    await notes.getByText(noteName, { exact: true }).click()
    await expect(editor.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true')
    const trigger = notes.locator('[data-ui~="notes.editor-footer"]').getByRole('combobox')
    const listbox = page.getByRole('listbox')
    const option = (name: string) => listbox.getByRole('option', { name, exact: true })
    const savedValue = async (name: string) => {
      await expect(option(name), `${name} is the selected option`).toHaveAttribute('aria-selected', 'true')
      await expect(trigger, `${name} is the trigger value while the listbox is open`).toHaveText(name)
    }
    const focused = async (name: string, key: string) => {
      await expect(option(name), `${key} must move focus to ${name}`).toBeFocused()
      await savedValue(PREVIEW)
    }
    const open = async () => {
      await expect(listbox).toBeVisible()
      await expect(trigger).toHaveAttribute('aria-expanded', 'true')
      await expect(listbox.getByRole('option')).toHaveText([PREVIEW, SOURCE, READ])
    }
    const closed = async (name: string) => {
      await expect(listbox).toBeHidden()
      await expect(trigger).toHaveAttribute('aria-expanded', 'false')
      await expect(trigger, `${name} is shown on the trigger after closing`).toHaveText(name)
      await expect(trigger, 'focus returns to the trigger').toBeFocused()
    }

    await test.step('ArrowDown on the focused trigger opens the listbox on the selected option', async () => {
      await expect(trigger).toHaveText(PREVIEW)
      await expect(trigger).toHaveAttribute('aria-expanded', 'false')
      await trigger.focus()
      await expect(trigger).toBeFocused()
      await page.keyboard.press('ArrowDown')
      await open()
      await focused(PREVIEW, 'ArrowDown')
      await screenshot('MP-196 listbox opened on the selected option')
    })

    await test.step('Arrow keys, Home and End move focus across the options without wrapping', async () => {
      await focused(SOURCE, 'ArrowDown')
      await focused(READ, 'ArrowDown')
      await focused(READ, 'ArrowDown')
      await focused(PREVIEW, 'Home')
      await focused(READ, 'End')
      await focused(SOURCE, 'ArrowUp')
      await focused(PREVIEW, 'ArrowUp')
      await focused(PREVIEW, 'ArrowUp')
    })

    await test.step('Escape closes the listbox without changing the selection', async () => {
      await page.keyboard.press('Escape')
      await closed(PREVIEW)
      await expect(editor.locator('.ProseMirror'), 'the preview view is unchanged').toHaveAttribute(
        'contenteditable',
        'true'
      )
    })

    await test.step('ArrowUp reopens the listbox on the selected option and Enter selects the focused option', async () => {
      await page.keyboard.press('ArrowUp')
      await open()
      await focused(PREVIEW, 'ArrowUp')
      await page.keyboard.press('End')
      await focused(READ, 'End')
      await page.keyboard.press('Enter')
      await closed(READ)
      await expect(editor.locator('.ProseMirror'), 'the reading view is rendered').toHaveAttribute(
        'contenteditable',
        'false'
      )
      await expect(editor.locator('.ToolbarWrapper')).toHaveCount(0)
      await expect(editor.getByRole('heading', { name: heading, exact: true })).toBeVisible()
      await screenshot('MP-196 reading mode selected with Enter')
    })

    await test.step('Reopening shows the saved selection and Space selects the focused option', async () => {
      await page.keyboard.press('ArrowDown')
      await open()
      await expect(option(READ), 'the saved selection is focused when reopening').toBeFocused()
      await savedValue(READ)
      await page.keyboard.press('ArrowUp')
      await focused(SOURCE, 'ArrowUp')
      await page.keyboard.press('Space')
      await closed(SOURCE)
      await expect(editor.locator('.cm-content'), 'the source view is rendered').toContainText(heading)
      await expect(editor.locator('.ProseMirror')).toHaveCount(0)
      await screenshot('MP-196 source mode selected with Space')
    })

    await test.step('Home and Enter return to the live preview', async () => {
      await page.keyboard.press('ArrowDown')
      await open()
      await expect(option(SOURCE), 'the saved selection is focused when reopening').toBeFocused()
      await savedValue(SOURCE)
      await page.keyboard.press('Home')
      await focused(PREVIEW, 'Home')
      await page.keyboard.press('Enter')
      await closed(PREVIEW)
      await expect(editor.locator('.ProseMirror'), 'the preview view is rendered again').toHaveAttribute(
        'contenteditable',
        'true'
      )
      await expect(editor.locator('.cm-content')).toHaveCount(0)
    })
  } finally {
    page = await app.mainWindow()
    await page.evaluate(
      ({ path, view, edit }) =>
        window.api.preference.setMultiple({
          'feature.notes.path': path,
          'feature.notes.default_view_mode': view,
          'feature.notes.default_edit_mode': edit
        }),
      preferences
    )
    await page.reload()
    await rm(directory, { recursive: true, force: true })
  }
}
