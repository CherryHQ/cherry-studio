import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import { AssistantSchema } from '@shared/data/types/assistant'
import { createUniqueModelId } from '@shared/data/types/model'
import { TopicSchema } from '@shared/data/types/topic'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { readTopicMessages, sendChatMarker } from '../helpers/chat'
import { selectSidebarApp } from '../helpers/navigation'
import type { RegressionApp } from '../RegressionApp'

// #26128: saving a nested code block replaces only that block. Every expected message below pins the
// surrounding bytes: the `\(a_i\)` formula, the `> ` prefix on quoted continuation lines, the list
// indent inside the list item and the `- [x] Checked` task.
const INTRO = 'MP241 answer starts with the formula \\(a_i\\) before any block.'
const MARKER = 'MP241 final marker'
const CHECKLIST = '- [x] Checked'
const QUOTE_OLD = ['echo "quote old"', 'echo "quote old tail"']
const LIST_OLD = ['echo "list old"', 'echo "list old tail"']
const INDENT_OLD = ['echo "indent old"', 'echo "indent old tail"']
// The blank line proves that continuation lines, not only the first line, keep their prefix or indent.
const QUOTE_NEW = ['echo "quote new first"', '', 'echo "quote new second"']
const LIST_NEW = ['echo "list new first"', '', 'echo "list new second"']
const INDENT_NEW = ['echo "indent new first"', '', 'echo "indent new second"']

// Quoted fences keep `> ` on every continued line; a blank line inside the block becomes a bare `>`.
const quotedCode = (lines: string[]) => ['> ```sh', ...lines.map((line) => `> ${line}`.trimEnd()), '> ```']
// A fence nested in a list item keeps the three-space list indent; a blank line inside stays empty.
const listCode = (lines: string[]) => [
  '1. Install step:',
  '',
  '   ```sh',
  ...lines.map((line) => `   ${line}`.trimEnd()),
  '   ```'
]
// A four-space indented block has no fence; saving rewrites it as an unfenced-language fence at column 0.
const indentedCode = (lines: string[]) => lines.map((line) => `    ${line}`)
const fencedCode = (lines: string[]) => ['```', ...lines, '```']
const reply = (quote: string[], list: string[], indent: string[]) =>
  [
    INTRO,
    quotedCode(quote).join('\n'),
    listCode(list).join('\n'),
    'Indented block:',
    indent.join('\n'),
    CHECKLIST,
    MARKER
  ].join('\n\n')

const REPLY = reply(QUOTE_OLD, LIST_OLD, indentedCode(INDENT_OLD))
const AFTER_QUOTE_EDIT = reply(QUOTE_NEW, LIST_OLD, indentedCode(INDENT_OLD))
const AFTER_LIST_EDIT = reply(QUOTE_NEW, LIST_NEW, indentedCode(INDENT_OLD))
const AFTER_INDENT_EDIT = reply(QUOTE_NEW, LIST_NEW, fencedCode(INDENT_NEW))

const EDIT = 'Edit'
const PREVIEW = 'Preview'
const SAVE_CHANGES = 'Save Changes'
const SAVED = 'Saved'

export async function nestedCodeBlockEdit(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const preferences = await page.evaluate(async () => ({
    namingEnabled: await window.api.preference.get('topic.naming.enabled'),
    menuMode: await window.api.preference.get('menu.presentation_mode'),
    editorEnabled: await window.api.preference.get('chat.code.editor.enabled')
  }))
  const server = await startMockChatServer()
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback mock chat reply with formula, quoted fence, list-item fence, indented block and task; ' +
      'real Electron UI, code editor, IPC and persisted data. Does not validate external model quality.'
  })
  const providerId = `regression-mp241-${Date.now()}`
  const topicName = app.resourceName('Nested code block edit')
  const assistantName = app.resourceName('Nested code block edit assistant')
  let assistantId: string | undefined

  try {
    await page.evaluate(() =>
      window.api.preference.setMultiple({
        'topic.naming.enabled': false,
        'menu.presentation_mode': 'cherry',
        'chat.code.editor.enabled': true
      })
    )
    const provider = await page.evaluate(
      ({ providerId, baseUrl }) =>
        window.api.dataApi.request({
          id: `${providerId}-create`,
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'Nested code block edit mock',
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
      ({ providerId, modelId }) =>
        window.api.dataApi.request({
          id: `${providerId}-model`,
          method: 'POST',
          path: '/models',
          body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
        }),
      { providerId, modelId: server.modelId }
    )
    expect(models.status).toBe(201)
    const assistant = await page.evaluate(
      ({ name, modelId }) =>
        window.api.dataApi.request({
          id: 'mp241-assistant',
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
          id: 'mp241-topic',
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
    const assistantRow = chat.locator('[data-ui~="chat.group-header"]').filter({ hasText: assistantName }).first()
    await expect(assistantRow).toBeVisible({ timeout: 30_000 })
    await assistantRow.hover()
    const expandButton = assistantRow.getByRole('button', { name: 'Expand', exact: true })
    if (await expandButton.isVisible().catch(() => false)) await expandButton.click()
    const topicRow = chat.getByTestId('topic-list-row').filter({ hasText: topicName })
    await expect(topicRow).toBeVisible({ timeout: 30_000 })
    await topicRow.click()
    await expect(page.getByRole('button', { name: 'Selected models', exact: true })).toContainText(server.modelId)

    const prompt =
      'Reply with a formula, a quoted shell block, a numbered step with a shell block, an indented block and a checklist.'
    // Mock only the provider response; the edit flow uses the real Electron application.
    const [messageId] = await Promise.all([
      sendChatMarker(page, prompt, MARKER),
      (async () => {
        const request = await server.nextRequest()
        request.complete(REPLY)
      })()
    ])
    const readSavedText = async () => {
      const messages = await readTopicMessages(page, topicId)
      const saved = messages.find((message) => message.id === messageId)
      return (saved?.data.parts ?? []).flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('')
    }
    expect(await readSavedText()).toBe(REPLY)

    const message = page.locator(`[data-ui~="chat.message"][data-message-id="${messageId}"]`)
    const blocks = message.locator('[data-ui~="part:code-block"]')
    const quoteBlock = message.locator('blockquote [data-ui~="part:code-block"]')
    const listBlock = message.locator('ol li [data-ui~="part:code-block"]')
    const indentBlock = blocks.filter({ has: page.locator('.code-block-header', { hasText: /^TEXT$/ }) })
    const expectPreservedMarkup = async () => {
      await expect(message.locator('.katex annotation')).toHaveText('a_i')
      const task = message.locator('ul li').filter({ hasText: 'Checked' })
      await expect(task.locator('input[type="checkbox"]')).toBeChecked()
      await expect(message.locator('blockquote')).toHaveCount(1)
      await expect(quoteBlock.locator('.code-block-header')).toHaveText('SH')
      await expect(message.locator('ol > li')).toContainText('Install step:')
      await expect(listBlock.locator('.code-block-header')).toHaveText('SH')
      await expect(indentBlock.locator('.code-block-header')).toHaveText('TEXT')
      await expect(blocks).toHaveCount(3)
    }
    // The message-list runtime only honours real input: a programmatic scroll without a preceding wheel, drag or key
    // (Playwright's scrollIntoViewIfNeeded, hover auto-scroll) snaps back to the live edge or frozen anchor (run 53236792440).
    const scrollBlockIntoView = async (block: Locator) => {
      const { x, y, delta } = await block.evaluate((element) => {
        const list = element.closest<HTMLElement>('[data-message-virtual-list-scroller]')
        if (!list) throw new Error('Code block is outside the message list')
        const viewport = list.getBoundingClientRect()
        const rect = element.getBoundingClientRect()
        for (const fx of [0.02, 0.5, 0.98]) {
          for (const fy of [0.5, 0.1, 0.9]) {
            const x = viewport.left + viewport.width * fx
            const y = viewport.top + viewport.height * fy
            const target = document.elementFromPoint(x, y)
            if (!target || target.closest('[data-message-virtual-list-scroller]') !== list) continue
            // A nested vertical scroller under the pointer (a collapsed code block) would consume the wheel.
            let nested = false
            for (let node: Element | null = target; node && node !== list; node = node.parentElement) {
              if (
                node.scrollHeight > node.clientHeight + 1 &&
                /(auto|scroll|overlay)/.test(getComputedStyle(node).overflowY)
              )
                nested = true
            }
            if (nested) continue
            return { x, y, delta: rect.top - viewport.top - Math.max(0, (viewport.height - rect.height) / 2) }
          }
        }
        throw new Error('No point of the message list accepts the wheel')
      })
      if (Math.abs(delta) < 1) return
      await page.mouse.move(x, y)
      await page.mouse.wheel(0, delta)
      await expect
        .poll(() =>
          block.evaluate((element) => {
            const viewport = element
              .closest<HTMLElement>('[data-message-virtual-list-scroller]')!
              .getBoundingClientRect()
            const rect = element.getBoundingClientRect()
            return rect.top >= viewport.top - 1 && rect.bottom <= viewport.bottom + 1
          })
        )
        .toBe(true)
    }
    // CodeViewer is virtualized: a block outside the message viewport renders no rows (run 53232546918, macOS), so bring
    // the block into view and check every rendered line rather than the viewer's text.
    const expectRenderedCode = async (block: Locator, lines: string[]) => {
      await scrollBlockIntoView(block)
      const rows = block.locator('.code-viewer [data-index]')
      await expect(rows).toHaveCount(lines.length)
      for (const [index, line] of lines.entries()) {
        await expect(rows.nth(index).locator('.line-content')).toHaveText(line)
      }
    }
    const expectPreview = async (block: Locator, lines: string[]) => {
      // The edit session outlives the saved message; return to the preview to read the rendered code.
      await scrollBlockIntoView(block)
      await block.hover()
      if (await block.locator('.cm-editor').isVisible()) {
        await block.getByRole('button', { name: PREVIEW, exact: true }).click()
      }
      await expect(block.locator('.cm-editor')).toHaveCount(0)
      await expectRenderedCode(block, lines)
    }
    const editAndSave = async (block: Locator, lines: string[]) => {
      // Hover auto-scroll is programmatic too, so the block must already be inside the viewport.
      await scrollBlockIntoView(block)
      await block.hover()
      await block.getByRole('button', { name: EDIT, exact: true }).click()
      const editor = block.locator('.cm-content')
      await expect(editor).toBeVisible()
      // Enter and then more text at machine speed lets the height-driven re-render capture the previous document, which
      // the editor's value sync then restores over the new line (run 53232546918). One replacement has nothing to revert.
      await editor.fill(lines.join('\n'))
      await expect(block.locator('.cm-content .cm-line')).toHaveText(lines)
      await block.hover()
      await block.getByRole('button', { name: SAVE_CHANGES, exact: true }).click()
      await expect(page.getByRole('status').getByText(SAVED, { exact: true }).last()).toBeVisible()
    }

    await expect(blocks).toHaveCount(3)
    await expectPreservedMarkup()
    await expectRenderedCode(quoteBlock, QUOTE_OLD)
    await expectRenderedCode(listBlock, LIST_OLD)
    await expectRenderedCode(indentBlock, INDENT_OLD)

    await editAndSave(quoteBlock, QUOTE_NEW)
    await expect.poll(readSavedText).toBe(AFTER_QUOTE_EDIT)
    await expectPreview(quoteBlock, QUOTE_NEW)
    await expectPreservedMarkup()
    await expectRenderedCode(listBlock, LIST_OLD)
    await attachScreenshot('MP-241 quoted code block saved with surrounding markup intact')

    await editAndSave(listBlock, LIST_NEW)
    await expect.poll(readSavedText).toBe(AFTER_LIST_EDIT)
    await expectPreview(listBlock, LIST_NEW)
    await expectPreservedMarkup()
    await expectRenderedCode(indentBlock, INDENT_OLD)
    await attachScreenshot('MP-241 list-item code block saved with surrounding markup intact')

    await editAndSave(indentBlock, INDENT_NEW)
    await expect.poll(readSavedText).toBe(AFTER_INDENT_EDIT)
    await expectPreview(indentBlock, INDENT_NEW)
    await expectPreservedMarkup()
    await expectRenderedCode(quoteBlock, QUOTE_NEW)
    await expectRenderedCode(listBlock, LIST_NEW)
    await attachScreenshot('MP-241 indented code block saved with surrounding markup intact')
  } finally {
    await server.close()
    await page.evaluate(
      async ({ assistantId, providerId, preferences }) => {
        await window.api.preference.setMultiple({
          'topic.naming.enabled': preferences.namingEnabled,
          'menu.presentation_mode': preferences.menuMode,
          'chat.code.editor.enabled': preferences.editorEnabled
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
  }
}
