import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { AssistantSchema } from '@shared/data/types/assistant'
import { type BranchMessagesResponse, MessageSchema } from '@shared/data/types/message'
import { createUniqueModelId } from '@shared/data/types/model'
import { TopicSchema } from '@shared/data/types/topic'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { test } from '../fixture'
import { sendChatMarker } from '../helpers/chat'
import { selectSidebarApp } from '../helpers/navigation'
import type { RegressionApp } from '../RegressionApp'

// A three-backtick example nested in a four-backtick fence: the inner fence must not close the outer one.
const LONG_BACKTICK_EXAMPLE = [
  '````markdown',
  '### Nested example',
  '```js',
  'const a = items[1]',
  '```',
  'Inside the long backtick fence [2] stays literal.',
  '````'
].join('\n')
// A three-backtick example nested in a tilde fence, which only a scanner pairing the fence character keeps intact.
const TILDE_EXAMPLE = [
  '~~~markdown',
  '```ts',
  'const b = items[3]',
  '```',
  'Inside the tilde fence [4] stays literal.',
  '~~~'
].join('\n')

const REPLY = [
  'MP224 answer starts [1].',
  LONG_BACKTICK_EXAMPLE,
  'Between the two fences [5].',
  TILDE_EXAMPLE,
  'After both fences [6]. MP224 final marker.'
].join('\n\n')
// Standardized citations turn the prose markers into footnotes and leave both examples byte-for-byte.
const STANDARDIZED_REPLY = [
  'MP224 answer starts [^1].',
  LONG_BACKTICK_EXAMPLE,
  'Between the two fences [^5].',
  TILDE_EXAMPLE,
  'After both fences [^6]. MP224 final marker.'
].join('\n\n')
// Excluded citations remove the prose markers and leave both examples byte-for-byte.
const CITATION_FREE_REPLY = [
  'MP224 answer starts .',
  LONG_BACKTICK_EXAMPLE,
  'Between the two fences .',
  TILDE_EXAMPLE,
  'After both fences . MP224 final marker.'
].join('\n\n')

const MARKER = 'MP224 final marker'
const CLIPBOARD_SENTINEL = 'MP224 stale clipboard MP224'

export async function markdownExportFencedCitations(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const preferences = await page.evaluate(async () => ({
    namingEnabled: await window.api.preference.get('topic.naming.enabled'),
    menuMode: await window.api.preference.get('menu.presentation_mode'),
    markdownPath: await window.api.preference.get('data.export.markdown.path'),
    excludeCitations: await window.api.preference.get('data.export.markdown.exclude_citations'),
    standardizeCitations: await window.api.preference.get('data.export.markdown.standardize_citations')
  }))
  const server = await startMockChatServer()
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback mock chat reply with nested code fences; real Electron UI, clipboard, IPC and persisted data. ' +
      'Does not validate external model quality.'
  })
  const providerId = `regression-mp224-${Date.now()}`
  const topicName = app.resourceName('Markdown fenced citations')
  const assistantName = app.resourceName('Markdown fenced citations assistant')
  let assistantId: string | undefined
  // ExportService stamps Markdown filenames with a timestamp, so a reused directory would hold
  // several .md files on a rerun and break the single-file assertions below.
  const directories = {
    standardized: join(app.paths.evidence, 'MP-224-standardized'),
    excluded: join(app.paths.evidence, 'MP-224-excluded')
  }
  for (const directory of Object.values(directories)) {
    await rm(directory, { recursive: true, force: true })
    await mkdir(directory, { recursive: true })
  }
  const readClipboard = async () => (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n')

  try {
    await page.evaluate(
      (markdownPath) =>
        window.api.preference.setMultiple({
          'topic.naming.enabled': false,
          'menu.presentation_mode': 'cherry',
          'data.export.markdown.path': markdownPath,
          'data.export.markdown.exclude_citations': false,
          'data.export.markdown.standardize_citations': true
        }),
      directories.standardized
    )
    const provider = await page.evaluate(
      ({ providerId, baseUrl }) =>
        window.api.dataApi.request({
          id: `${providerId}-create`,
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'Markdown fenced citations mock',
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
          id: 'mp224-assistant',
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
          id: 'mp224-topic',
          method: 'POST',
          path: '/topics',
          body: { name, assistantId }
        }),
      { name: topicName, assistantId }
    )
    expect(topic.status).toBe(201)
    const topicId = TopicSchema.parse(topic.data).id

    const readMessages = async () => {
      const response = await page.evaluate(
        (topicId) =>
          window.api.dataApi.request({
            id: 'mp224-read',
            method: 'GET',
            path: `/topics/${topicId}/messages`
          }),
        topicId
      )
      expect(response.status).toBe(200)
      const branch = response.data as BranchMessagesResponse
      expect(branch.nextCursor).toBeUndefined()
      return branch.items.map(({ message }) => MessageSchema.parse(message))
    }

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

    // Only the provider reply is a fixture; the exporter, file writes and clipboard are real.
    const prompt = 'Show two Markdown examples that each contain a fenced code block, and cite your sources.'
    await Promise.all([
      sendChatMarker(page, prompt, MARKER, false),
      (async () => {
        const request = await server.nextRequest()
        request.complete(REPLY)
      })()
    ])
    // The stored answer is the verbatim model text, so only the export may touch the citation markers.
    const stored = await readMessages()
    expect(stored.map(({ role }) => role)).toEqual(['user', 'assistant'])
    const storedReply = (stored[1].data.parts ?? []).flatMap((part) => (part.type === 'text' ? [part.text] : []))
    expect(storedReply.join('\n\n'), 'the stored answer keeps the model text').toBe(REPLY)
    await attachScreenshot('MP-224 nested fences rendered in chat')

    const openTopicMenu = async (group: 'Export' | 'Copy', item: string) => {
      await topicRow.click({ button: 'right' })
      await page.getByRole('menuitem', { name: group, exact: true }).hover()
      await page.getByRole('menuitem', { name: item, exact: true }).click()
    }
    const exportedMarkdown = async (directory: string, label: string) => {
      const mdFiles = async () => (await readdir(directory)).filter((name) => name.endsWith('.md'))
      await expect.poll(async () => (await mdFiles()).length, { message: `${label}: one Markdown file` }).toBe(1)
      const path = join(directory, (await mdFiles())[0])
      const markdown = (await readFile(path, 'utf8')).replace(/\r\n/g, '\n')
      await testInfo.attach(label, { path, contentType: 'text/markdown' })
      return markdown
    }
    const copyAsMarkdown = async (expected: string, label: string) => {
      // A stale clipboard from an earlier copy must not satisfy the check.
      await page.evaluate((sentinel) => navigator.clipboard.writeText(sentinel), CLIPBOARD_SENTINEL)
      await expect.poll(readClipboard).toBe(CLIPBOARD_SENTINEL)
      await openTopicMenu('Copy', 'Copy as markdown')
      await expect
        .poll(readClipboard, {
          message: `${label}: Copy as markdown must place the exported topic Markdown on the clipboard`
        })
        .toBe(expected)
      await testInfo.attach(label, { body: expected, contentType: 'text/markdown' })
    }
    const expectLayout = (markdown: string, label: string) => {
      expect(markdown, `${label}: the topic title leads the document`).toContain(`# ${topicName}`)
      expect(markdown, `${label}: the prompt precedes the answer`).toContain(prompt)
      expect(markdown.indexOf(prompt), `${label}: the user turn comes first`).toBeLessThan(
        markdown.indexOf('MP224 answer starts')
      )
    }

    const standardized =
      await test.step('Export as Markdown standardizes prose citations and keeps both nested examples verbatim', async () => {
        await openTopicMenu('Export', 'Export as Markdown')
        const markdown = await exportedMarkdown(directories.standardized, 'MP-224 standardized Markdown export')
        expectLayout(markdown, 'standardized export')
        // The complete answer: [1], [5] and [6] became footnotes while the fenced [2] and [4] stayed literal.
        expect(markdown, 'standardized export').toContain(STANDARDIZED_REPLY)
        for (const literal of ['const a = items[1]', 'const b = items[3]']) {
          expect(markdown, `standardized export keeps ${literal}`).toContain(literal)
        }
        // Footnotes for the fenced markers mean the inner ``` closed the outer fence early; a remaining
        // prose marker means the unclosed outer fence swallowed the text after it.
        for (const leaked of ['[^2]', '[^4]', '[5]', '[6]']) {
          expect(markdown, `standardized export must not contain ${leaked}`).not.toContain(leaked)
        }
        await attachScreenshot('MP-224 standardized Markdown exported')
        return markdown
      })

    await test.step('Copy as markdown yields the same standardized Markdown', async () => {
      await copyAsMarkdown(standardized, 'MP-224 standardized Markdown clipboard')
      await attachScreenshot('MP-224 standardized Markdown copied')
    })

    const citationFree =
      await test.step('Export as Markdown with excluded citations removes prose markers and keeps both nested examples verbatim', async () => {
        await page.evaluate(
          (markdownPath) =>
            window.api.preference.setMultiple({
              'data.export.markdown.path': markdownPath,
              'data.export.markdown.exclude_citations': true,
              'data.export.markdown.standardize_citations': false
            }),
          directories.excluded
        )
        await openTopicMenu('Export', 'Export as Markdown')
        const markdown = await exportedMarkdown(directories.excluded, 'MP-224 citation-free Markdown export')
        expectLayout(markdown, 'citation-free export')
        // The complete answer: [1], [5] and [6] were removed while the fenced [2] and [4] stayed literal.
        expect(markdown, 'citation-free export').toContain(CITATION_FREE_REPLY)
        for (const literal of ['const a = items[1]', 'const b = items[3]']) {
          expect(markdown, `citation-free export keeps ${literal}`).toContain(literal)
        }
        for (const leaked of ['[^', '[5]', '[6]']) {
          expect(markdown, `citation-free export must not contain ${leaked}`).not.toContain(leaked)
        }
        await attachScreenshot('MP-224 citation-free Markdown exported')
        return markdown
      })

    await test.step('Copy as markdown yields the same citation-free Markdown', async () => {
      await copyAsMarkdown(citationFree, 'MP-224 citation-free Markdown clipboard')
    })
  } finally {
    await server.close()
    await page.evaluate(
      async ({ assistantId, providerId, preferences }) => {
        await window.api.preference.setMultiple({
          'topic.naming.enabled': preferences.namingEnabled,
          'menu.presentation_mode': preferences.menuMode,
          'data.export.markdown.path': preferences.markdownPath,
          'data.export.markdown.exclude_citations': preferences.excludeCitations,
          'data.export.markdown.standardize_citations': preferences.standardizeCitations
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
