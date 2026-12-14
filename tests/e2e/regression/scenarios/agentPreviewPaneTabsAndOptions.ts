import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { createAgent, openAgentPane, selectAgentWorkspace, startNewAgentTask } from '../helpers/agents'
import { ensureCustomChatProvider } from '../helpers/models'
import { closeSettings } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

const FILE_PANE_PREF_KEYS = [
  'feature.agent.file_pane.tree_position',
  'feature.agent.file_pane.auto_save',
  'feature.agent.file_pane.tab_indent',
  'feature.agent.file_pane.word_wrap',
  'feature.agent.file_pane.indent_guides',
  'feature.agent.file_pane.show_whitespace',
  'feature.agent.file_pane.scroll_past_end',
  'feature.agent.file_pane.tab_size'
] as const

async function focusEditorContent(overlay: Locator): Promise<void> {
  const editor = overlay.locator('[data-file-edit] diffs-container').first()
  await expect(editor).toBeVisible({ timeout: 30_000 })
  await editor.evaluate((node) => {
    const target = node.shadowRoot?.querySelector<HTMLElement>('[data-content]')
    target?.focus()
  })
}

async function readEditorText(overlay: Locator): Promise<string> {
  const editor = overlay.locator('[data-file-edit] diffs-container').first()
  return editor.evaluate((node) => node.shadowRoot?.textContent ?? '')
}

async function openViewOptions(page: Page): Promise<Locator> {
  const trigger = page.getByTestId('artifact-pane-header').getByRole('button', { name: 'View options', exact: true })
  await trigger.click()
  const menu = page.getByRole('menu').last()
  await expect(menu).toBeVisible()
  return menu
}

async function closeMenu(page: Page): Promise<void> {
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu')).toHaveCount(0)
}

async function setViewOptionToggle(page: Page, label: string, desired: boolean): Promise<void> {
  const menu = await openViewOptions(page)
  const item = menu.getByRole('menuitemcheckbox', { name: label, exact: true })
  await expect(item).toBeVisible()
  const current = (await item.getAttribute('aria-checked')) === 'true'
  if (current !== desired) {
    await item.click()
    await expect(item).toHaveAttribute('aria-checked', String(desired))
  }
  await closeMenu(page)
}

async function setViewOptionSubRadio(page: Page, subLabel: string, optionLabel: string): Promise<void> {
  const menu = await openViewOptions(page)
  const subTrigger = menu.getByRole('menuitem', { name: subLabel, exact: true })
  await subTrigger.hover()
  const option = page.getByRole('menuitemradio', { name: optionLabel, exact: true })
  await expect(option).toBeVisible()
  await option.click()
  await expect(page.getByRole('menu')).toHaveCount(0)
}

export async function agentPreviewPaneTabsAndOptions(
  app: RegressionApp,
  page: Page,
  testInfo: TestInfo
): Promise<void> {
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }

  const fileAMd = join(app.paths.workspace, 'file-a.md')
  const fileBTs = join(app.paths.workspace, 'file-b.ts')
  const pageHtml = join(app.paths.workspace, 'page.html')
  const nestedDir = join(app.paths.workspace, 'nested')
  const alphaTs = join(nestedDir, 'alpha.ts')
  const betaTs = join(nestedDir, 'beta.ts')

  const fileAMdContent = '# MP159 Markdown Heading\n\nMarkdown body for MP159.\n'
  const fileBTsContent = [
    'export function greet(name: string): string {',
    '  const message = "hello " + name + " " + "abcdefghijklmnopqrstuvwxyz0123456789".repeat(4)',
    '  return message',
    '}',
    ''
  ].join('\n')
  const pageHtmlContent = '<!doctype html><html><body><h1>MP159 HTML Preview</h1></body></html>\n'
  const alphaTsContent = 'export const siblingFile = "ALPHA_SIBLING_MARKER"\n'
  const betaTsContent = 'export const siblingFile = "BETA_SIBLING_MARKER"\n'

  await mkdir(nestedDir, { recursive: true })
  await writeFile(fileAMd, fileAMdContent)
  await writeFile(fileBTs, fileBTsContent)
  await writeFile(pageHtml, pageHtmlContent)
  await writeFile(alphaTs, alphaTsContent)
  await writeFile(betaTs, betaTsContent)

  const savedPrefs = await page.evaluate(
    async (keys) => {
      const entries: Record<string, unknown> = {}
      for (const key of keys) {
        entries[key] = await window.api.preference.get(key)
      }
      return entries
    },
    [...FILE_PANE_PREF_KEYS, 'menu.presentation_mode'] as const
  )

  try {
    const providerId = await ensureCustomChatProvider(app, page)
    await closeSettings(page)
    const agentName = app.resourceName(`Preview Tabs ${Date.now()}`)
    await createAgent(page, {
      name: agentName,
      runtime: 'Pi',
      permission: 'Full Access',
      providerId,
      model: app.config.customProvider.chatModel
    })
    const registered = await page.evaluate(
      (path) => window.api.ipcApi.request('ai.agent.workspace.register', { path }),
      app.paths.workspace
    )
    expect(registered).toMatchObject({ ok: true })

    await startNewAgentTask(page, agentName)
    const view = page.locator('[data-ui~="agent.view"]:visible').first()
    const header = page.getByTestId('artifact-pane-header')
    const overlay = page.getByTestId('artifact-file-preview-overlay')
    const revealTreeIfNeeded = async () => {
      const toggle = header.getByRole('button', { name: 'Toggle file tree', exact: true })
      if ((await toggle.count()) === 0) return
      if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click()
      await expect(toggle).toHaveAttribute('aria-pressed', 'true')
    }

    // 1) Select workspace first (Files pane toggle requires a workspace), then verify empty pane state.
    await selectAgentWorkspace(app, page)
    await openAgentPane(page, 'Files')
    await expect(header).toBeVisible()
    await expect(header.getByRole('tab')).toHaveCount(0)
    await expect(overlay).toHaveCount(0)
    await expect(page.getByRole('treeitem', { name: 'file-a.md', exact: true })).toBeVisible({ timeout: 30_000 })
    await screenshot('MP-159 empty file pane state')

    // Verify removed legacy buttons are absent.
    await expect(header.getByRole('button', { name: 'Refresh preview', exact: true })).toHaveCount(0)
    await expect(header.getByRole('button', { name: 'Copy Content', exact: true })).toHaveCount(0)
    await expect(header.getByRole('button', { name: 'Back', exact: true })).toHaveCount(0)

    // 2) Open file-a.md and file-b.ts -> side-by-side tabs, active highlight, no content mix-up.
    await page.getByRole('treeitem', { name: 'file-a.md', exact: true }).click()
    await expect(overlay).toBeVisible()
    const tabA = header.getByRole('tab', { name: 'file-a.md', exact: true })
    await expect(tabA).toHaveAttribute('aria-selected', 'true')
    await expect(overlay.getByRole('heading', { name: 'MP159 Markdown Heading', exact: true })).toBeVisible()

    await revealTreeIfNeeded()
    await page.getByRole('treeitem', { name: 'file-b.ts', exact: true }).click()
    const tabB = header.getByRole('tab', { name: 'file-b.ts', exact: true })
    await expect(tabB).toHaveAttribute('aria-selected', 'true')
    await expect(tabA).toHaveAttribute('aria-selected', 'false')
    await expect.poll(() => readEditorText(overlay)).toContain('export function greet')

    await tabA.click()
    await expect(tabA).toHaveAttribute('aria-selected', 'true')
    await expect(overlay.getByRole('heading', { name: 'MP159 Markdown Heading', exact: true })).toBeVisible()

    await tabB.click()
    await expect(tabB).toHaveAttribute('aria-selected', 'true')
    await expect.poll(() => readEditorText(overlay)).toContain('export function greet')

    // 3) Breadcrumb dropdown navigates to sibling file and opens a new tab.
    await revealTreeIfNeeded()
    const nestedTreeItem = page.getByRole('treeitem', { name: 'nested', exact: true })
    if ((await nestedTreeItem.getAttribute('aria-expanded')) !== 'true') await nestedTreeItem.click()
    await page.getByRole('treeitem', { name: 'alpha.ts', exact: true }).click()
    await expect.poll(() => readEditorText(overlay)).toContain('ALPHA_SIBLING_MARKER')

    const breadcrumb = overlay.getByRole('navigation', { name: 'breadcrumb' })
    await breadcrumb.getByRole('button', { name: 'nested', exact: true }).click()
    const popover = page.locator('[data-slot="popover-content"]:visible').last()
    await expect(popover).toBeVisible()
    await popover.getByRole('treeitem', { name: 'beta.ts', exact: true }).click()
    await expect(header.getByRole('tab', { name: 'beta.ts', exact: true })).toHaveAttribute('aria-selected', 'true')
    await expect.poll(() => readEditorText(overlay)).toContain('BETA_SIBLING_MARKER')
    await screenshot('MP-159 breadcrumb sibling navigation')

    // 4) .md and .html have Edit / Preview toggle; plain .ts goes straight to editor without toggle.
    await tabA.click()
    const editBtn = overlay.getByRole('button', { name: 'Edit', exact: true })
    const previewBtn = overlay.getByRole('button', { name: 'Preview', exact: true })
    await expect(editBtn).toBeVisible()
    await editBtn.click()
    await expect(previewBtn).toBeVisible()
    await expect.poll(() => readEditorText(overlay)).toContain('# MP159 Markdown Heading')
    await previewBtn.click()
    await expect(editBtn).toBeVisible()
    await expect(overlay.getByRole('heading', { name: 'MP159 Markdown Heading', exact: true })).toBeVisible()

    await revealTreeIfNeeded()
    await page.getByRole('treeitem', { name: 'page.html', exact: true }).click()
    await expect(header.getByRole('tab', { name: 'page.html', exact: true })).toHaveAttribute('aria-selected', 'true')
    await expect(editBtn).toBeVisible()
    await editBtn.click()
    await expect(previewBtn).toBeVisible()
    await expect.poll(() => readEditorText(overlay)).toContain('MP159 HTML Preview')
    await previewBtn.click()
    await expect(editBtn).toBeVisible()

    await tabB.click()
    await expect(overlay.locator('[data-file-edit] diffs-container')).toBeVisible()
    await expect(editBtn).toHaveCount(0)
    await expect(previewBtn).toHaveCount(0)

    // 5) View options: File tree position, Word wrap, Indent guides, Show whitespace,
    //    Scroll past end, Tab size, Indent with Tab.
    await setViewOptionSubRadio(page, 'File tree position', 'Right')
    await expect
      .poll(() => page.evaluate(() => window.api.preference.get('feature.agent.file_pane.tree_position')))
      .toBe('right')
    const treeBoxRight = await page.getByRole('tree').first().boundingBox()
    const overlayBoxRight = await overlay.boundingBox()
    expect(treeBoxRight && overlayBoxRight && treeBoxRight.x > overlayBoxRight.x).toBe(true)

    await setViewOptionSubRadio(page, 'File tree position', 'Left')
    const treeBoxLeft = await page.getByRole('tree').first().boundingBox()
    const overlayBoxLeft = await overlay.boundingBox()
    expect(treeBoxLeft && overlayBoxLeft && treeBoxLeft.x < overlayBoxLeft.x).toBe(true)
    await setViewOptionSubRadio(page, 'File tree position', 'Right')

    await setViewOptionToggle(page, 'Word wrap', true)
    await expect
      .poll(() =>
        overlay
          .locator('[data-file-edit] diffs-container')
          .first()
          .evaluate((node) => node.shadowRoot?.querySelector('[data-overflow]')?.getAttribute('data-overflow'))
      )
      .toBe('wrap')

    await setViewOptionToggle(page, 'Indent guides', true)
    await expect
      .poll(() =>
        overlay
          .locator('[data-file-edit] diffs-container')
          .first()
          .evaluate((node) => {
            const el = node.shadowRoot?.querySelector('[data-indent]')
            return el ? getComputedStyle(el).backgroundImage : ''
          })
      )
      .toContain('linear-gradient')

    await setViewOptionToggle(page, 'Show whitespace', true)
    await expect
      .poll(() =>
        overlay
          .locator('[data-file-edit] diffs-container')
          .first()
          .evaluate((node) => {
            const el = node.shadowRoot?.querySelector('[data-ws="space"]')
            return el ? getComputedStyle(el).backgroundImage : ''
          })
      )
      .toContain('radial-gradient')

    await setViewOptionToggle(page, 'Scroll past end', false)
    const scrollContainer = overlay.locator('[data-file-edit] [class*="overflow-auto"]').first()
    const heightWithoutPastEnd = await scrollContainer.evaluate((el) => el.scrollHeight)
    await setViewOptionToggle(page, 'Scroll past end', true)
    await expect.poll(() => scrollContainer.evaluate((el) => el.scrollHeight)).toBeGreaterThan(heightWithoutPastEnd)

    await setViewOptionSubRadio(page, 'Tab size', '4')
    await expect
      .poll(() =>
        overlay
          .locator('[data-file-edit] diffs-container')
          .first()
          .evaluate((node) => (node as HTMLElement).style.getPropertyValue('--diffs-tab-size').trim())
      )
      .toBe('4')

    await setViewOptionToggle(page, 'Indent with Tab', false)
    const textBeforeTabOff = await readEditorText(overlay)
    await focusEditorContent(overlay)
    await page.keyboard.press('Tab')
    expect(await readEditorText(overlay)).toBe(textBeforeTabOff)

    await setViewOptionToggle(page, 'Indent with Tab', true)
    await screenshot('MP-159 view options applied')

    // 6) Autosave OFF: edit -> switch tab -> Discard unsaved changes? (Keep editing / Discard).
    await setViewOptionToggle(page, 'Autosave', false)
    await focusEditorContent(overlay)
    await page.keyboard.type('// unsaved-mp159 ')
    await expect.poll(() => readEditorText(overlay)).toContain('// unsaved-mp159')

    await tabA.click()
    const discardDialog = page.getByRole('alertdialog').filter({ hasText: 'Discard unsaved changes?' })
    await expect(discardDialog).toBeVisible()
    await expect(discardDialog.getByRole('button', { name: 'Keep editing', exact: true })).toBeVisible()
    await expect(discardDialog.getByRole('button', { name: 'Discard', exact: true })).toBeVisible()
    await screenshot('MP-159 discard unsaved changes dialog')

    await discardDialog.getByRole('button', { name: 'Keep editing', exact: true }).click()
    await expect(discardDialog).toHaveCount(0)
    await expect(tabB).toHaveAttribute('aria-selected', 'true')
    await expect.poll(() => readEditorText(overlay)).toContain('// unsaved-mp159')

    await tabA.click()
    await expect(discardDialog).toBeVisible()
    await discardDialog.getByRole('button', { name: 'Discard', exact: true }).click()
    await expect(discardDialog).toHaveCount(0)
    await expect(tabA).toHaveAttribute('aria-selected', 'true')
    expect(await readFile(fileBTs, 'utf8')).toBe(fileBTsContent)

    // 7) Autosave ON: edit -> switch tab -> no dialog, saved to disk and persists on reopen.
    await tabB.click()
    await setViewOptionToggle(page, 'Autosave', true)
    await focusEditorContent(overlay)
    await page.keyboard.type('// autosaved-mp159 ')
    await expect.poll(() => readEditorText(overlay)).toContain('// autosaved-mp159')

    await tabA.click()
    await expect(page.getByRole('alertdialog')).toHaveCount(0)
    await expect(tabA).toHaveAttribute('aria-selected', 'true')
    await expect.poll(() => readFile(fileBTs, 'utf8'), { timeout: 15_000 }).toContain('// autosaved-mp159')

    await tabB.click()
    await expect.poll(() => readEditorText(overlay)).toContain('// autosaved-mp159')

    // 8) Tab context menu: Attach as context, Copy -> submenu, Close / Close others / Close all.
    await page.evaluate(() => window.api.preference.set('menu.presentation_mode', 'cherry'))
    const composer = view.locator('[data-ui~="chat.composer"]:visible')

    await tabB.click({ button: 'right' })
    await expect(page.getByRole('menuitem', { name: 'Attach as context', exact: true })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'Copy', exact: true })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'Close file', exact: true })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'Close other files', exact: true })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'Close all files', exact: true })).toBeVisible()
    await page.getByRole('menuitem', { name: 'Attach as context', exact: true }).click()
    await expect(composer.locator('[data-composer-token-kind="file"]').filter({ hasText: 'file-b.ts' })).toBeVisible()

    await tabB.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Copy', exact: true }).hover()
    await expect(page.getByRole('menuitem', { name: 'File Name', exact: true })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'Relative Path', exact: true })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'Absolute Path', exact: true })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'File Content', exact: true })).toBeVisible()
    await page.getByRole('menuitem', { name: 'File Name', exact: true }).click()

    const initialTabCount = await header.getByRole('tab').count()
    await header.getByRole('tab', { name: 'alpha.ts', exact: true }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Close file', exact: true }).click()
    await expect(header.getByRole('tab')).toHaveCount(initialTabCount - 1)
    await expect(header.getByRole('tab', { name: 'alpha.ts', exact: true })).toHaveCount(0)

    await tabB.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Close other files', exact: true }).click()
    await expect(header.getByRole('tab')).toHaveCount(1)
    await expect(tabB).toBeVisible()

    await revealTreeIfNeeded()
    await page.getByRole('treeitem', { name: 'file-a.md', exact: true }).click()
    await expect(header.getByRole('tab')).toHaveCount(2)
    await tabB.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Close all files', exact: true }).click()
    await expect(header.getByRole('tab')).toHaveCount(0)

    // 9) Close preview pane and reopen -> tabs and file tree position are remembered.
    await revealTreeIfNeeded()
    await page.getByRole('treeitem', { name: 'file-a.md', exact: true }).click()
    await revealTreeIfNeeded()
    await page.getByRole('treeitem', { name: 'file-b.ts', exact: true }).click()
    await expect(header.getByRole('tab')).toHaveCount(2)

    const filesToggle = view.getByRole('button', { name: 'Files', exact: true })
    await filesToggle.click()
    await expect(filesToggle).toHaveAttribute('aria-pressed', 'false')
    await expect(header).toHaveCount(0)

    await filesToggle.click()
    await expect(filesToggle).toHaveAttribute('aria-pressed', 'true')
    await expect(header).toBeVisible()
    await expect(header.getByRole('tab', { name: 'file-a.md', exact: true })).toBeVisible()
    await expect(header.getByRole('tab', { name: 'file-b.ts', exact: true })).toBeVisible()
    await expect
      .poll(() => page.evaluate(() => window.api.preference.get('feature.agent.file_pane.tree_position')))
      .toBe('right')
    await screenshot('MP-159 reopened pane remembers tabs and tree position')
  } finally {
    await page.evaluate(async (entries) => {
      for (const [key, value] of Object.entries(entries)) {
        await window.api.preference.set(key as never, value as never)
      }
    }, savedPrefs)
  }
}
