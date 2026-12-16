import { execFileSync } from 'node:child_process'
import { chmod, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import { AssistantSchema } from '@shared/data/types/assistant'
import { createUniqueModelId } from '@shared/data/types/model'
import { TopicSchema } from '@shared/data/types/topic'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { evaluateCdpExpression } from '../../../../scripts/e2e/regression/cdpClient'
import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { setOwnedMainWindowFocus } from '../../../../scripts/e2e/regression/debugBridge'
import { assertOwnedProcess, findListeningPid, MAIN_INSPECTOR_PORT } from '../../../../scripts/e2e/regression/process'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer, type MockChatRequest } from '../../../helpers/http/mockChatServer'
import { readTopicMessages, sendChatMarker, submitChatMarker } from '../helpers/chat'
import { selectVisibleModel } from '../helpers/models'
import { selectSidebarApp, showConversationSidebar } from '../helpers/navigation'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'

interface TextPoints {
  start: { x: number; y: number }
  end: { x: number; y: number }
  top: number
  left: number
  right: number
}

/** Layout points of exactly `text` inside `scope`, so a mouse drag covers that text and nothing else. */
async function textPoints(scope: Locator, text: string): Promise<TextPoints> {
  return scope.evaluate((element, text) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const index = (node.textContent ?? '').indexOf(text)
      if (index < 0) continue
      const range = document.createRange()
      range.setStart(node, index)
      range.setEnd(node, index + text.length)
      const rects = Array.from(range.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0)
      const first = rects[0]
      const last = rects[rects.length - 1]
      if (!first || !last) continue
      return {
        start: { x: first.left + 0.5, y: first.top + first.height / 2 },
        end: { x: last.right - 0.5, y: last.top + last.height / 2 },
        top: first.top,
        left: first.left,
        right: last.right
      }
    }
    throw new Error(`MP-149 text is not rendered: ${text}`)
  }, text)
}

async function dragSelect(page: Page, scope: Locator, text: string): Promise<void> {
  await scope.scrollIntoViewIfNeeded()
  const points = await textPoints(scope, text)
  await page.mouse.move(points.start.x, points.start.y)
  await page.mouse.down()
  await page.mouse.move(points.end.x, points.end.y, { steps: 12 })
  await page.mouse.up()
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe(text)
}

/** Collapses the caret right before `text` with real clicks and arrow keys, ready for a Shift+Arrow selection. */
async function collapseCaretBefore(page: Page, scope: Locator, text: string): Promise<void> {
  await scope.scrollIntoViewIfNeeded()
  const points = await textPoints(scope, text)
  await page.mouse.click(points.start.x, points.start.y)
  await expect.poll(() => page.evaluate(() => window.getSelection()?.isCollapsed ?? false)).toBe(true)
  await expect
    .poll(async () => {
      const comparison = await scope.evaluate((element, text) => {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const index = (node.textContent ?? '').indexOf(text)
          if (index < 0) continue
          const target = document.createRange()
          target.setStart(node, index)
          const selection = window.getSelection()
          if (!selection?.rangeCount) return Number.NaN
          return selection.getRangeAt(0).compareBoundaryPoints(Range.START_TO_START, target)
        }
        return Number.NaN
      }, text)
      if (comparison === 0) return true
      expect(Number.isNaN(comparison)).toBe(false)
      await page.keyboard.press(comparison < 0 ? 'ArrowRight' : 'ArrowLeft')
      return false
    })
    .toBe(true)
}

/**
 * A point inside the message list that is not covered by a message, the toolbar or any control,
 * i.e. the blank area a user would click to dismiss the toolbar.
 */
async function findBlankPoint(scroller: Locator): Promise<{ x: number; y: number }> {
  const point = await scroller.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    for (const fx of [0.02, 0.98, 0.06, 0.94, 0.1, 0.9]) {
      for (const fy of [0.5, 0.3, 0.7, 0.2, 0.8, 0.4, 0.6]) {
        const x = rect.left + rect.width * fx
        const y = rect.top + rect.height * fy
        const target = document.elementFromPoint(x, y)
        if (
          !target ||
          target.closest(
            '[data-message-id], [data-slot="popover-content"], button, a, input, textarea, [contenteditable], [role="button"], [role="status"], [role="alert"]'
          )
        )
          continue
        return { x, y }
      }
    }
    return null
  })
  if (!point) throw new Error('MP-149 message list has no blank area to click')
  return point
}

/** Reads the system clipboard through the owned Electron main process, never through a native paste. */
async function readMainProcessClipboard(app: RegressionApp): Promise<string> {
  const record = app.record
  assertOwnedProcess(record, record.electronPid, 'electron')
  expect(findListeningPid(record.platform, MAIN_INSPECTOR_PORT)).toBe(record.electronPid)
  const targets = await fetch(`http://127.0.0.1:${MAIN_INSPECTOR_PORT}/json/list`).then(
    (response) => response.json() as Promise<{ type: string; webSocketDebuggerUrl: string }[]>
  )
  const inspector = targets.find((target) => target.type === 'node')?.webSocketDebuggerUrl
  if (!inspector) throw new Error('Owned main-process inspector is unavailable for the clipboard read')
  return evaluateCdpExpression<string>(inspector, `process.mainModule.require('electron').clipboard.readText()`)
}

/**
 * Makes note creation fail inside a directory that still passes the app's notes-directory
 * validation: `fs.access(W_OK)` only inspects the POSIX mode on macOS and the read-only attribute on
 * Windows, so neither branch affects it, while resolving or creating the file is denied.
 */
async function blockNoteWrites(directory: string): Promise<() => Promise<void>> {
  if (process.platform === 'win32') {
    // Deny "Everyone" (S-1-1-0) generic write on this folder, which covers creating files in it.
    const icacls = (...args: string[]) =>
      execFileSync('icacls', [directory, ...args], { encoding: 'utf8', timeout: 10_000, windowsHide: true })
    icacls('/deny', '*S-1-1-0:(W)')
    return async () => {
      icacls('/remove:d', '*S-1-1-0')
    }
  }
  // Write-only: the directory stays writable but can no longer be searched for the note file.
  await chmod(directory, 0o200)
  return () => chmod(directory, 0o700)
}

function lastUserContent(request: MockChatRequest): string {
  const user = [...request.body.messages]
    .reverse()
    .find((message) => (message as { role?: string }).role === 'user') as { content?: unknown } | undefined
  expect(typeof user?.content).toBe('string')
  return user?.content as string
}

/** Collects the text parts and quote tokens stored anywhere in a message's `data` JSON. */
function collectStoredParts(
  value: unknown,
  found: { texts: string[]; quoteTokens: Record<string, unknown>[] } = { texts: [], quoteTokens: [] }
) {
  if (Array.isArray(value)) {
    for (const item of value) collectStoredParts(item, found)
    return found
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    if (record.type === 'text' && typeof record.text === 'string') found.texts.push(record.text)
    if (record.kind === 'quote') found.quoteTokens.push(record)
    for (const item of Object.values(record)) collectStoredParts(item, found)
  }
  return found
}

const normalizePath = (value: string | null | undefined): string =>
  (value ?? '').replace(/\\/g, '/').replace(/\/+$/, '')

const FIRST_SENTENCE = 'MP149 orchard lanterns glow at dusk'
const SECOND_SENTENCE = 'MP149 irrigation channels wind between the trees'
const CLOSING_SENTENCE = 'MP149 closing paragraph about the harvest'
const COMPOSER_DRAFT = 'MP149 draft inside the composer input'
const SECOND_MODEL_ID = 'mock-chat-2'
const GRID_REPLY_END = 'meadow gates open at noon'

export async function mp149SelectionToolbar(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const caseDirectory = join(app.paths.evidence, 'MP-149')
  const notesDirectory = join(caseDirectory, 'notes')
  const blockedDirectory = join(caseDirectory, 'blocked-notes')
  // Leftover notes from an earlier phase run would break the rerun.
  await rm(caseDirectory, { recursive: true, force: true })
  await mkdir(notesDirectory, { recursive: true })
  await mkdir(blockedDirectory, { recursive: true })
  let restoreBlockedDirectory = async () => {}
  const preferences = await page.evaluate(async () => ({
    naming: await window.api.preference.get('topic.naming.enabled'),
    menu: await window.api.preference.get('menu.presentation_mode'),
    notesPath: await window.api.preference.get('feature.notes.path'),
    multiModelStyle: await window.api.preference.get('chat.message.multi_model.style'),
    gridTrigger: await window.api.preference.get('chat.message.multi_model.grid_popover_trigger')
  }))
  const server = await startMockChatServer()
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback mock chat replies; real Electron UI, IPC, clipboard and persisted data. Does not validate external model quality.'
  })
  const providerId = `regression-mp149-${Date.now()}`
  const topicName = app.resourceName('MP149 selection toolbar')
  const assistantName = app.resourceName('MP149 selection toolbar assistant')
  let assistantId: string | undefined

  const readClipboard = async () => (await readMainProcessClipboard(app)).replace(/\r\n/g, '\n')

  try {
    await page.evaluate(
      ({ notesDirectory }) =>
        window.api.preference.setMultiple({
          'topic.naming.enabled': false,
          'menu.presentation_mode': 'cherry',
          'feature.notes.path': notesDirectory
        }),
      { notesDirectory }
    )
    const provider = await page.evaluate(
      ({ providerId, baseUrl }) =>
        window.api.dataApi.request({
          id: `${providerId}-create`,
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'MP149 selection toolbar mock',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
          }
        }),
      { providerId, baseUrl: server.baseUrl }
    )
    expect(provider.status).toBe(201)
    const enabled = await page.evaluate(
      (providerId) =>
        window.api.dataApi.request({
          id: `${providerId}-enable`,
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        }),
      providerId
    )
    expect(enabled.status).toBe(200)
    const models = await page.evaluate(
      ({ providerId, modelIds }) =>
        window.api.dataApi.request({
          id: `${providerId}-models`,
          method: 'POST',
          path: '/models',
          body: modelIds.map((modelId) => ({ providerId, modelId, endpointTypes: ['openai-chat-completions'] }))
        }),
      { providerId, modelIds: [server.modelId, SECOND_MODEL_ID] }
    )
    expect(models.status).toBe(201)
    const assistant = await page.evaluate(
      ({ name, modelId }) =>
        window.api.dataApi.request({
          id: 'mp149-assistant',
          method: 'POST',
          path: '/assistants',
          body: { name, modelId }
        }),
      { name: assistantName, modelId: createUniqueModelId(providerId, server.modelId) }
    )
    expect(assistant.status).toBe(201)
    assistantId = AssistantSchema.parse(assistant.data).id
    const topic = await page.evaluate(
      ({ name, assistantId }) =>
        window.api.dataApi.request({
          id: 'mp149-topic',
          method: 'POST',
          path: '/topics',
          body: { name, assistantId }
        }),
      { name: topicName, assistantId }
    )
    expect(topic.status).toBe(201)
    const topicId = TopicSchema.parse(topic.data).id

    await page.reload()
    await selectSidebarApp(page, 'Chat')
    const chat = page.locator('[data-ui~="chat.view"]:visible')
    await expect(chat).toBeVisible({ timeout: 30_000 })
    await showConversationSidebar(chat)
    const assistantRow = chat.locator('[data-ui~="chat.group-header"]').filter({ hasText: assistantName }).first()
    await revealVirtualized(page, chat.locator('[data-virtual-scrolling]').first(), assistantRow)
    await expect(assistantRow).toBeVisible({ timeout: 30_000 })
    await assistantRow.hover()
    const expandButton = assistantRow.getByRole('button', { name: 'Expand', exact: true })
    if (await expandButton.isVisible().catch(() => false)) await expandButton.click()
    const topicRow = chat.getByTestId('topic-list-row').filter({ hasText: topicName })
    await expect(topicRow).toBeVisible({ timeout: 30_000 })
    await topicRow.click()
    const selectedModels = page.getByRole('button', { name: 'Selected models', exact: true })
    await expect(selectedModels).toContainText(server.modelId)

    const composer = chat.locator('[data-ui~="chat.composer"] [contenteditable="true"]').first()
    const quoteToken = chat.locator('[data-ui~="chat.composer"] [data-composer-token-kind="quote"]')
    const messages = chat.locator('[data-ui~="chat.message"][data-message-id]:visible')
    const scroller = chat.locator('[data-message-virtual-list-scroller]:visible')
    // The toolbar is the one floating surface offering Copy, Quote and Save to Notes for a selection.
    const toolbar = page
      .locator('[data-slot="popover-content"]')
      .filter({ has: page.getByRole('button', { name: 'Quote', exact: true }) })
      .filter({ has: page.getByRole('button', { name: 'Save to Notes', exact: true }) })
    const copiedToast = () => page.getByRole('status').filter({ hasText: 'Copied!' }).last()
    const exportedToast = () => page.getByRole('status').filter({ hasText: 'Successfully exported to notes' }).last()
    const tooltipWith = (text: string) => page.getByRole('tooltip').filter({ hasText: text })
    const clearComposer = async () => {
      await composer.click()
      await page.keyboard.press('ControlOrMeta+A')
      await page.keyboard.press('Backspace')
      await expect(composer).toHaveText(/^\s*$/)
      await expect(quoteToken).toHaveCount(0)
    }
    const exchange = async (
      send: () => Promise<string>,
      answer: string,
      checkRequest: (request: MockChatRequest) => void
    ) => {
      const [replyId] = await Promise.all([
        send(),
        (async () => {
          const request = await server.nextRequest()
          checkRequest(request)
          request.complete(answer)
        })()
      ])
      return replyId
    }
    const expectPromptSent = (prompt: string) => (request: MockChatRequest) => {
      expect(request.body.model).toBe(server.modelId)
      expect(lastUserContent(request)).toBe(prompt)
    }

    // A long first reply makes the message list scrollable for the scroll-dismissal check.
    const filler = Array.from({ length: 24 }, (_, index) => `MP149 filler line ${index + 1} of the orchard ledger.`)
    const longReply = ['MP149 long reply begins', ...filler, 'MP149 long reply ends'].join('\n\n')
    await exchange(
      () => sendChatMarker(page, 'MP149 walk through the orchard', 'MP149 long reply begins'),
      longReply,
      expectPromptSent('MP149 walk through the orchard')
    )
    const selectionReplyId = await exchange(
      () => sendChatMarker(page, 'MP149 describe the evening orchard', CLOSING_SENTENCE),
      [FIRST_SENTENCE, SECOND_SENTENCE, CLOSING_SENTENCE].join('\n\n'),
      expectPromptSent('MP149 describe the evening orchard')
    )
    const selectionReply = chat.locator(`[data-ui~="chat.message"][data-message-id="${selectionReplyId}"]`)
    const paragraph = (sentence: string) => selectionReply.getByText(sentence, { exact: true })

    // 1. Dragging over rendered reply text shows the toolbar anchored above the selection.
    await dragSelect(page, paragraph(FIRST_SENTENCE), FIRST_SENTENCE)
    await expect(toolbar).toBeVisible()
    await expect(toolbar.getByRole('button', { name: 'Copy', exact: true })).toBeVisible()
    await expect(toolbar.getByRole('button', { name: 'Quote', exact: true })).toBeVisible()
    await expect(toolbar.getByRole('button', { name: 'Save to Notes', exact: true })).toBeVisible()
    await expect(
      page.locator('[data-slot="popover-content"]').filter({ has: page.getByRole('button', { name: 'Save to Notes' }) })
    ).toHaveCount(1)
    const firstPoints = await textPoints(paragraph(FIRST_SENTENCE), FIRST_SENTENCE)
    const toolbarBox = await toolbar.boundingBox()
    expect(toolbarBox).not.toBeNull()
    expect(toolbarBox!.y + toolbarBox!.height).toBeLessThanOrEqual(firstPoints.top)
    expect(toolbarBox!.x + toolbarBox!.width).toBeGreaterThan(firstPoints.left)
    expect(toolbarBox!.x).toBeLessThan(firstPoints.right)
    await attachScreenshot('MP-149 toolbar anchored above the dragged selection')

    // 2. Copy reports success, and the same text pastes back into the composer.
    await toolbar.getByRole('button', { name: 'Copy', exact: true }).click()
    await expect(copiedToast()).toBeVisible()
    await expect.poll(readClipboard).toBe(FIRST_SENTENCE)
    await expect(toolbar).toHaveCount(0)
    await composer.click()
    await composer.press('ControlOrMeta+V')
    await expect(composer).toHaveText(FIRST_SENTENCE)
    await clearComposer()

    // 3. Quote inserts the selection, and the sent message keeps a visible reference to its source.
    await dragSelect(page, paragraph(SECOND_SENTENCE), SECOND_SENTENCE)
    await expect(toolbar).toBeVisible()
    await toolbar.getByRole('button', { name: 'Quote', exact: true }).click()
    await expect(quoteToken).toBeVisible()
    await expect(toolbar).toHaveCount(0)
    await quoteToken.hover()
    await expect(tooltipWith(SECOND_SENTENCE)).toBeVisible()
    const followUp = 'MP149 compare the lantern schedule with last week'
    await composer.click()
    await page.keyboard.press('ControlOrMeta+End')
    await page.keyboard.type(followUp)
    await expect(composer).toContainText(followUp)
    await expect(quoteToken).toHaveCount(1)
    await attachScreenshot('MP-149 quoted selection and follow-up in the composer')
    const quotedReplyId = await exchange(
      () => submitChatMarker(page, 'MP149 quoted follow-up answered'),
      'MP149 quoted follow-up answered',
      (request) => {
        expect(request.body.model).toBe(server.modelId)
        const content = lastUserContent(request)
        expect(content).toContain('<blockquote>')
        expect(content).toContain(SECOND_SENTENCE)
        expect(content).toContain(followUp)
      }
    )
    const sentQuote = messages.filter({ hasText: followUp }).locator('[data-composer-token-kind="quote"]').first()
    await expect(sentQuote).toBeVisible()
    await expect(sentQuote).toHaveAttribute('aria-label', 'Locate original message')
    await sentQuote.hover()
    await expect(tooltipWith(SECOND_SENTENCE)).toBeVisible()
    const stored = await readTopicMessages(page, topicId)
    const storedReply = stored.find((message) => message.id === quotedReplyId)
    expect(storedReply?.parentId).toBeTruthy()
    const storedPromptParts = collectStoredParts(stored.find((message) => message.id === storedReply?.parentId)?.data)
    const storedPromptTexts = storedPromptParts.texts.filter((text) => text.includes('<blockquote>'))
    expect(storedPromptTexts).toHaveLength(1)
    expect(storedPromptTexts[0]).toContain(`<blockquote>\n\n${SECOND_SENTENCE}\n</blockquote>`)
    expect(storedPromptTexts[0]).toContain(followUp)
    expect(storedPromptParts.quoteTokens.length).toBeGreaterThan(0)
    for (const token of storedPromptParts.quoteTokens) expect(token.sourceMessageId).toBe(selectionReplyId)

    // 4. Selections that start or end inside the editable composer never show the toolbar.
    await composer.fill(COMPOSER_DRAFT)
    // Drag over the word rather than double-click it: Blink appends the trailing space to a double-clicked
    // word on Windows (selectTrailingWhitespaceEnabled), so the exact-word precondition only holds for a drag.
    const word = await textPoints(composer, 'composer')
    await page.mouse.move(word.start.x, word.start.y)
    await page.mouse.down()
    await page.mouse.move(word.end.x, word.end.y, { steps: 12 })
    await page.mouse.up()
    await expect.poll(() => page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('composer')
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await expect(toolbar).toHaveCount(0)
    await paragraph(FIRST_SENTENCE).scrollIntoViewIfNeeded()
    const fromReply = await textPoints(paragraph(FIRST_SENTENCE), FIRST_SENTENCE)
    const draft = await textPoints(composer, COMPOSER_DRAFT)
    await page.mouse.move(fromReply.start.x, fromReply.start.y)
    await page.mouse.down()
    // Drop on the draft's last glyph: Blink ignores a drag point over `user-select: none` chrome (the expand
    // corner covers the editor's top-right), which left the selection ending at the message list, not the draft.
    await page.mouse.move(draft.end.x, draft.end.y, { steps: 12 })
    await page.mouse.up()
    const spanning = await page.evaluate(() => window.getSelection()?.toString() ?? '')
    expect(spanning).toContain(FIRST_SENTENCE)
    expect(spanning).toContain('composer')
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await expect(toolbar).toHaveCount(0)
    await clearComposer()

    // 5. Escape, a click outside, scrolling the message list and losing window focus each close it.
    await dragSelect(page, paragraph(FIRST_SENTENCE), FIRST_SENTENCE)
    await expect(toolbar).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(toolbar).toHaveCount(0)

    await dragSelect(page, paragraph(FIRST_SENTENCE), FIRST_SENTENCE)
    await expect(toolbar).toBeVisible()
    const blank = await findBlankPoint(scroller)
    await page.mouse.click(blank.x, blank.y)
    await expect(toolbar).toHaveCount(0)

    await dragSelect(page, paragraph(FIRST_SENTENCE), FIRST_SENTENCE)
    await expect(toolbar).toBeVisible()
    // The list follows the latest reply, so only upward wheel input has room to move it.
    const before = await scroller.evaluate((element) => element.scrollTop)
    await page.mouse.move(blank.x, blank.y)
    await page.mouse.wheel(0, -300)
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeLessThan(before)
    await expect(toolbar).toHaveCount(0)
    await page.mouse.wheel(0, 300)

    await dragSelect(page, paragraph(FIRST_SENTENCE), FIRST_SENTENCE)
    await expect(toolbar).toBeVisible()
    await setOwnedMainWindowFocus(app.record, false)
    await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(false)
    await expect(toolbar).toHaveCount(0)
    await setOwnedMainWindowFocus(app.record, true)
    await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true)

    // 6. A keyboard selection shows the toolbar, and the context-menu actions still work on it.
    const partial = 'MP149 orchard lanterns'
    await collapseCaretBefore(page, paragraph(FIRST_SENTENCE), FIRST_SENTENCE)
    await page.keyboard.down('Shift')
    for (let index = 0; index < partial.length; index++) await page.keyboard.press('ArrowRight')
    await page.keyboard.up('Shift')
    await expect.poll(() => page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe(partial)
    await expect(toolbar).toBeVisible()
    await attachScreenshot('MP-149 toolbar after a Shift+Arrow selection')
    const partialPoints = await textPoints(paragraph(FIRST_SENTENCE), partial)
    const partialCenter = { x: (partialPoints.left + partialPoints.right) / 2, y: partialPoints.start.y }
    await page.mouse.click(partialCenter.x, partialCenter.y, { button: 'right' })
    await expect(toolbar).toHaveCount(0)
    await page.getByRole('menuitem', { name: 'Copy', exact: true }).click()
    await expect(copiedToast()).toBeVisible()
    await expect.poll(readClipboard).toBe(partial)
    await page.mouse.click(partialCenter.x, partialCenter.y, { button: 'right' })
    await page.getByRole('menuitem', { name: 'Quote', exact: true }).click()
    await expect(quoteToken).toBeVisible()
    await quoteToken.hover()
    await expect(tooltipWith(partial)).toBeVisible()
    await clearComposer()

    // 7. Save to Notes reports the written note and only opens Notes when the action is clicked.
    const beforeNotes = await readdir(notesDirectory)
    await dragSelect(page, paragraph(FIRST_SENTENCE), FIRST_SENTENCE)
    await expect(toolbar).toBeVisible()
    await toolbar.getByRole('button', { name: 'Save to Notes', exact: true }).click()
    await expect(exportedToast()).toBeVisible()
    await expect(exportedToast().getByRole('button', { name: 'Open note', exact: true })).toBeVisible()
    await expect(toolbar).toHaveCount(0)
    await expect
      .poll(async () => (await readdir(notesDirectory)).filter((name) => !beforeNotes.includes(name)))
      .toEqual([`${FIRST_SENTENCE}.md`])
    expect(await readFile(join(notesDirectory, `${FIRST_SENTENCE}.md`), 'utf8')).toBe(FIRST_SENTENCE)
    await attachScreenshot('MP-149 saved selection offers Open note')
    await expect(exportedToast()).toHaveCount(0, { timeout: 10_000 })
    await expect(page.locator('[data-ui~="notes.view"]:visible')).toHaveCount(0)
    await expect(chat).toBeVisible()
    await exchange(
      () => sendChatMarker(page, 'MP149 summarize the evening', 'MP149 conversation continues after saving'),
      'MP149 conversation continues after saving',
      expectPromptSent('MP149 summarize the evening')
    )

    restoreBlockedDirectory = await blockNoteWrites(blockedDirectory)
    await page.evaluate((path) => window.api.preference.set('feature.notes.path', path), blockedDirectory)
    await dragSelect(page, paragraph(SECOND_SENTENCE), SECOND_SENTENCE)
    await expect(toolbar).toBeVisible()
    await toolbar.getByRole('button', { name: 'Save to Notes', exact: true }).click()
    const failedToast = page.getByRole('alert').filter({ hasText: 'Failed to export notes' }).last()
    await expect(failedToast).toBeVisible()
    await expect(failedToast.getByRole('button', { name: 'Open note', exact: true })).toHaveCount(0)
    await expect(toolbar).toHaveCount(0)
    await restoreBlockedDirectory()
    restoreBlockedDirectory = async () => {}
    expect((await readdir(blockedDirectory)).filter((name) => name.endsWith('.md'))).toEqual([])
    await expect(composer).toBeEditable()
    await page.evaluate((path) => window.api.preference.set('feature.notes.path', path), notesDirectory)

    await dragSelect(page, paragraph(CLOSING_SENTENCE), CLOSING_SENTENCE)
    await expect(toolbar).toBeVisible()
    await toolbar.getByRole('button', { name: 'Save to Notes', exact: true }).click()
    await expect(exportedToast()).toBeVisible()
    const closingNotePath = join(notesDirectory, `${CLOSING_SENTENCE}.md`)
    await expect.poll(() => readFile(closingNotePath, 'utf8')).toBe(CLOSING_SENTENCE)
    await exportedToast().getByRole('button', { name: 'Open note', exact: true }).click()
    const noteEditor = page.locator('[data-ui~="notes.editor"][data-file-edit]:visible')
    await expect(page.locator('[data-ui~="notes.view"]:visible')).toBeVisible({ timeout: 30_000 })
    await expect(noteEditor).toBeVisible()
    expect(normalizePath(await noteEditor.getAttribute('data-note-id'))).toBe(normalizePath(closingNotePath))
    await expect(noteEditor).toContainText(CLOSING_SENTENCE)
    await attachScreenshot('MP-149 Open note shows the saved selection')
    await selectSidebarApp(page, 'Chat')
    await expect(chat).toBeVisible()
    await topicRow.click()
    await expect(messages.filter({ hasText: CLOSING_SENTENCE })).toHaveCount(1)

    // 8. Multi-model grid replies expose the same actions from their detail popover.
    await page.evaluate(() =>
      window.api.preference.setMultiple({
        'chat.message.multi_model.style': 'grid',
        'chat.message.multi_model.grid_popover_trigger': 'click'
      })
    )
    await selectedModels.click()
    const multiSelect = page.getByTestId('model-selector-multi-select-switch')
    await expect(multiSelect).toHaveAttribute('aria-pressed', 'false')
    await multiSelect.click()
    await expect(multiSelect).toHaveAttribute('aria-pressed', 'true')
    await selectVisibleModel(page, SECOND_MODEL_ID, providerId)
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('model-selector-content')).toHaveCount(0)
    const gridModels = new Set<string>()
    const gridPrompt = 'MP149 compare both models'
    await Promise.all([
      sendChatMarker(page, gridPrompt, 'MP149 grid reply', false),
      (async () => {
        for (let index = 0; index < 2; index++) {
          const request = await server.nextRequest()
          expect(lastUserContent(request)).toBe(gridPrompt)
          gridModels.add(request.body.model)
          request.complete(`MP149 grid reply from ${request.body.model}: ${GRID_REPLY_END}`)
        }
      })()
    ])
    expect(gridModels).toEqual(new Set([server.modelId, SECOND_MODEL_ID]))
    const gridCards = chat.locator('[data-ui~="chat.message"].grid[data-message-id]')
    await expect(gridCards).toHaveCount(2)
    await expect
      .poll(
        async () =>
          (await readTopicMessages(page, topicId)).filter(
            (message) => message.role === 'assistant' && message.searchableText.includes('MP149 grid reply from')
          ).length
      )
      .toBe(2)
    await gridCards.first().click()
    const popoverMessage = page.locator('[data-ui~="chat.message"].in-popover:visible')
    await expect(popoverMessage).toBeVisible()
    const gridParagraph = popoverMessage.locator('p').filter({ hasText: 'MP149 grid reply from' })
    const gridSentence = (await gridParagraph.innerText()).trim()
    expect(gridSentence).toMatch(new RegExp(`^MP149 grid reply from .+: ${GRID_REPLY_END}$`))
    await dragSelect(page, gridParagraph, gridSentence)
    await expect(toolbar).toBeVisible()
    await toolbar.getByRole('button', { name: 'Copy', exact: true }).click()
    await expect.poll(readClipboard).toBe(gridSentence)
    await expect(toolbar).toHaveCount(0)
    await dragSelect(page, gridParagraph, gridSentence)
    await attachScreenshot('MP-149 toolbar on a grid reply selection')
    await toolbar.getByRole('button', { name: 'Quote', exact: true }).click()
    await expect(quoteToken).toBeVisible()
    await quoteToken.hover()
    await expect(tooltipWith(gridSentence)).toBeVisible()
    await clearComposer()
    await page.keyboard.press('Escape')
    await expect(popoverMessage).toHaveCount(0)
  } finally {
    await server.close()
    try {
      await page.evaluate(
        async ({ assistantId, providerId, preferences }) => {
          await window.api.preference.setMultiple({
            'topic.naming.enabled': preferences.naming,
            'menu.presentation_mode': preferences.menu,
            'feature.notes.path': preferences.notesPath,
            'chat.message.multi_model.style': preferences.multiModelStyle,
            'chat.message.multi_model.grid_popover_trigger': preferences.gridTrigger
          })
          if (assistantId) {
            const permanentlyDeletedAssistant = (await window.api.ipcApi.request('trash.assistant.delete_permanently', {
              assistantId,
              deleteTopics: true
            })) as IpcResult<{ deleted: boolean }>
            if (!permanentlyDeletedAssistant.ok || !permanentlyDeletedAssistant.data.deleted)
              throw new Error('cleanup left the case assistant in the trash')
          }
          await window.api.dataApi.request({
            id: `${providerId}-delete`,
            method: 'DELETE',
            path: `/providers/${providerId}`
          })
        },
        { assistantId, providerId, preferences }
      )
    } finally {
      await restoreBlockedDirectory()
      await rm(caseDirectory, { recursive: true, force: true })
    }
  }
}
