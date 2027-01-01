import { randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { AgentEntitySchema, type AgentEntity } from '@shared/data/api/schemas/agents'
import type { KnowledgeItemListResponse } from '@shared/data/api/schemas/knowledges'
import {
  getKnowledgeItemDisplayTitle,
  type KnowledgeAddItemsResult,
  type KnowledgeBase,
  KnowledgeBaseSchema,
  type KnowledgeItem,
  type KnowledgeItemOf
} from '@shared/data/types/knowledge'
import { createUniqueModelId } from '@shared/data/types/model'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { startMockChatServer, type MockChatRequest } from '../../../helpers/http/mockChatServer'
import { startNewAgentTask } from '../helpers/agents'
import type { RegressionApp } from '../RegressionApp'

/** Pi defers the cherry-tools `kb_manage` tool: the model must load it through `tool_search` before it can call it. */
const KB_MANAGE_TOOL = 'mcp__cherry_tools__kb_manage'
const FOLDER_NAME = 'MP-233 Folder'
const FOREIGN_FOLDER_NAME = 'MP-233 Foreign Folder'
/** en-us labels; the regression fixture pins the English locale. */
const DESTINATIONS = en['agent.toolPermission.knowledge.destinations']
const ROOT = en['agent.toolPermission.knowledge.root']
const UNRESOLVED_NOT_FOUND = en['agent.toolPermission.knowledge.unresolvedNotFound']
const UNRESOLVED_WRONG_BASE = en['agent.toolPermission.knowledge.unresolvedWrongBase']
const UNRESOLVED = [UNRESOLVED_NOT_FOUND, UNRESOLVED_WRONG_BASE]
/** The tool result the runtime hands the model for a call the user denied. */
const REJECTED = /rejected \(it did not run\)/
const DENY = /^Deny/
const ALLOW = /^Allow/

type ChatMessage = { role?: string; content?: unknown; tool_call_id?: unknown }

function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((part) => (part && typeof part === 'object' && 'text' in part ? String(part.text) : '')).join('')
  }
  return JSON.stringify(content ?? '')
}

/** The last user message of a chat-completions request, whatever content shape the runtime sent. */
function lastUserText(request: MockChatRequest): string {
  const messages = request.body.messages as ChatMessage[]
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role === 'user') return contentText(message.content)
  }
  return ''
}

/** Names of the tools a request offers the model, in the OpenAI `tools` shape. */
function offeredTools(request: MockChatRequest): string[] {
  const { tools } = request.body
  if (!Array.isArray(tools)) return []
  return tools.flatMap((tool) => {
    if (!tool || typeof tool !== 'object') return []
    const { name, function: caller } = tool as { name?: unknown; function?: { name?: unknown } }
    const toolName = caller?.name ?? name
    return typeof toolName === 'string' ? [toolName] : []
  })
}

/** Tool results of a request by tool call id. */
function toolResults(request: MockChatRequest): Record<string, string> {
  const results: Record<string, string> = {}
  for (const message of request.body.messages as ChatMessage[]) {
    if (message?.role !== 'tool' || typeof message.tool_call_id !== 'string') continue
    results[message.tool_call_id] = contentText(message.content)
  }
  return results
}

const isDirectory = (item: KnowledgeItem): item is KnowledgeItemOf<'directory'> => item.type === 'directory'

/**
 * MP-233: the Agent tool-approval card for a knowledge-base write lists the effective destinations instead of raw
 * folder ids (PR #27411, #27718).
 *
 * A Pi Agent bound to a case knowledge base asks the loopback mock model to add notes. The model loads the deferred
 * cherry-tools `kb_manage` tool with `tool_search` and calls it; every call stops at the approval card, which shows a
 * "Knowledge base destinations" list with one entry per item in input order. A call without a folder is labelled as
 * the knowledge base root; a call whose folder belongs to the base shows that folder's title; a batch whose entries
 * inherit the batch folder, name a deleted folder and name a folder of another knowledge base shows the folder title
 * and the two distinct unresolved warnings. Deny reports the rejection to the model and writes nothing; Allow writes
 * the note under the folder the card listed.
 */
export async function agentKnowledgeWriteDestinations(
  app: RegressionApp,
  page: Page,
  testInfo: TestInfo
): Promise<void> {
  const server = await startMockChatServer()
  const stamp = Date.now()
  const providerId = `mp233-${stamp}`
  const agentName = app.resourceName('Knowledge Destinations Agent')
  const baseName = app.resourceName('Knowledge Destinations Base')
  const foreignBaseName = app.resourceName('Knowledge Destinations Foreign Base')
  const rootMarker = `MP233-ROOT-${stamp}`
  const rootReplyMarker = `MP233-ROOT-DENIED-${stamp}`
  const folderMarker = `MP233-FOLDER-${stamp}`
  const folderReplyMarker = `MP233-FOLDER-ALLOWED-${stamp}`
  const batchMarker = `MP233-BATCH-${stamp}`
  const batchReplyMarker = `MP233-BATCH-DENIED-${stamp}`
  const rootNoteTitle = `MP-233 Root Note ${stamp}`
  const folderNoteTitle = `MP-233 Folder Note ${stamp}`
  const batchNoteTitle = `MP-233 Batch Note ${stamp}`
  const deniedRootContent = `MP233-DENIED-ROOT ${stamp}`
  const allowedFolderContent = `MP233-ALLOWED-FOLDER ${stamp}`
  const deniedInheritedContent = `MP233-DENIED-INHERITED ${stamp}`
  const deniedMissingContent = `MP233-DENIED-MISSING ${stamp}`
  const deniedForeignContent = `MP233-DENIED-FOREIGN ${stamp}`
  const fixtureRoot = join(app.paths.fixtures, 'MP-233')
  const folderPath = join(fixtureRoot, FOLDER_NAME)
  const foreignFolderPath = join(fixtureRoot, FOREIGN_FOLDER_NAME)
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push(
    {
      type: 'data-source',
      description:
        'Loopback mock chat server scripts the model turns (tool_search, the kb_manage add calls, the replies); ' +
        'real Electron UI, Pi runtime, cherry-tools MCP server, knowledge-base Data API and two case knowledge bases ' +
        'with folder fixtures on disk; model request inspection.'
    },
    {
      type: 'coverage-note',
      description:
        'The card lists destinations only: the product does not render the knowledge base name (the folder is ' +
        'resolved from groupId within baseId, which is what the "does not belong to this knowledge base" warning ' +
        'checks). The base identity is asserted through that warning and through where the allowed note lands.'
    },
    {
      type: 'uncovered',
      description:
        `The "${en['common.loading']}" state resolves within one local SQLite read and cannot be observed ` +
        'deterministically in the running app; only the resolved entries are asserted.'
    },
    {
      type: 'uncovered',
      description:
        'Only action "add" of type "note" is exercised (single and batch forms). The destination list depends on ' +
        'groupId alone, so file and url sources, delete, refresh and create are not repeated here.'
    },
    {
      type: 'uncovered',
      description:
        'The Claude Agent runtime (wire name mcp__cherry-tools__kb_manage and its own permission prompt) is not ' +
        'exercised; the case runs the Pi runtime. The real model decision to call kb_manage is scripted.'
    }
  )
  const view = page.locator('[data-ui~="agent.view"]:visible').first()
  const composerSlot = view.locator('[data-ui~="chat.composer"]').filter({ visible: true })
  const composer = composerSlot.locator('[data-ui~="part:composer-input"] [contenteditable="true"]').first()
  const send = composerSlot.getByRole('button', { name: 'Send', exact: true })
  const preview = view.getByTestId('permission-preview')
  const destinations = preview.getByRole('list', { name: DESTINATIONS, exact: true })
  const entries = destinations.getByRole('listitem')
  /** Waits for the chat request whose last user message carries `marker`; other requests stay unanswered. */
  const requestFor = async (marker: string, timeoutMs: number): Promise<MockChatRequest> => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error(`Timed out waiting for the chat request carrying "${marker}"`)
      const request = await server.nextRequest(remaining)
      if (lastUserText(request).includes(marker)) return request
    }
  }
  /** Sends `text` in the current conversation and returns its first model request. */
  const sendAndWaitFor = async (text: string, marker: string): Promise<MockChatRequest> => {
    await composer.fill(text)
    await send.click()
    return requestFor(marker, 120_000)
  }
  /** Returns `request` once the model can call `kb_manage`, loading the deferred tool with `tool_search` if needed. */
  const withKnowledgeToolOffered = async (
    request: MockChatRequest,
    step: string,
    marker: string
  ): Promise<MockChatRequest> => {
    if (offeredTools(request).includes(KB_MANAGE_TOOL)) return request
    expect(offeredTools(request), 'The runtime must offer tool discovery').toContain('tool_search')
    const searchId = `mp233-search-${step}`
    request.completeToolCall({ id: searchId, name: 'tool_search', arguments: { query: KB_MANAGE_TOOL, limit: 1 } })
    const next = await requestFor(marker, 60_000)
    expect(toolResults(next)[searchId], 'tool_search must surface the knowledge-management tool').toContain(
      KB_MANAGE_TOOL
    )
    expect(offeredTools(next), 'tool_search must load the knowledge-management tool for the next call').toContain(
      KB_MANAGE_TOOL
    )
    return next
  }
  const listItems = async (baseId: string): Promise<KnowledgeItem[]> => {
    const response = await page.evaluate(
      (baseId) =>
        window.api.dataApi.request({
          id: 'mp233-items',
          method: 'GET',
          path: `/knowledge-bases/${baseId}/items`,
          params: { limit: 100 }
        }),
      baseId
    )
    expect(response.status, 'The case knowledge base must be readable').toBe(200)
    return (response.data as KnowledgeItemListResponse).items
  }
  /** Content of every note stored in the base, directly under `groupId` when given. */
  const noteContents = async (baseId: string, groupId?: string): Promise<string[]> => {
    const response = await page.evaluate(
      ({ baseId, params }) =>
        window.api.dataApi.request({
          id: 'mp233-notes',
          method: 'GET',
          path: `/knowledge-bases/${baseId}/items`,
          params
        }),
      { baseId, params: groupId === undefined ? { limit: 100 } : { limit: 100, groupId } }
    )
    expect(response.status, 'The case knowledge base must be readable').toBe(200)
    return (response.data as KnowledgeItemListResponse).items.flatMap((item) =>
      item.type === 'note' ? [item.data.content] : []
    )
  }
  /**
   * Creates a base holding one folder that points at `source`, and waits until the folder's on-disk name is pinned
   * (the card lists that name).
   */
  const createBaseWithFolder = async (name: string, source: string, folderName: string) => {
    const created = (await page.evaluate(
      (name) => window.api.ipcApi.request('knowledge.create_base', { base: { name } }),
      name
    )) as IpcResult<KnowledgeBase>
    if (!created.ok) throw new Error(`Cannot create knowledge base "${name}": ${created.error.message}`)
    const base = KnowledgeBaseSchema.parse(created.data)
    expect(base.name, 'The base is created under its case name').toBe(name)
    const added = (await page.evaluate(
      ({ baseId, source }) =>
        window.api.ipcApi.request('knowledge.add_items', {
          baseId,
          items: [{ type: 'directory', data: { source } }]
        }),
      { baseId: base.id, source }
    )) as IpcResult<KnowledgeAddItemsResult>
    if (!added.ok) throw new Error(`Cannot add the folder to "${name}": ${added.error.message}`)
    expect(added.data.status).toBe('added')
    await expect
      .poll(
        async () => {
          const folders = (await listItems(base.id)).filter(isDirectory)
          return folders.length === 1 ? (folders[0]?.data.relativePath ?? '') : ''
        },
        { timeout: 120_000, message: 'The folder must be registered once and pinned to its on-disk name' }
      )
      .toBe(folderName)
    const folder = (await listItems(base.id)).filter(isDirectory)[0]
    if (!folder) throw new Error(`Folder of "${name}" is missing`)
    return { base, folder }
  }
  /** Asserts the approval card of the pending `kb_manage` call and returns the request that follows the decision. */
  const decide = async (
    request: MockChatRequest,
    call: { id: string; arguments: Record<string, unknown> },
    expectedEntries: string[],
    decision: RegExp,
    evidenceName: string
  ): Promise<MockChatRequest> => {
    request.completeToolCall({ id: call.id, name: KB_MANAGE_TOOL, arguments: call.arguments })
    await expect(preview, 'kb_manage always stops at the approval card').toBeVisible({ timeout: 120_000 })
    await expect(preview.getByText(DESTINATIONS, { exact: true })).toBeVisible()
    await expect(entries).toHaveText(expectedEntries)
    const warningIcons = await entries.locator('svg.lucide-triangle-alert').count()
    expect(warningIcons, 'Only unresolved destinations carry a warning icon').toBe(
      expectedEntries.filter((entry) => UNRESOLVED.includes(entry)).length
    )
    await screenshot(`MP-233 ${evidenceName}`)
    await view.getByRole('button', { name: decision }).click()
    await expect(preview, 'The card closes once the decision is sent').toBeHidden()
    const next = await requestFor(lastUserText(request), 60_000)
    await testInfo.attach(`MP-233 ${evidenceName} model request`, {
      body: JSON.stringify(
        {
          kbManageArguments: call.arguments,
          listedDestations: expectedEntries,
          offeredTools: offeredTools(next),
          kbManageResult: toolResults(next)[call.id]
        },
        null,
        2
      ),
      contentType: 'application/json'
    })
    return next
  }
  let agentId: string | undefined
  const baseIds: string[] = []
  const previousNaming = await page.evaluate(() => window.api.preference.get('topic.naming.enabled'))
  try {
    // A naming request would carry the user's text to the mock server outside the scripted turns.
    await page.evaluate(() => window.api.preference.set('topic.naming.enabled', false))
    // A directory without an indexable file is dropped by the folder scan, so each fixture folder gets a note.
    for (const folder of [folderPath, foreignFolderPath]) {
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'note.md'), `# MP-233\n\nSource directory: ${JSON.stringify(folder)}\n`)
    }
    const { base, folder } = await createBaseWithFolder(baseName, folderPath, FOLDER_NAME)
    baseIds.push(base.id)
    const { base: foreignBase, folder: foreignFolder } = await createBaseWithFolder(
      foreignBaseName,
      foreignFolderPath,
      FOREIGN_FOLDER_NAME
    )
    baseIds.push(foreignBase.id)
    expect(foreignFolder.baseId).not.toBe(base.id)
    const folderTitle = folder.data.relativePath || getKnowledgeItemDisplayTitle(folder)
    expect(folderTitle, 'The card lists the folder by its pinned on-disk name').toBe(FOLDER_NAME)
    const missingGroupId = randomUUID()

    const seeded = await page.evaluate(
      async ({ providerId, baseUrl, modelId }) => {
        const provider = await window.api.dataApi.request({
          id: 'mp233-provider',
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'MP233 mock',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
          }
        })
        const enabled = await window.api.dataApi.request({
          id: 'mp233-enable',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        })
        const model = await window.api.dataApi.request({
          id: 'mp233-model',
          method: 'POST',
          path: '/models',
          body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
        })
        return [provider.status, enabled.status, model.status]
      },
      { providerId, baseUrl: server.baseUrl, modelId: server.modelId }
    )
    expect(seeded).toEqual([201, 200, 201])
    // The cherry-tools server exposes the knowledge tools only when the Agent's knowledge scope is non-empty.
    const created = (await page.evaluate(
      ({ name, model, knowledgeBaseIds }) =>
        window.api.ipcApi.request('ai.agent.create', {
          name,
          model,
          type: 'pi-durable',
          knowledgeBaseIds,
          configuration: { permission_mode: 'default' }
        }),
      { name: agentName, model: createUniqueModelId(providerId, server.modelId), knowledgeBaseIds: [base.id] }
    )) as IpcResult<AgentEntity>
    if (!created.ok) throw new Error(`Cannot create the case Agent: ${created.error.message}`)
    agentId = AgentEntitySchema.parse(created.data).id
    await page.reload()
    await startNewAgentTask(page, agentName)

    // Step 1: a note for the base root is labelled "Knowledge base root"; Deny writes nothing.
    let request = await sendAndWaitFor(
      `Add the note "${rootNoteTitle}" to the root of my knowledge base (${rootMarker}).`,
      rootMarker
    )
    expect(offeredTools(request), 'MCP tools stay undiscovered until the model searches for them').not.toContain(
      KB_MANAGE_TOOL
    )
    request = await withKnowledgeToolOffered(request, 'root', rootMarker)
    request = await decide(
      request,
      {
        id: 'mp233-root',
        arguments: { action: 'add', baseId: base.id, type: 'note', title: rootNoteTitle, content: deniedRootContent }
      },
      [ROOT],
      DENY,
      'approval card labels the knowledge base root'
    )
    expect(toolResults(request)['mp233-root'], 'Deny must report the rejection to the model').toMatch(REJECTED)
    request.complete(`I did not add the note (${rootReplyMarker}).`)
    await expect(view.getByText(rootReplyMarker)).toBeVisible({ timeout: 60_000 })
    expect(await noteContents(base.id)).not.toContain(deniedRootContent)

    // Step 2: a note for the folder of this base shows the folder title; Allow writes the note under it.
    request = await sendAndWaitFor(
      `Add the note "${folderNoteTitle}" to the "${FOLDER_NAME}" folder of my knowledge base (${folderMarker}).`,
      folderMarker
    )
    request = await withKnowledgeToolOffered(request, 'folder', folderMarker)
    request = await decide(
      request,
      {
        id: 'mp233-folder',
        arguments: {
          action: 'add',
          baseId: base.id,
          type: 'note',
          title: folderNoteTitle,
          content: allowedFolderContent,
          groupId: folder.id
        }
      },
      [folderTitle],
      ALLOW,
      'approval card names the destination folder'
    )
    expect(toolResults(request)['mp233-folder'], 'Allow must run the tool').toContain('"added"')
    request.complete(`Added the note to the folder (${folderReplyMarker}).`)
    await expect(view.getByText(folderReplyMarker)).toBeVisible({ timeout: 60_000 })
    expect(await noteContents(base.id, folder.id), 'The allowed note lands under the listed folder').toContain(
      allowedFolderContent
    )
    expect(await noteContents(base.id), 'Only the allowed note exists in the base').toEqual([allowedFolderContent])

    // Step 3: a batch inherits the batch folder; a deleted folder and a folder of another base are explained.
    request = await sendAndWaitFor(
      `Add the note "${batchNoteTitle}" three times: to the "${FOLDER_NAME}" folder, to a folder I deleted, and ` +
        `to a folder of my other knowledge base (${batchMarker}).`,
      batchMarker
    )
    request = await withKnowledgeToolOffered(request, 'batch', batchMarker)
    request = await decide(
      request,
      {
        id: 'mp233-batch',
        arguments: {
          action: 'add',
          baseId: base.id,
          groupId: folder.id,
          items: [
            { type: 'note', title: batchNoteTitle, content: deniedInheritedContent },
            { type: 'note', title: batchNoteTitle, content: deniedMissingContent, groupId: missingGroupId },
            { type: 'note', title: batchNoteTitle, content: deniedForeignContent, groupId: foreignFolder.id }
          ]
        }
      },
      [folderTitle, UNRESOLVED_NOT_FOUND, UNRESOLVED_WRONG_BASE],
      DENY,
      'approval card explains unresolved destinations'
    )
    expect(toolResults(request)['mp233-batch'], 'Deny must report the rejection to the model').toMatch(REJECTED)
    request.complete(`I did not add any of the three notes (${batchReplyMarker}).`)
    await expect(view.getByText(batchReplyMarker)).toBeVisible({ timeout: 60_000 })
    const notesAfterDenials = await noteContents(base.id)
    for (const content of [deniedInheritedContent, deniedMissingContent, deniedForeignContent]) {
      expect(notesAfterDenials, 'A denied batch must not write any of its notes').not.toContain(content)
    }
    expect(await noteContents(foreignBase.id), 'A denied batch must not touch the other knowledge base').toEqual([])
  } finally {
    const cleanupErrors: string[] = []
    try {
      cleanupErrors.push(
        ...(await page
          .evaluate(
            async ({ agentId, agentName, providerId, baseIds }) => {
              const errors: string[] = []
              const failure = (result: Extract<IpcResult<unknown>, { ok: false }>) =>
                `${result.error.code}: ${result.error.message}`
              if (agentId) {
                const sessions = await window.api.dataApi.request({
                  id: 'mp233-cleanup-sessions',
                  method: 'GET',
                  path: '/agent-sessions',
                  params: { limit: 200 }
                })
                if (sessions.status !== 200) errors.push(`Cannot list case sessions for cleanup (${sessions.status})`)
                const ownedSessions = (
                  (sessions.data as { items: Array<{ agentId: string; id: string }> } | undefined)?.items ?? []
                ).filter((session) => session.agentId === agentId)
                // A turn the mock model never answered holds the session: the purge drains it only after the stream is aborted.
                for (const session of ownedSessions) {
                  const stopped = (await window.api.ipcApi.request('ai.stream.abort', {
                    topicId: `agent-session:${session.id}`
                  })) as IpcResult<void>
                  if (!stopped.ok) errors.push(`Cannot stop case session ${session.id} (${failure(stopped)})`)
                }
                const deleted = (await window.api.ipcApi.request('ai.agent.delete_permanently', {
                  agentId,
                  deleteSessions: true
                })) as IpcResult<{ deleted: boolean }>
                if (!deleted.ok) errors.push(`Cannot delete case agent (${failure(deleted)})`)
                else if (!deleted.data.deleted) errors.push('Case agent was not active, so the purge removed nothing')
              }
              for (const baseId of baseIds) {
                const deleted = (await window.api.ipcApi.request('knowledge.delete_base', {
                  baseId
                })) as IpcResult<void>
                if (!deleted.ok) errors.push(`Cannot delete case knowledge base ${baseId} (${failure(deleted)})`)
              }
              const provider = await window.api.dataApi.request({
                id: 'mp233-delete-provider',
                method: 'DELETE',
                path: `/providers/${providerId}`
              })
              if (provider.status !== 204 && provider.status !== 404)
                errors.push(`Cannot delete case provider (${provider.status})`)
              const agents = await window.api.dataApi.request({
                id: 'mp233-verify-agents',
                method: 'GET',
                path: '/agents',
                params: { limit: 500 }
              })
              if (
                agents.status !== 200 ||
                ((agents.data as { items: Array<{ name: string }> } | undefined)?.items ?? []).some(
                  (agent) => agent.name === agentName
                )
              )
                errors.push('Cleanup left the case agent active')
              return errors
            },
            { agentId, agentName, providerId, baseIds }
          )
          .catch((error: unknown) => [String(error)]))
      )
    } finally {
      try {
        await page.evaluate((enabled) => window.api.preference.set('topic.naming.enabled', enabled), previousNaming)
      } catch (error) {
        cleanupErrors.push(`Cannot restore topic naming preference: ${String(error)}`)
      }
      await server.close()
      await rm(fixtureRoot, { recursive: true, force: true }).catch((error: unknown) => {
        cleanupErrors.push(`Cannot remove the folder fixtures: ${String(error)}`)
      })
    }
    expect.soft(cleanupErrors, 'Case cleanup must leave no resources or preferences behind').toEqual([])
  }
}
