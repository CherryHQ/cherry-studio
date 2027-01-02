import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { AssistantSchema } from '@shared/data/types/assistant'
import {
  type BranchMessagesResponse,
  type CherryMessagePart,
  type Message,
  MessageSchema
} from '@shared/data/types/message'
import { TopicSchema } from '@shared/data/types/topic'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { test } from '../fixture'
import { selectSidebarApp } from '../helpers/navigation'
import type { RegressionApp } from '../RegressionApp'

interface Source {
  title: string
  url: string
}

// Both answers cite their own source as [1]; the export must keep the two footnotes apart.
const NORTH: Source = { title: 'North Harbor bulletin', url: 'https://example.org/north' }
const SOUTH: Source = { title: 'South Harbor bulletin', url: 'https://example.org/south' }
const NORTH_PROMPT = 'MP240 north prompt: summarize the north bulletin.'
const SOUTH_PROMPT = 'MP240 south prompt: summarize the south bulletin.'
const NORTH_ANSWER = 'MP240 north answer cites its bulletin [1]. MP240 north final marker.'
const SOUTH_ANSWER = 'MP240 south answer cites its bulletin [1]. MP240 south final marker.'
// messagesToMarkdown prefixes labels with the 1-based position among all exported messages (user turns
// included) as soon as the topic holds more than one message, so the first cited answer is scoped too.
const NORTH_LABEL = '2-1'
const SOUTH_LABEL = '4-1'
const NORTH_MESSAGE = 1
const SOUTH_MESSAGE = 3

const FOOTNOTE_DEFINITION = /^\[\^([^\]]+)\]: /gm

/** Provider-native web search shape: the plain [1] in the answer resolves through the source-url part. */
const citedAnswer = (text: string, { title, url }: Source): CherryMessagePart[] => [
  { type: 'source-url', sourceId: 'citation-0', url, title },
  { type: 'text', text }
]

const textOf = (message: Message) =>
  (message.data.parts ?? []).flatMap((part) => (part.type === 'text' ? [part.text] : []))
const headingOf = (role: 'user' | 'assistant') => (role === 'user' ? '## 🧑‍💻 User' : '## 🤖 Assistant')

export async function markdownExportFootnoteScopes(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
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
    standardizeCitations: await window.api.preference.get('data.export.markdown.standardize_citations'),
    messageExportMenu: await window.api.preference.get('data.export.menus.markdown')
  }))
  const topicName = app.resourceName('Markdown footnote scopes')
  const assistantName = app.resourceName('Markdown footnote scopes assistant')
  let assistantId: string | undefined
  // ExportService stamps Markdown filenames with a timestamp, so a reused directory would hold
  // several .md files on a rerun and break the single-file assertions below.
  const directories = {
    topic: join(app.paths.evidence, 'MP-240-topic'),
    single: join(app.paths.evidence, 'MP-240-single')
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
          'data.export.markdown.standardize_citations': true,
          'data.export.menus.markdown': true
        }),
      directories.topic
    )
    testInfo.annotations.push({
      type: 'data-source',
      description:
        'Two cited answers persisted through DataApi with provider-native source-url parts (the loopback ' +
        'mock chat reply cannot carry citation metadata); real renderer, export service, IPC and file writes. ' +
        'Does not validate external model quality.'
    })
    const assistant = await page.evaluate(
      (name) =>
        window.api.dataApi.request({ id: 'mp240-assistant', method: 'POST', path: '/assistants', body: { name } }),
      assistantName
    )
    expect(assistant.status).toBe(201)
    assistantId = AssistantSchema.parse(assistant.data).id
    const topic = await page.evaluate(
      ({ name, assistantId }) =>
        window.api.dataApi.request({
          id: 'mp240-topic',
          method: 'POST',
          path: '/topics',
          body: { name, assistantId }
        }),
      { name: topicName, assistantId }
    )
    expect(topic.status).toBe(201)
    const topicId = TopicSchema.parse(topic.data).id

    const turns: { role: 'user' | 'assistant'; parts: CherryMessagePart[] }[] = [
      { role: 'user', parts: [{ type: 'text', text: NORTH_PROMPT }] },
      { role: 'assistant', parts: citedAnswer(NORTH_ANSWER, NORTH) },
      { role: 'user', parts: [{ type: 'text', text: SOUTH_PROMPT }] },
      { role: 'assistant', parts: citedAnswer(SOUTH_ANSWER, SOUTH) }
    ]
    const messageIds: string[] = []
    for (const [index, turn] of turns.entries()) {
      // The typed AI SDK part union overflows Playwright's argument serialization, so the body travels as JSON.
      const body = JSON.stringify({
        role: turn.role,
        data: { parts: turn.parts },
        status: 'success',
        ...(messageIds.at(-1) ? { parentId: messageIds.at(-1) } : {})
      })
      const message = await page.evaluate(
        ({ topicId, id, body }) =>
          window.api.dataApi.request({
            id,
            method: 'POST',
            path: `/topics/${topicId}/messages`,
            body: JSON.parse(body)
          }),
        { topicId, id: `mp240-message-${index}`, body }
      )
      expect(message.status).toBe(201)
      messageIds.push(MessageSchema.parse(message.data).id)
    }

    const readMessages = async () => {
      const response = await page.evaluate(
        (topicId) =>
          window.api.dataApi.request({
            id: 'mp240-read',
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
    // The exported order is the stored path order; it fixes the prefix each answer receives.
    const stored = await readMessages()
    expect(stored.map(({ id, role }) => ({ id, role }))).toEqual(
      messageIds.map((id, index) => ({ id, role: turns[index].role }))
    )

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
    const message = (index: number) => chat.locator(`[data-ui~="chat.message"][data-message-id="${messageIds[index]}"]`)
    // Each answer renders its own [1] badge from its source-url part before anything is exported.
    for (const [index, source] of [
      [NORTH_MESSAGE, NORTH],
      [SOUTH_MESSAGE, SOUTH]
    ] as const) {
      const badge = message(index).locator(`a[href="${source.url}"] sup[data-citation]`)
      await expect(badge).toHaveCount(1)
      await expect(badge).toHaveText('1')
    }
    await attachScreenshot('MP-240 both answers show their own citation badge')

    const exportedMarkdown = async (directory: string, label: string) => {
      const mdFiles = async () => (await readdir(directory)).filter((name) => name.endsWith('.md'))
      await expect.poll(async () => (await mdFiles()).length, { message: `${label}: one Markdown file` }).toBe(1)
      const path = join(directory, (await mdFiles())[0])
      const markdown = (await readFile(path, 'utf8')).replace(/\r\n/g, '\n')
      await testInfo.attach(label, { path, contentType: 'text/markdown' })
      return markdown
    }
    const definitions = (markdown: string) => [...markdown.matchAll(FOOTNOTE_DEFINITION)].map(([, label]) => label)
    const cited = (answer: string, label: string) => answer.replace('[1]', `[^${label}]`)

    await test.step('Export as Markdown scopes the footnotes of each answer to its message', async () => {
      await topicRow.click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Export', exact: true }).hover()
      await page.getByRole('menuitem', { name: 'Export as Markdown', exact: true }).click()
      const markdown = await exportedMarkdown(directories.topic, 'MP-240 topic Markdown export')
      // The topic title leads the document and the first message follows it directly: the export joins the
      // messages with a '---' line, so a separator only appears between two messages.
      const title = `# ${topicName}\n`
      expect(markdown.startsWith(title), 'the topic title leads the document').toBe(true)
      const blocks = markdown
        .slice(title.length)
        .split(/^---$/m)
        .map((block) => block.trim())
      // One block per exported message in conversation order, each opened by its role heading.
      expect(blocks).toHaveLength(turns.length)
      expect(blocks.map((block) => block.split('\n')[0])).toEqual(turns.map(({ role }) => headingOf(role)))
      expect(blocks[0]).toContain(NORTH_PROMPT)
      expect(blocks[2]).toContain(SOUTH_PROMPT)
      expect(blocks[NORTH_MESSAGE]).toContain(cited(NORTH_ANSWER, NORTH_LABEL))
      expect(blocks[SOUTH_MESSAGE]).toContain(cited(SOUTH_ANSWER, SOUTH_LABEL))
      // Reference and definition share the message-scoped label, and each answer keeps its own source.
      expect(blocks[NORTH_MESSAGE]).toContain(`[^${NORTH_LABEL}]: [${NORTH.title}](${NORTH.url})`)
      expect(blocks[SOUTH_MESSAGE]).toContain(`[^${SOUTH_LABEL}]: [${SOUTH.title}](${SOUTH.url})`)
      expect(blocks[NORTH_MESSAGE]).not.toContain(`[^${SOUTH_LABEL}`)
      expect(blocks[SOUTH_MESSAGE]).not.toContain(`[^${NORTH_LABEL}`)
      expect(blocks[NORTH_MESSAGE]).not.toContain(SOUTH.title)
      expect(blocks[SOUTH_MESSAGE]).not.toContain(NORTH.title)
      // Both answers cite [1]: an unprefixed [^1] reference or definition would let one override the other.
      expect(markdown).not.toMatch(/\[\^\d+\]/)
      expect(markdown).not.toContain('[cite:')
      expect(definitions(markdown)).toEqual([NORTH_LABEL, SOUTH_LABEL])
      // The export never rewrites the stored answers.
      const after = await readMessages()
      expect(textOf(after[NORTH_MESSAGE])).toEqual([NORTH_ANSWER])
      expect(textOf(after[SOUTH_MESSAGE])).toEqual([SOUTH_ANSWER])
      await attachScreenshot('MP-240 topic Markdown exported')
    })

    await test.step('Export as Markdown on a single answer keeps the unprefixed footnote label', async () => {
      await page.evaluate(
        (markdownPath) => window.api.preference.set('data.export.markdown.path', markdownPath),
        directories.single
      )
      await message(NORTH_MESSAGE).hover()
      await message(NORTH_MESSAGE).getByRole('button', { name: 'More actions', exact: true }).click()
      await page.getByRole('menuitem', { name: 'Export', exact: true }).hover()
      await page.getByRole('menuitem', { name: 'Export as Markdown', exact: true }).click()
      const markdown = await exportedMarkdown(directories.single, 'MP-240 single-answer Markdown export')
      expect(markdown).toContain(cited(NORTH_ANSWER, '1'))
      expect(markdown).toContain(`[^1]: [${NORTH.title}](${NORTH.url})`)
      expect(markdown).not.toMatch(/\[\^\d+-\d+\]/)
      expect(markdown).not.toContain(SOUTH.title)
      expect(definitions(markdown)).toEqual(['1'])
      await attachScreenshot('MP-240 single-answer Markdown exported')
    })
  } finally {
    await page.evaluate(
      async ({ assistantId, preferences }) => {
        await window.api.preference.setMultiple({
          'topic.naming.enabled': preferences.namingEnabled,
          'menu.presentation_mode': preferences.menuMode,
          'data.export.markdown.path': preferences.markdownPath,
          'data.export.markdown.exclude_citations': preferences.excludeCitations,
          'data.export.markdown.standardize_citations': preferences.standardizeCitations,
          'data.export.menus.markdown': preferences.messageExportMenu
        })
        if (assistantId) {
          const permanentlyDeletedAssistant = (await window.api.ipcApi.request('trash.assistant.delete_permanently', {
            assistantId,
            deleteTopics: true
          })) as IpcResult<{ deleted: boolean }>
          if (!permanentlyDeletedAssistant.ok || !permanentlyDeletedAssistant.data.deleted)
            throw new Error('cleanup left the case assistant in the trash')
        }
      },
      { assistantId, preferences }
    )
  }
}
