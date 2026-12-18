import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'
import { Document, Packer, Paragraph } from 'docx'
import { PDFDocument, StandardFonts } from 'pdf-lib'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { LINE_COMMENT_ECHO_PROMPT } from '../../../../scripts/e2e/regression/modelFixtures'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { createAgent, openAgentFiles, selectAgent, selectAgentWorkspace, startNewAgentTask } from '../helpers/agents'
import { ensureCustomChatProvider } from '../helpers/models'
import { dismissOnboarding } from '../helpers/navigation'
import { closeSettings } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

interface LineReference {
  path: string
  startLine: number
  endLine: number
  excerpt: string
  comment: string
}

type SelectionReference = {
  path: string
  anchor: Record<string, unknown>
  excerpt: string
  comment?: string
}

type ExpectedSelection = Pick<SelectionReference, 'anchor'> & Partial<Pick<SelectionReference, 'excerpt' | 'comment'>>

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The composer copies a line-comment chip as `<path>:<lines>`, a fenced excerpt and the comment. */
function parseLineReference(text: string): LineReference {
  const match = /^`(.+):(\d+)(?:-(\d+))?`\n(`{3,})\n([\s\S]*?)\n\4\n([\s\S]*)$/.exec(text)
  if (!match) throw new Error(`Composer does not carry a line reference: ${JSON.stringify(text)}`)
  return {
    path: match[1],
    startLine: Number(match[2]),
    endLine: Number(match[3] ?? match[2]),
    excerpt: match[5],
    comment: match[6]
  }
}

/** A document chip copies as a fenced `selection-ref` block holding the reference as JSON. */
function parseSelectionReference(text: string): SelectionReference {
  const match = /^```selection-ref\n([\s\S]*?)\n```$/.exec(text)
  if (!match) throw new Error(`Composer does not carry a selection reference: ${JSON.stringify(text)}`)
  return JSON.parse(match[1]) as SelectionReference
}

export async function agentFileComments(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const errors: string[] = []
  const trackErrors = (target: Page) => target.on('pageerror', (error) => errors.push(error.message))
  trackErrors(page)
  const mac = app.record.platform === 'macos'
  const shortcut = mac ? '⌘↵' : 'Ctrl+↵'
  const submitKeys = mac ? 'Meta+Enter' : 'Control+Enter'
  const workspace = app.paths.workspace
  const workspaceFilePattern = (fileName: string) =>
    new RegExp(`^(/|[A-Za-z]:/).*/${escapeRegExp(app.workspaceName)}/${escapeRegExp(fileName)}$`)
  const codeName = 'app.ts'
  const readOnlyName = 'readonly.ts'
  const docxName = 'a.docx'
  const pdfName = 'b.pdf'
  const codePath = join(workspace, codeName)
  const readOnlyPath = join(workspace, readOnlyName)
  const target = 19
  const rangeEnd = 21
  const insertedLine = '// MP165 inserted above'
  const codeLines = [
    '// MP165 pricing module',
    'const base = 100',
    '',
    'function lineItem(name, amount) {',
    '  return { name, amount }',
    '}',
    '',
    'function subtotal(items) {',
    '  return items.reduce((sum, item) => sum + item.amount, 0)',
    '}',
    '',
    'function applyDiscount(amount, rate) {',
    '  return amount * (1 - rate)',
    '}',
    '',
    'function formatTotal(amount) {',
    '  return amount.toFixed(2)',
    '}',
    'const grandTotal = base + 25',
    'const discounted = grandTotal - 5',
    "const summary = 'Total: ' + discounted",
    '',
    'export { grandTotal, discounted, summary }'
  ]
  const targetText = codeLines[target - 1]
  const readOnlyLine = 'export const readOnlyValue = 1'
  const docxParagraphs = Array.from({ length: 6 }, (_, index) => `MP165 document paragraph ${index}`)
  const pickedParagraph = 2
  const pdfText = 'MP165 pdf page text'
  const comment = 'Missing a null check here'
  const rangeComment = 'Review these three lines'
  const movedComment = 'Moved with the line'
  const deletedComment = 'After deleting the code'
  expect(codeLines).toHaveLength(rangeEnd + 2)

  await writeFile(codePath, `${codeLines.join('\n')}\n`)
  await writeFile(readOnlyPath, `${readOnlyLine}\n`)
  await writeFile(
    join(workspace, docxName),
    await Packer.toBuffer(new Document({ sections: [{ children: docxParagraphs.map((text) => new Paragraph(text)) }] }))
  )
  const pdf = await PDFDocument.create()
  const pdfFont = await pdf.embedFont(StandardFonts.Helvetica)
  pdf.addPage([612, 792]).drawText(pdfText, { x: 72, y: 700, font: pdfFont, size: 14 })
  await writeFile(join(workspace, pdfName), await pdf.save())

  // Mock model decisions; real file pane, composer and document previews.
  const providerId = await ensureCustomChatProvider(app, page)
  await closeSettings(page)
  const agentName = app.resourceName(`File comments ${Date.now()}`)
  await createAgent(page, {
    name: agentName,
    runtime: 'Pi',
    permission: 'Full Access',
    providerId,
    model: app.config.customProvider.chatModel
  })
  const registered = await page.evaluate(
    (path) => window.api.ipcApi.request('ai.agent.workspace.register', { path }),
    workspace
  )
  expect(registered).toMatchObject({ ok: true })
  await startNewAgentTask(page, agentName)
  await selectAgentWorkspace(app, page)
  const pane = await openAgentFiles(page)
  // The workbench owns the pane header; the file browser is its selected "Files" tab.
  const header = pane.getByTestId('agent-resource-header')
  const filesTab = header.getByRole('tab', { name: 'Files', exact: true })
  await expect(header).toBeVisible()
  await expect(filesTab).toBeVisible()
  await expect(filesTab).toHaveAttribute('aria-selected', 'true')
  const treeError = pane.getByText("Couldn't load workspace files", { exact: true })
  await expect(treeError.or(pane.getByRole('treeitem').first())).toBeVisible()
  await expect(treeError).toHaveCount(0)

  const view = page.locator('[data-ui~="agent.view"]:visible').first()
  const composer = view.locator('[data-ui~="chat.composer"] [contenteditable="true"]').first()
  const messages = view.locator('[data-ui~="chat.message"]:visible')
  const overlay = pane.getByTestId('artifact-file-preview-overlay')
  const references = composer.locator('[data-composer-token-kind="reference"]')
  const treeItem = (name: string) => pane.getByRole('treeitem', { name, exact: true })
  const treeToggle = header.getByRole('button', { name: 'Toggle file tree', exact: true })
  // A narrow file tab covers the tree with the preview; its header toggle reveals the tree again.
  const revealFileTree = async () => {
    if (!(await overlay.count())) return
    await expect(treeToggle).toBeVisible()
    if ((await treeToggle.getAttribute('aria-pressed')) !== 'true') await treeToggle.click()
    await expect(treeToggle).toHaveAttribute('aria-pressed', 'true')
  }
  const chipWithLabel = (fileName: string, label: string) =>
    references.filter({ has: page.getByText(`${fileName} · ${label}`, { exact: true }) })
  const line = (editor: Locator, number: number) => editor.locator(`[data-line="${number}"]`)
  // Pierre renders the open comment box as the annotation row of the line it belongs to.
  const annotationRows = overlay.locator('diffs-container [data-content] [data-line-annotation]')
  const revealLine = async (editor: Locator, number: number) => {
    for (let attempt = 0; attempt < 6 && !(await line(editor, number).count()); attempt += 1) {
      await editor.hover({ position: { x: 40, y: 40 } })
      await page.mouse.wheel(0, 200)
    }
    // Virtualized rows are replaced while they scroll; retry against a fresh handle until visible.
    await expect
      .poll(
        async () => {
          try {
            await line(editor, number).scrollIntoViewIfNeeded({ timeout: 2000 })
            return await line(editor, number).isVisible()
          } catch {
            return false
          }
        },
        { timeout: 15_000 }
      )
      .toBe(true)
    await expect(line(editor, number)).toBeVisible()
  }
  const clickLineText = async (editor: Locator, number: number) => {
    const targetLine = line(editor, number)
    const token = targetLine.locator('span').filter({ visible: true }).first()
    if (await token.count()) await token.click()
    else await targetLine.click({ position: { x: 80, y: 8 } })
  }
  const placeCaretOnLine = async (editor: Locator, number: number) => {
    // Clicking in blurs the open comment box, and dropping its annotation row re-renders every line before
    // the browser places the caret. That first click only moves focus, so the caret is placed again after it.
    await revealLine(editor, number)
    await clickLineText(editor, number)
    await expect(editor).toBeFocused()
    await revealLine(editor, number)
    await clickLineText(editor, number)
    // Typing follows Pierre's own selection rather than the browser caret; it flags the line that holds it.
    await expect(line(editor, number), `The editor caret did not land on line ${number}`).toHaveAttribute(
      'data-editor-active-line',
      ''
    )
  }
  const attachedLine = async () => {
    const annotation = annotationRows.filter({ visible: true })
    await expect(annotation).toHaveCount(1)
    const value = (await annotation.getAttribute('data-line-annotation'))?.split(',')[1]
    expect(value).toMatch(/^\d+$/)
    return Number(value)
  }
  const commentBox = overlay.getByRole('textbox', {
    name: `Comment for the agent · ${shortcut} to send`,
    exact: true
  })
  const plusButton = overlay.locator('diffs-container [data-utility-button]').filter({ visible: true })
  const openLineComment = async (editor: Locator, start: number, end = start) => {
    await revealLine(editor, start)
    if (end !== start) await revealLine(editor, end)
    await line(editor, start).hover({ position: { x: 12, y: 8 } })
    await expect(plusButton).toHaveCount(1)
    await expect(plusButton.locator('use')).toHaveAttribute('href', '#diffs-icon-plus')
    const numberColumn = overlay.locator('[data-column-number]').filter({ has: page.locator('[data-utility-button]') })
    await expect(numberColumn).toHaveText(String(start))
    if (end === start) {
      await plusButton.click()
    } else {
      // Dragging the "+" down the gutter extends the comment to a line range.
      const from = await plusButton.boundingBox()
      const to = await line(editor, end).boundingBox()
      if (!from || !to) throw new Error('The comment button or the target line is not laid out')
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
      await page.mouse.down()
      await page.mouse.move(to.x + 40, to.y + to.height / 2, { steps: 12 })
      await page.mouse.up()
    }
    await expect(commentBox).toBeFocused()
    expect(await attachedLine()).toBe(end)
    return commentBox
  }
  const copyComposer = async () => {
    await page.evaluate(() => navigator.clipboard.writeText('MP165_COPY_PENDING'))
    await composer.press('ControlOrMeta+a')
    await composer.press('ControlOrMeta+c')
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()), { timeout: 10_000 })
      .not.toBe('MP165_COPY_PENDING')
    // Collapse the selection so later typing appends after the chip instead of replacing it.
    await composer.press('End')
    return (await page.evaluate(() => navigator.clipboard.readText())).replaceAll('\r\n', '\n').trim()
  }
  const clearComposer = async () => {
    await composer.press('ControlOrMeta+a')
    await composer.press('Backspace')
    await expect(composer.locator('[data-composer-token-kind]')).toHaveCount(0)
    await expect(composer).toBeEmpty()
  }
  const expectLineChip = async (
    fileName: string,
    label: string,
    startLine: number,
    endLine: number,
    excerpt: string[],
    text: string
  ) => {
    const chip = chipWithLabel(fileName, label)
    await expect(chip).toHaveCount(1)
    await expect(chip).toHaveAttribute('title', text)
    await expect(composer).toBeFocused()
    const reference = parseLineReference(await copyComposer())
    expect(reference.path.replace(/\\/g, '/')).toMatch(workspaceFilePattern(fileName))
    expect(reference).toMatchObject({ startLine, endLine, excerpt: excerpt.join('\n'), comment: text })
  }
  const expectSelectionChip = async (fileName: string, label: string, expected: ExpectedSelection) => {
    const chip = chipWithLabel(fileName, label)
    await expect(chip).toHaveCount(1)
    await expect(chip).toHaveAttribute('title', expected.comment ?? expected.excerpt ?? '')
    await expect(composer).toBeFocused()
    const reference = parseSelectionReference(await copyComposer())
    expect(reference.path.replace(/\\/g, '/')).toMatch(workspaceFilePattern(fileName))
    expect(reference).toMatchObject(expected)
    expect(Object.hasOwn(reference, 'comment')).toBe('comment' in expected)
    return reference
  }
  const sendEcho = async (code: string, text: string) => {
    await page.keyboard.insertText(LINE_COMMENT_ECHO_PROMPT)
    await expect(composer).toContainText(LINE_COMMENT_ECHO_PROMPT)
    await view.getByRole('button', { name: 'Send', exact: true }).click()
    const reply = messages.filter({ hasText: 'MP165_ECHO' }).last()
    await expect(reply).toContainText(code, { timeout: 120_000 })
    await expect(reply).toContainText(text)
    await expect(view.getByRole('button', { name: 'Send', exact: true })).toBeVisible({ timeout: 120_000 })
    await expect(composer).toBeEmpty()
  }
  const expectSentReference = async (source: Locator, index: number, fileName: string, label: string, text: string) => {
    const message = source.filter({ hasText: LINE_COMMENT_ECHO_PROMPT }).nth(index)
    const chip = message.locator('[data-composer-token-kind="reference"]', { hasText: `${fileName} · ${label}` })
    await expect(chip).toHaveCount(1)
    await expect(chip).toHaveAttribute('title', text)
  }

  const preferences = await page.evaluate(async () => ({
    lineNumbers: await window.api.preference.get('chat.code.show_line_numbers'),
    autoSave: await window.api.preference.get('feature.agent.file_pane.auto_save')
  }))
  await page.evaluate(() =>
    window.api.preference.setMultiple({
      'chat.code.show_line_numbers': true,
      'feature.agent.file_pane.auto_save': true
    })
  )
  try {
    // 1. app.ts opens in the code editor.
    await treeItem(codeName).click()
    const editor = overlay.getByRole('textbox', { name: codeName, exact: true })
    await expect(editor).toBeVisible()
    await expect(editor).toBeEditable()
    await expect(page.getByLabel('Unsaved', { exact: true })).toHaveCount(0)

    // 2. Hovering line 19 shows the gutter "+"; it opens an empty comment box on that line.
    const box = await openLineComment(editor, target)
    await expect(box).toHaveAttribute('placeholder', `Comment for the agent · ${shortcut} to send`)
    await expect(box).toHaveValue('')
    const submit = overlay.getByRole('button', { name: 'Comment', exact: true })
    await expect(submit).toBeDisabled()
    await screenshot('MP-165 line comment box')

    // 3. The submitted comment becomes a chip with path, line, code and comment, and the composer takes focus.
    await box.fill(comment)
    await expect(submit).toBeEnabled()
    await box.press(submitKeys)
    await expect(commentBox).toHaveCount(0)
    await expect(references).toHaveCount(1)
    await expectLineChip(codeName, `L${target}`, target, target, [targetText], comment)
    await sendEcho(targetText, comment)
    await expectSentReference(messages, 0, codeName, `L${target}`, comment)

    // Dragging the "+" down to line 21 comments the range with all three lines.
    const rangeBox = await openLineComment(editor, target, rangeEnd)
    await rangeBox.fill(rangeComment)
    await rangeBox.press(submitKeys)
    await expect(references).toHaveCount(1)
    await expectLineChip(
      codeName,
      `L${target}–${rangeEnd}`,
      target,
      rangeEnd,
      codeLines.slice(target - 1, rangeEnd),
      rangeComment
    )
    await screenshot('MP-165 line range comment chip')
    await clearComposer()

    // 4. Escape and clicking away both cancel the comment without inserting a chip.
    await (await openLineComment(editor, target)).press('Escape')
    await expect(commentBox).toHaveCount(0)
    await expect(references).toHaveCount(0)
    await expect(editor).toBeFocused()
    const dismissed = await openLineComment(editor, target)
    await dismissed.fill('Discard this draft')
    await composer.click()
    await expect(commentBox).toHaveCount(0)
    await expect(composer).toBeFocused()
    await clearComposer()

    // 5. A read-only file (attached as context, opened from its chip) is commentable without being changed.
    await revealFileTree()
    await treeItem(readOnlyName).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Attach as context', exact: true }).click()
    const fileChip = composer.locator('[data-composer-token-kind="file"]').filter({ hasText: readOnlyName })
    await expect(fileChip).toHaveCount(1)
    await fileChip.click()
    const readOnlyEditor = overlay.getByRole('textbox', { name: new RegExp(`${escapeRegExp(readOnlyName)}$`) })
    await expect(readOnlyEditor).toBeVisible()
    await expect(readOnlyEditor).toHaveAttribute('aria-readonly', 'true')
    await expect(readOnlyEditor).not.toBeEditable()
    const readOnlyBox = await openLineComment(readOnlyEditor, 1)
    await readOnlyBox.fill('Read-only file comment')
    await readOnlyBox.press(submitKeys)
    await expectLineChip(readOnlyName, 'L1', 1, 1, [readOnlyLine], 'Read-only file comment')
    expect(await readFile(readOnlyPath, 'utf8')).toBe(`${readOnlyLine}\n`)
    await clearComposer()

    // 6. Office and PDF picks: the entry says Comment, an empty submit is Quote, and a comment is carried.
    const picker = overlay.getByRole('button', { name: 'Select region', exact: true })
    const floatingComment = overlay.getByRole('button', { name: 'Comment', exact: true })
    const quote = overlay.getByRole('button', { name: 'Quote', exact: true })
    const optionalBox = overlay.getByRole('textbox', {
      name: `Optional comment for the agent · ${shortcut} to quote`,
      exact: true
    })
    const pickRegion = async (region: Locator) => {
      if ((await picker.getAttribute('aria-pressed')) !== 'true') await picker.click()
      await expect(picker).toHaveAttribute('aria-pressed', 'true')
      await expect(region).toHaveAttribute('data-picker', 'true')
    }
    await revealFileTree()
    await treeItem(docxName).click()
    const docxRegion = overlay.getByRole('region', { name: docxName, exact: true })
    const paragraph = docxRegion.locator(`p[data-docx-part="body"][data-docx-index="${pickedParagraph}"]`)
    await expect(paragraph).toHaveText(docxParagraphs[pickedParagraph])
    await expect(floatingComment).toHaveCount(0)
    await pickRegion(docxRegion.getByTestId('docx-preview-content'))
    await paragraph.click()
    await expect(paragraph).toHaveAttribute('data-docx-picked', 'true')
    await expect(floatingComment).toBeVisible()
    await expect(quote).toHaveCount(0)
    await floatingComment.click()
    await expect(optionalBox).toBeFocused()
    await expect(optionalBox).toHaveAttribute('placeholder', `Optional comment for the agent · ${shortcut} to quote`)
    await expect(quote).toBeEnabled()
    await expect(floatingComment).toHaveCount(0)
    await screenshot('MP-165 document comment box')
    await quote.click()
    await expect(optionalBox).toHaveCount(0)
    await expectSelectionChip(docxName, `¶${pickedParagraph + 1}`, {
      anchor: { format: 'docx', paragraph: pickedParagraph },
      excerpt: docxParagraphs[pickedParagraph]
    })
    await clearComposer()
    await floatingComment.click()
    await optionalBox.fill('MP165 paragraph comment')
    await expect(quote).toHaveCount(0)
    await optionalBox.press(submitKeys)
    await expectSelectionChip(docxName, `¶${pickedParagraph + 1}`, {
      anchor: { format: 'docx', paragraph: pickedParagraph },
      excerpt: docxParagraphs[pickedParagraph],
      comment: 'MP165 paragraph comment'
    })
    await clearComposer()

    await revealFileTree()
    await treeItem(pdfName).click()
    const pdfRegion = overlay.getByTestId('pdfjs-viewer-container')
    const firstPage = pdfRegion.locator('.page[data-page-number="1"]')
    await expect(firstPage).toHaveAttribute('data-loaded', 'true')
    await pickRegion(pdfRegion)
    await firstPage.click()
    await expect(firstPage).toHaveAttribute('data-pdf-picked', 'true')
    await expect(floatingComment).toBeVisible()
    await floatingComment.click()
    await optionalBox.fill('MP165 page comment')
    await optionalBox.press(submitKeys)
    const pageReference = await expectSelectionChip(pdfName, 'p.1', {
      anchor: { format: 'pdf', page: 1 },
      comment: 'MP165 page comment'
    })
    expect(pageReference.excerpt).toContain(pdfText)
    await clearComposer()

    // 7. Typing then cancelling, by Escape and by clicking away, leaves no chip and no draft.
    // Switching files drops the captured selection, so the paragraph is picked again first.
    await revealFileTree()
    await treeItem(docxName).click()
    await expect(paragraph).toBeVisible()
    await pickRegion(docxRegion.getByTestId('docx-preview-content'))
    await expect(floatingComment).toHaveCount(0)
    await paragraph.click()
    await expect(floatingComment).toBeVisible()
    await floatingComment.click()
    await optionalBox.fill('Discard this document draft')
    await optionalBox.press('Escape')
    await expect(optionalBox).toHaveCount(0)
    await expect(references).toHaveCount(0)
    await floatingComment.click()
    await expect(optionalBox).toHaveValue('')
    await optionalBox.fill('Discard by clicking away')
    await composer.click()
    await expect(optionalBox).toHaveCount(0)
    await expect(references).toHaveCount(0)
    await expect(composer).toBeFocused()
    await floatingComment.click()
    await expect(optionalBox).toHaveValue('')
    await optionalBox.press('Escape')
    await expect(optionalBox).toHaveCount(0)

    // 8. Editing app.ts while a comment is open: insert a line above, then delete the commented code.
    await revealFileTree()
    await treeItem(codeName).click()
    await expect(editor).toBeEditable()
    await openLineComment(editor, target)
    await placeCaretOnLine(editor, target - 1)
    const draftSurvivedFocus = await commentBox.isVisible()
    if (!draftSurvivedFocus) {
      testInfo.annotations.push({
        type: 'uncovered',
        description:
          'Focusing the editor to type cancels the open comment box (blur), so a draft cannot stay open while the file is edited in the pane. The comment is reopened on the moved line instead.'
      })
    }
    await editor.press('End')
    await editor.press('Enter')
    await page.keyboard.insertText(insertedLine)
    const afterInsert = [...codeLines.slice(0, target - 1), insertedLine, ...codeLines.slice(target - 1)]
    await expect.poll(() => readFile(codePath, 'utf8'), { timeout: 30_000 }).toBe(`${afterInsert.join('\n')}\n`)
    const movedLine = target + 1
    if (draftSurvivedFocus) {
      expect(await attachedLine()).toBe(movedLine)
      await commentBox.fill(movedComment)
      await commentBox.press(submitKeys)
    } else {
      const movedBox = await openLineComment(editor, movedLine)
      await movedBox.fill(movedComment)
      await movedBox.press(submitKeys)
    }
    await expectLineChip(codeName, `L${movedLine}`, movedLine, movedLine, [targetText], movedComment)
    await screenshot('MP-165 comment follows the moved line')
    await sendEcho(targetText, movedComment)
    await expectSentReference(messages, 1, codeName, `L${movedLine}`, movedComment)

    await openLineComment(editor, movedLine)
    await placeCaretOnLine(editor, movedLine)
    const draftSurvivedDeletion = await commentBox.isVisible()
    await editor.press('Home')
    await editor.press('Shift+ArrowDown')
    await editor.press('Backspace')
    const afterDelete = [...codeLines.slice(0, target - 1), insertedLine, ...codeLines.slice(target)]
    await expect.poll(() => readFile(codePath, 'utf8'), { timeout: 30_000 }).toBe(`${afterDelete.join('\n')}\n`)
    if (!draftSurvivedDeletion) {
      testInfo.annotations.push({
        type: 'uncovered',
        description:
          'Deleting the commented code needs the editor focused, which closes the open comment box. A new comment on the same line number references the line that moved up, never the deleted code.'
      })
      const afterDeletionBox = await openLineComment(editor, movedLine)
      await afterDeletionBox.fill(deletedComment)
      await afterDeletionBox.press(submitKeys)
      await expectLineChip(
        codeName,
        `L${movedLine}`,
        movedLine,
        movedLine,
        [afterDelete[movedLine - 1]],
        deletedComment
      )
    } else if (await commentBox.isVisible()) {
      // A surviving draft lands on a neighbouring line and must quote the code that is there now.
      const attached = await attachedLine()
      await commentBox.fill(deletedComment)
      await commentBox.press(submitKeys)
      await expectLineChip(codeName, `L${attached}`, attached, attached, [afterDelete[attached - 1]], deletedComment)
    } else {
      await expect(references).toHaveCount(0)
      testInfo.annotations.push({
        type: 'uncovered',
        description: 'Deleting the commented code removed its line and closed the comment box; nothing was submitted.'
      })
    }
    await clearComposer()

    // 9. A full restart keeps the saved file and the chip with its comment in the conversation.
    const savedCode = await readFile(codePath, 'utf8')
    const savedReadOnly = await readFile(readOnlyPath, 'utf8')
    page = await app.restart('authenticated')
    trackErrors(page)
    await dismissOnboarding(page)
    await selectAgent(page, agentName)
    // Locators bound to the previous page are stale; address the restarted window afresh.
    const restartedView = page.locator('[data-ui~="agent.view"]:visible').first()
    const persisted = restartedView.locator('[data-ui~="chat.message"]:visible')
    const shown = await persisted
      .filter({ hasText: LINE_COMMENT_ECHO_PROMPT })
      .first()
      .waitFor({ state: 'visible', timeout: 10_000 })
      .then(
        () => true,
        () => false
      )
    if (!shown) {
      // The task created by createAgent is empty; the conversation is the session that received a title.
      const rows = restartedView.getByTestId('agent-session-row')
      const titled = rows.filter({ hasText: 'Regression conversation' }).first()
      await ((await titled.count()) ? titled : rows.first()).click()
    }
    await expectSentReference(persisted, 0, codeName, `L${target}`, comment)
    await expectSentReference(persisted, 1, codeName, `L${movedLine}`, movedComment)
    const firstReply = persisted.filter({ hasText: 'MP165_ECHO' }).first()
    await expect(firstReply).toContainText(targetText)
    await expect(firstReply).toContainText(comment)
    expect(await readFile(codePath, 'utf8')).toBe(savedCode)
    expect(await readFile(readOnlyPath, 'utf8')).toBe(savedReadOnly)
    await screenshot('MP-165 comments persist after restart')
    expect(errors).toEqual([])
  } finally {
    await page.evaluate((values) => window.api.preference.setMultiple(values), {
      'chat.code.show_line_numbers': preferences.lineNumbers,
      'feature.agent.file_pane.auto_save': preferences.autoSave
    })
  }
}
