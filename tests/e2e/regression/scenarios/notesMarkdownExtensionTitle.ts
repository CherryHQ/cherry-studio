import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { AssistantSchema } from '@shared/data/types/assistant'
import { createUniqueModelId } from '@shared/data/types/model'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { test } from '../fixture'
import { selectSidebarApp, showConversationSidebar } from '../helpers/navigation'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'

/** en-US wording of `notes.target_name_exists`; the fixture pins the app language. */
const EXISTS_TOAST = 'A note or folder with this name already exists'
const DOUBLED_EXTENSION = /\.md\.md$/i

/**
 * MP-195 (PR #27133): a Notes title that already ends in `.md`/`.MD` reaches the disk with a single Markdown
 * extension — on rename and on the Save to Notes export of a topic — and the "already exists" check runs on the
 * stripped title, while a folder keeps its `.md` suffix and a repeated create still gets a safe name.
 */
export async function notesMarkdownExtensionTitle(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const directory = join(app.paths.evidence, 'MP-195')
  const notesDirectory = join(directory, 'notes')
  // Leftover notes from an earlier run would break the exact directory checks below.
  await rm(directory, { recursive: true, force: true })
  await mkdir(notesDirectory, { recursive: true })
  const existing = { name: 'daily-1224-existing', content: '# daily-1224-existing\n\nMP-195 original content.\n' }
  await writeFile(join(notesDirectory, `${existing.name}.md`), existing.content)
  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const original = await page.evaluate(async () => ({
    path: await window.api.preference.get('feature.notes.path'),
    view: await window.api.preference.get('feature.notes.default_view_mode'),
    edit: await window.api.preference.get('feature.notes.default_edit_mode')
  }))
  const server = await startMockChatServer()
  testInfo.annotations.push(
    {
      type: 'data-source',
      description:
        'The loopback mock provider only makes the topic exportable; no chat request is sent. Real Electron UI, ' +
        'the Notes and topic context menus, the file system IPC and the saved files themselves.'
    },
    {
      type: 'uncovered',
      description:
        'The other Save to Notes entry points (text selection, Translation, Agent sessions) share the same addNote ' +
        'path and are not driven here; the NotesService renderer unit tests cover that path with .md titles.'
    }
  )
  const providerId = `regression-mp195-${Date.now()}`
  // The topic name becomes the note title, so it has to end in `.md` itself; the case id keeps it unique.
  const topicName = 'MP-195 daily-1224-topic.md'
  const assistantName = app.resourceName('MP-195 export assistant')
  let assistantId: string | undefined

  try {
    await page.evaluate(async (path) => {
      await window.api.preference.setMultiple({
        'feature.notes.path': path,
        'feature.notes.default_view_mode': 'edit',
        'feature.notes.default_edit_mode': 'source'
      })
    }, notesDirectory)
    await page.reload()
    await selectSidebarApp(page, 'Notes')
    const navigation = page.locator('[data-ui~="notes.navigation"]')
    await expect(navigation).toBeVisible()
    const tree = navigation.getByRole('treeitem')
    // Notes hides the Markdown extension of files in the tree, so the row title is the displayed name.
    const row = (name: string) => tree.and(navigation.getByTitle(name, { exact: true }))
    const titledWithMarkdown = () => tree.and(navigation.getByTitle(/\.md$/))
    const editor = page.locator('[data-ui~="notes.editor"][data-file-edit]')
    const source = editor.locator('.cm-content')
    const entries = async () => (await readdir(notesDirectory)).sort()
    const isDirectory = (name: string) =>
      stat(join(notesDirectory, name)).then(
        (info) => info.isDirectory(),
        () => false
      )
    /** The editor follows the active file; its id is the absolute path with forward slashes. */
    const activeNote = () =>
      editor.getAttribute('data-note-id').then((id) => (id ?? '').replaceAll('\\', '/').split('/').pop())
    const rename = async (name: string, next: string) => {
      await row(name).click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Rename', exact: true }).click()
      const input = row(name).getByRole('textbox')
      await expect(input).toBeVisible()
      await input.fill(next)
      await input.press('Enter')
    }
    const typeBody = async (file: string, text: string) => {
      await source.fill(text)
      await expect(editor).toContainText(text)
      await expect.poll(() => readFile(join(notesDirectory, file), 'utf8')).toContain(text)
    }
    const body = 'MP-195 meeting body travels with the renamed file.'
    const firstUntitled = 'MP-195 first Untitled Note keeps its own content.'

    await test.step('1) A new note renamed to a .md title is saved as <name>.md and listed without the extension', async () => {
      await expect(row(existing.name)).toBeVisible()
      await navigation.getByRole('button', { name: 'Create a new note', exact: true }).click()
      await expect(row('Untitled Note')).toBeVisible()
      await rename('Untitled Note', 'daily-1224-meeting.md')
      await expect.poll(entries).toEqual(['daily-1224-existing.md', 'daily-1224-meeting.md'])
      await expect(row('daily-1224-meeting')).toBeVisible()
      await expect(row('daily-1224-meeting')).toHaveText('daily-1224-meeting')
      await expect(titledWithMarkdown()).toHaveCount(0)
      await expect.poll(activeNote).toBe('daily-1224-meeting.md')
      await attachScreenshot('MP-195 note titled with .md saved with a single extension')
    })

    await test.step('2) Renaming the note to another .md title keeps one extension, moves the content and drops the old file', async () => {
      await typeBody('daily-1224-meeting.md', body)
      await rename('daily-1224-meeting', 'daily-1224-retro.MD')
      await expect.poll(entries).toEqual(['daily-1224-existing.md', 'daily-1224-retro.md'])
      expect(await readFile(join(notesDirectory, 'daily-1224-retro.md'), 'utf8')).toContain(body)
      await expect(row('daily-1224-retro')).toBeVisible()
      await expect(row('daily-1224-meeting')).toHaveCount(0)
      await expect(titledWithMarkdown()).toHaveCount(0)
      await expect.poll(activeNote).toBe('daily-1224-retro.md')
      await expect(editor).toContainText(body)
      await attachScreenshot('MP-195 renamed note keeps a single extension and its content')
    })

    await test.step('3) A folder renamed to a .md name keeps its suffix', async () => {
      await navigation.getByRole('button', { name: 'New Folder', exact: true }).click()
      await expect.poll(() => isDirectory('New Folder')).toBe(true)
      await expect(row('New Folder')).toBeVisible()
      await rename('New Folder', 'daily-1224-folder.md')
      await expect.poll(() => isDirectory('daily-1224-folder.md')).toBe(true)
      expect(await isDirectory('New Folder')).toBe(false)
      expect(await isDirectory('daily-1224-folder')).toBe(false)
      await expect(row('daily-1224-folder.md')).toBeVisible()
      await expect(row('daily-1224-folder.md')).toHaveText('daily-1224-folder.md')
      await expect(row('daily-1224-folder')).toHaveCount(0)
      await expect(titledWithMarkdown()).toHaveText(['daily-1224-folder.md'])
      await expect.poll(entries).toEqual(['daily-1224-existing.md', 'daily-1224-folder.md', 'daily-1224-retro.md'])
      await attachScreenshot('MP-195 folder keeps its .md suffix')
    })

    await test.step('4) Renaming onto an existing note is rejected and overwrites nothing', async () => {
      await rename('daily-1224-retro', `${existing.name}.md`)
      await expect(
        page.locator('[aria-label="notifications"] [role="alert"]').filter({ hasText: EXISTS_TOAST })
      ).toBeVisible()
      await expect(row('daily-1224-retro').getByRole('textbox')).toHaveCount(0)
      await expect.poll(entries).toEqual(['daily-1224-existing.md', 'daily-1224-folder.md', 'daily-1224-retro.md'])
      expect(await readFile(join(notesDirectory, `${existing.name}.md`), 'utf8')).toBe(existing.content)
      expect(await readFile(join(notesDirectory, 'daily-1224-retro.md'), 'utf8')).toContain(body)
      await expect(row('daily-1224-retro')).toBeVisible()
      await expect(row(existing.name)).toBeVisible()
      await expect(row(`${existing.name}.md`)).toHaveCount(0)
      await expect.poll(activeNote).toBe('daily-1224-retro.md')
      await attachScreenshot('MP-195 rename onto an existing name rejected')
    })

    await test.step('5) Creating a note whose default name is taken gets a safe name and keeps the first note', async () => {
      await navigation.getByRole('button', { name: 'Create a new note', exact: true }).click()
      await expect.poll(activeNote).toBe('Untitled Note.md')
      await typeBody('Untitled Note.md', firstUntitled)
      await navigation.getByRole('button', { name: 'Create a new note', exact: true }).click()
      await expect.poll(activeNote).toBe('Untitled Note1.md')
      await expect
        .poll(entries)
        .toEqual([
          'Untitled Note.md',
          'Untitled Note1.md',
          'daily-1224-existing.md',
          'daily-1224-folder.md',
          'daily-1224-retro.md'
        ])
      expect(await readFile(join(notesDirectory, 'Untitled Note.md'), 'utf8')).toContain(firstUntitled)
      await expect(row('Untitled Note')).toBeVisible()
      await expect(row('Untitled Note1')).toBeVisible()
      await attachScreenshot('MP-195 second Untitled Note gets a safe name')
    })

    await test.step('6) Save to Notes on a topic named with .md creates <name>.md', async () => {
      const provider = await page.evaluate(
        ({ providerId, baseUrl }) =>
          window.api.dataApi.request({
            id: `${providerId}-create`,
            method: 'POST',
            path: '/providers',
            body: {
              providerId,
              name: 'MP195 notes export mock',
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
            id: 'mp195-assistant',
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
            id: 'mp195-topic',
            method: 'POST',
            path: '/topics',
            body: { name, assistantId }
          }),
        { name: topicName, assistantId }
      )
      expect(topic.status).toBe(201)

      await page.reload()
      await selectSidebarApp(page, 'Chat')
      const chat = page.locator('[data-ui~="chat.view"]:visible')
      await expect(chat).toBeVisible({ timeout: 30_000 })
      await showConversationSidebar(chat)
      const group = chat.locator('[data-ui~="chat.group-header"]').filter({ hasText: assistantName }).first()
      // The topic list is virtualized: the group row only exists once scrolled into the window.
      await revealVirtualized(page, chat.locator('[data-virtual-scrolling]').first(), group)
      await expect(group).toBeVisible()
      await group.hover()
      const expand = group.getByRole('button', { name: 'Expand', exact: true })
      if (await expand.isVisible().catch(() => false)) await expand.click()
      await chat.getByTestId('topic-list-row').filter({ hasText: topicName }).click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Save to Notes', exact: true }).click()
      await expect
        .poll(entries)
        .toEqual([
          'MP-195 daily-1224-topic.md',
          'Untitled Note.md',
          'Untitled Note1.md',
          'daily-1224-existing.md',
          'daily-1224-folder.md',
          'daily-1224-retro.md'
        ])
      expect(await readFile(join(notesDirectory, topicName), 'utf8')).toContain(`# ${topicName}`)
      await selectSidebarApp(page, 'Notes')
      await expect(row(topicName.slice(0, -'.md'.length))).toBeVisible()
      await expect(row(topicName)).toHaveCount(0)
      await expect(titledWithMarkdown()).toHaveText(['daily-1224-folder.md'])
      await attachScreenshot('MP-195 topic saved to Notes with a single extension')
      expect((await entries()).filter((name) => DOUBLED_EXTENSION.test(name))).toEqual([])
    })
  } finally {
    await server.close()
    if (page.isClosed()) page = await app.mainWindow()
    await page.evaluate(
      async ({ original, assistantId, providerId }) => {
        await window.api.preference.setMultiple({
          'feature.notes.path': original.path,
          'feature.notes.default_view_mode': original.view,
          'feature.notes.default_edit_mode': original.edit
        })
        if (assistantId) {
          const permanentlyDeletedAssistant = (await window.api.ipcApi.request('trash.assistant.delete_permanently', {
            assistantId,
            deleteTopics: true
          })) as IpcResult<{ deleted: boolean }>
          if (!permanentlyDeletedAssistant.ok || !permanentlyDeletedAssistant.data.deleted)
            throw new Error('cleanup left the case assistant in the trash')
        }
        await window.api.dataApi.request({ id: 'mp195-cleanup', method: 'DELETE', path: `/providers/${providerId}` })
      },
      { original, assistantId, providerId }
    )
  }
}
