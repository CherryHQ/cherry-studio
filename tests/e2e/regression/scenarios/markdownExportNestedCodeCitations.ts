import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { AssistantSchema } from '@shared/data/types/assistant'
import { createUniqueModelId } from '@shared/data/types/model'
import { TopicSchema } from '@shared/data/types/topic'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { test } from '../fixture'
import { readTopicMessages, sendChatMarker } from '../helpers/chat'
import { selectSidebarApp } from '../helpers/navigation'
import type { RegressionApp } from '../RegressionApp'

// Fences indented under numbered list items: the indentation, the fences and the [7]/[8] inside are code, not citations.
const NESTED_PYTHON = ['   ```python', '   return items[7]', '   ```'].join('\n')
const NESTED_TYPESCRIPT = ['   ```typescript', '   const value = values[8]', '   ```'].join('\n')
const NUMBERED_LIST = ['1. Run this [2]:', NESTED_PYTHON, '2. Then read [3]:', NESTED_TYPESCRIPT].join('\n')
// The two-space indent of the child bullet is list structure that a flattened export would turn into a sibling.
const NESTED_BULLETS = ['- Parent [5]', '  - Child [6]'].join('\n')
// A four-space indented code block after a paragraph; only its leading indentation is asserted (see the uncovered note).
const INDENTED_CODE = '    indented_code = data[4]'
const INDENTED_CODE_PREFIX = '    indented_code = data'
const INDENTED_BLOCK = ['Final indented sample [9]:', '', INDENTED_CODE].join('\n')
const REPLY = [
  'MP239 answer starts [1].',
  NUMBERED_LIST,
  NESTED_BULLETS,
  INDENTED_BLOCK,
  'MP239 final marker [10].'
].join('\n\n')
// Standardized citations turn the list-item markers into footnotes and leave both indented fences byte-for-byte.
const STANDARDIZED_LIST = ['1. Run this [^2]:', NESTED_PYTHON, '2. Then read [^3]:', NESTED_TYPESCRIPT].join('\n')
const STANDARDIZED_BULLETS = ['- Parent [^5]', '  - Child [^6]'].join('\n')
// Excluded citations remove the list-item markers and leave both indented fences byte-for-byte.
const CITATION_FREE_LIST = ['1. Run this :', NESTED_PYTHON, '2. Then read :', NESTED_TYPESCRIPT].join('\n')
const CITATION_FREE_BULLETS = ['- Parent', '  - Child'].join('\n')
const PROSE_MARKERS = ['[1]', '[2]', '[3]', '[5]', '[6]', '[9]', '[10]']
const FENCED_MARKERS = ['[7]', '[8]']

const MARKER = 'MP239 final marker'

export async function markdownExportNestedCodeCitations(
  app: RegressionApp,
  page: Page,
  testInfo: TestInfo
): Promise<void> {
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
  testInfo.annotations.push(
    {
      type: 'data-source',
      description:
        'Loopback mock chat reply with a numbered list holding indented fenced code, a nested bullet list and a ' +
        'four-space indented code block; real Electron UI, IPC, exporter and persisted data. ' +
        'Does not validate external model quality.'
    },
    {
      type: 'coverage-note',
      description:
        'Footnote definitions at the end of the document come from the message references (search results). The mock ' +
        'reply carries plain [n] markers without references, so standardization yields footnote references only; ' +
        'definitions are outside the nested-code contract this case covers.'
    },
    {
      type: 'uncovered',
      description:
        'The requirement also expects the [4] inside the four-space indented code block to stay verbatim. The exporter ' +
        'exempts fenced blocks only: processCitations (src/renderer/utils/export.ts) runs the citation regexes over every ' +
        'non-fenced line before the per-line whitespace pass, so the indented block keeps its four leading spaces while its ' +
        'marker is rewritten or removed like prose, as pinned by "should preserve line breaks and formatting in markdown ' +
        'structures" (src/renderer/utils/__tests__/export.test.ts). This case asserts the indentation only and leaves that ' +
        'marker unasserted; the exported files are attached for review.'
    }
  )
  const providerId = `regression-mp239-${Date.now()}`
  const topicName = app.resourceName('Nested code citations')
  const assistantName = app.resourceName('Nested code citations assistant')
  let assistantId: string | undefined
  // ExportService stamps Markdown filenames with a timestamp, so a reused directory would hold
  // several .md files on a rerun and break the single-file assertions below.
  const directories = {
    standardized: join(app.paths.evidence, 'MP-239-standardized'),
    excluded: join(app.paths.evidence, 'MP-239-excluded')
  }
  for (const directory of Object.values(directories)) {
    await rm(directory, { recursive: true, force: true })
    await mkdir(directory, { recursive: true })
  }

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
            name: 'Nested code citations mock',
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
          id: 'mp239-assistant',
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
          id: 'mp239-topic',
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

    // Only the provider reply is a fixture; the exporter and file writes are real.
    const prompt =
      'Show a numbered list with an indented Python code block under each item, a nested bullet list and an indented code block, and cite your sources.'
    await Promise.all([
      sendChatMarker(page, prompt, MARKER, false),
      (async () => {
        const request = await server.nextRequest()
        request.complete(REPLY)
      })()
    ])
    // The stored answer is the verbatim model text, so only the export may touch the citation markers or the layout.
    const stored = await readTopicMessages(page, topicId)
    expect(stored.map(({ role }) => role)).toEqual(['user', 'assistant'])
    const storedReply = (stored[1].data.parts ?? []).flatMap((part) => (part.type === 'text' ? [part.text] : []))
    expect(storedReply.join('\n\n'), 'the stored answer keeps the model text').toBe(REPLY)
    await attachScreenshot('MP-239 nested code rendered in chat')

    const openExportMenu = async (item: string) => {
      await topicRow.click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Export', exact: true }).hover()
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
    const expectLayout = (markdown: string, label: string) => {
      expect(markdown, `${label}: the topic title leads the document`).toContain(`# ${topicName}`)
      expect(markdown, `${label}: the prompt precedes the answer`).toContain(prompt)
      expect(markdown.indexOf(prompt), `${label}: the user turn comes first`).toBeLessThan(
        markdown.indexOf('MP239 answer starts')
      )
    }
    const expectNestedCodeKept = (markdown: string, label: string) => {
      // The whole list: both fences stay indented and verbatim, and the list continues after each closing fence.
      for (const literal of ['return items[7]', 'const value = values[8]']) {
        expect(markdown, `${label} keeps ${literal}`).toContain(literal)
      }
      // A fence pulled to column 0 or a fence whose [7]/[8] became a footnote means the block was processed as prose.
      for (const flattened of ['\n```python\n', '\n```typescript\n', '[^7]', '[^8]']) {
        expect(markdown, `${label} must not contain ${JSON.stringify(flattened)}`).not.toContain(flattened)
      }
      // A one-space indent would turn the child bullet into a sibling of its parent.
      expect(markdown, `${label} keeps the child bullet indented`).toContain('\n  - Child')
      expect(markdown, `${label} must not flatten the child bullet`).not.toContain('\n - Child')
      // The four-space indent is what keeps the block a code block instead of a paragraph.
      expect(markdown, `${label} keeps the indented code block indented`).toContain(`\n\n${INDENTED_CODE_PREFIX}`)
    }

    await test.step('Export as Markdown standardizes list-item citations and keeps code nested in list items verbatim', async () => {
      await openExportMenu('Export as Markdown')
      const markdown = await exportedMarkdown(directories.standardized, 'MP-239 standardized Markdown export')
      expectLayout(markdown, 'standardized export')
      expect(markdown, 'standardized export').toContain(STANDARDIZED_LIST)
      expect(markdown, 'standardized export').toContain(STANDARDIZED_BULLETS)
      expect(markdown, 'standardized export').toContain('MP239 answer starts [^1].')
      expect(markdown, 'standardized export').toContain('Final indented sample [^9]:')
      expect(markdown, 'standardized export').toContain('MP239 final marker [^10].')
      for (const prose of PROSE_MARKERS) {
        expect(markdown, `standardized export must not keep the prose marker ${prose}`).not.toContain(prose)
      }
      for (const fenced of FENCED_MARKERS) {
        expect(markdown, `standardized export keeps the fenced marker ${fenced}`).toContain(fenced)
      }
      expectNestedCodeKept(markdown, 'standardized export')
      await attachScreenshot('MP-239 standardized Markdown exported')
    })

    await test.step('Export as Markdown with excluded citations removes list-item citations and keeps code nested in list items verbatim', async () => {
      await page.evaluate(
        (markdownPath) =>
          window.api.preference.setMultiple({
            'data.export.markdown.path': markdownPath,
            'data.export.markdown.exclude_citations': true,
            'data.export.markdown.standardize_citations': false
          }),
        directories.excluded
      )
      await openExportMenu('Export as Markdown')
      const markdown = await exportedMarkdown(directories.excluded, 'MP-239 citation-free Markdown export')
      expectLayout(markdown, 'citation-free export')
      expect(markdown, 'citation-free export').toContain(CITATION_FREE_LIST)
      expect(markdown, 'citation-free export').toContain(CITATION_FREE_BULLETS)
      expect(markdown, 'citation-free export').toContain('MP239 answer starts .')
      expect(markdown, 'citation-free export').toContain('Final indented sample :')
      expect(markdown, 'citation-free export').toContain('MP239 final marker .')
      expect(markdown, 'citation-free export must not define footnotes').not.toContain('[^')
      for (const prose of PROSE_MARKERS) {
        expect(markdown, `citation-free export must not keep the prose marker ${prose}`).not.toContain(prose)
      }
      for (const fenced of FENCED_MARKERS) {
        expect(markdown, `citation-free export keeps the fenced marker ${fenced}`).toContain(fenced)
      }
      expectNestedCodeKept(markdown, 'citation-free export')
      await attachScreenshot('MP-239 citation-free Markdown exported')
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
