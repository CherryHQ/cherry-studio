import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import { AgentEntitySchema } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AgentEntity } from '@shared/data/types/agent'
import type { IpcResult } from '@shared/ipc/errors/IpcError'
import type { OutputFor } from '@shared/ipc/types'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { isPathInside } from '../../../../scripts/e2e/regression/paths'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer, type MockChatRequest } from '../../../helpers/http/mockChatServer'
import { createAgent, selectAgent, startNewAgentTask } from '../helpers/agents'
import type { RegressionApp } from '../RegressionApp'

/** Pi defers the agent-memory `memory` tool: the model must load it through `tool_search` before it can call it. */
const MEMORY_TOOL = 'mcp__agent_memory__memory'
/** Terms only the memory tool's metadata contains, so discovery ranks it first. */
const MEMORY_SEARCH_QUERY = 'persistent memory FACT.md JOURNAL.jsonl'
/** The project name the Agent is told to remember; new sessions must get it from the memory files, never the prompt. */
const PROJECT = 'QA-DEMO'
const JOURNAL_READONLY =
  'The event log is appended by the Agent and is read-only here; it cannot be replaced from the app.'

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

/** Text of the `system` messages, where the runtime delivers the identity snapshot from the memory files. */
function systemText(request: MockChatRequest): string {
  return (request.body.messages as ChatMessage[])
    .filter((message) => message?.role === 'system')
    .map((message) => contentText(message.content))
    .join('\n')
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

/** The `<facts>` block of the identity snapshot, as the runtime delivers it from `memory/FACT.md`. */
const FACTS_SNAPSHOT = /<agent_identity>[\s\S]*<facts>[\s\S]*QA-DEMO[\s\S]*<\/facts>[\s\S]*<\/agent_identity>/

/**
 * MP-57: Agent memory written through the built-in Memory tool.
 *
 * The Memory page of the Agent configuration lists the four memory files. A new session asks the Pi Agent
 * to remember the project name; the loopback mock model plays the Agent: it loads the deferred memory tool
 * with `tool_search`, rewrites FACT.md and appends a journal entry with it, then confirms. Refresh on the
 * Memory page and the files on disk show that content. Another new session asks for the project name: its
 * model request carries the identity snapshot with the fact and none of the earlier conversation, the
 * right-pane context panel lists the memory files and their share of the window, and after the memory tool
 * is turned off a further new session can no longer load it.
 */
export async function agentMemoryRecall(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const server = await startMockChatServer()
  const stamp = Date.now()
  const providerId = `mp57-${stamp}`
  const agentName = app.resourceName('Memory Recall Agent')
  const rememberMarker = `MP57-REMEMBER-${stamp}`
  const rememberReplyMarker = `MP57-REMEMBERED-${stamp}`
  const recallMarker = `MP57-RECALL-${stamp}`
  const recallReplyMarker = `MP57-RECALLED-${stamp}`
  const disabledMarker = `MP57-DISABLED-${stamp}`
  const disabledReplyMarker = `MP57-DISABLED-REPLY-${stamp}`
  const factContent = `# Durable knowledge\n\n- The user's project is named ${PROJECT}.\n`
  const journalText = `The user asked to remember that their project is named ${PROJECT}.`
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push(
    {
      type: 'data-source',
      description:
        'Loopback mock chat server scripts the model turns (tool_search, the agent-memory update and append calls, ' +
        'the replies); real Electron UI, Pi runtime, agent-memory MCP server, memory files under Data/Agents, ' +
        'model request inspection and the context usage report.'
    },
    {
      type: 'uncovered',
      description:
        'Step 2 and step 4 wording: the mock model calls the memory tool and answers from the script, so a real ' +
        'model deciding to persist the fact, or recalling it in its own words, is not exercised. What is verified: ' +
        'the tool calls reach the agent-memory server, the files change, and the identity snapshot with the fact is ' +
        'delivered to the model in a session that never saw the first conversation.'
    },
    {
      type: 'uncovered',
      description:
        "Step 6 entry point: the Pi runtime's Built-in tools page lists Pi's native tools only; the 「记忆」 switch " +
        'exists for the Claude Agent runtime alone. The opt-out it writes (disabledTools: ' +
        `"${MEMORY_TOOL}") was applied through the agent configuration API instead, and the new session was ` +
        "checked for the tool's absence after tool_search."
    },
    {
      type: 'uncovered',
      description:
        'Step 6 expectation "新会话不再带上记忆内容": turning the Memory tool off unmounts the agent-memory server ' +
        'and its instructions; by design (docs/dev/references/ai/agent-prompt-layers.md) it does not remove the ' +
        "SOUL/USER/FACT identity snapshot from the prompt. Only the tool's absence is asserted; whether the fact " +
        'was still injected is recorded in the attached "model request after disabling" evidence.'
    }
  )
  const view = page.locator('[data-ui~="agent.view"]:visible').first()
  const composerSlot = view.locator('[data-ui~="chat.composer"]').filter({ visible: true })
  const composer = composerSlot.locator('[data-ui~="part:composer-input"] [contenteditable="true"]').first()
  const send = composerSlot.getByRole('button', { name: 'Send', exact: true })
  const messages = view.locator('[data-ui~="chat.message"]:visible')
  const dialogNamed = (name: string) => page.getByRole('dialog', { name, exact: true })
  /** Opens the Agent edit dialog from its list group, as a user does. */
  const openAgentEditor = async (name: string): Promise<Locator> => {
    const entry = view
      .locator('div[class~="group/resource-list-group"]')
      .filter({ has: page.getByRole('button', { name, exact: true }) })
    await expect(entry).toHaveCount(1)
    await entry.getByRole('button', { name, exact: true }).hover()
    const more = entry.getByRole('button', { name: 'More', exact: true })
    await expect(more).toBeVisible()
    await more.click()
    await page.getByRole('menuitem', { name: 'Edit Agent', exact: true }).click()
    const dialog = dialogNamed('Edit Agent')
    await expect(dialog).toBeVisible()
    return dialog
  }
  const openMemoryFrom = async (settings: Locator): Promise<Locator> => {
    await settings
      .getByRole('region', { name: 'Advanced', exact: true })
      .getByRole('button', { name: 'Memory', exact: true })
      .click()
    const memory = dialogNamed('Memory')
    await expect(memory.getByRole('region', { name: 'Agent Memory', exact: true })).toBeVisible()
    return memory
  }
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
  let agentId: string | undefined
  const previousNaming = await page.evaluate(() => window.api.preference.get('topic.naming.enabled'))
  try {
    // A naming request would carry the user's text to the mock server outside the scripted turns.
    await page.evaluate(() => window.api.preference.set('topic.naming.enabled', false))
    const seeded = await page.evaluate(
      async ({ providerId, baseUrl, modelId }) => {
        const provider = await window.api.dataApi.request({
          id: 'mp57-provider',
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'MP57 mock',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
          }
        })
        const enabled = await window.api.dataApi.request({
          id: 'mp57-enable',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        })
        const model = await window.api.dataApi.request({
          id: 'mp57-model',
          method: 'POST',
          path: '/models',
          body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
        })
        return [provider.status, enabled.status, model.status]
      },
      { providerId, baseUrl: server.baseUrl, modelId: server.modelId }
    )
    expect(seeded).toEqual([201, 200, 201])
    await createAgent(page, {
      name: agentName,
      runtime: 'Pi',
      model: server.modelId,
      providerId,
      permission: 'Full Access'
    })
    const agent = await page.evaluate(async (name) => {
      const agents = await window.api.dataApi.request({
        id: 'mp57-agents',
        method: 'GET',
        path: '/agents',
        params: { limit: 500 }
      })
      if (agents.status !== 200) throw new Error('Cannot list the case Agent')
      const found = (agents.data as { items: AgentEntity[] }).items.find((item) => item.name === name)
      if (!found) throw new Error(`Case Agent is missing: ${name}`)
      const info = (await window.api.ipcApi.request('app.get_info')) as IpcResult<OutputFor<'app.get_info'>>
      if (!info.ok) throw new Error(info.error.message)
      return { id: found.id, appDataPath: info.data.appDataPath }
    }, agentName)
    expect(isPathInside(app.paths.profiles, agent.appDataPath)).toBe(true)
    agentId = agent.id
    const memoryDir = join(agent.appDataPath, 'Data', 'Agents', agent.id, 'memory')

    // Step 1: the Memory page lists the four memory files; nothing is remembered yet.
    await selectAgent(page, agentName)
    const settings = await openAgentEditor(agentName)
    const memory = await openMemoryFrom(settings)
    const list = memory.getByRole('region', { name: 'Agent Memory', exact: true })
    for (const name of [/^Persona$/, /^User profile$/, /^Durable knowledge$/, /^Event log/]) {
      await expect(list.getByRole('button', { name })).toBeVisible()
    }
    for (const [button, title] of [
      [/^Durable knowledge$/, 'Durable knowledge'],
      [/^Event log/, 'Event log']
    ] as const) {
      await list.getByRole('button', { name: button }).click()
      const file = dialogNamed(title)
      await expect(file).toContainText('File not found.')
      await file.getByRole('button', { name: 'Back', exact: true }).click()
      await expect(memory).toBeVisible()
    }
    await memory.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(settings).toBeVisible()
    await settings.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(settings).toBeHidden()

    // Step 2: a new session is told to remember the project name; the mock model stores it with the memory tool.
    await startNewAgentTask(page, agentName)
    await expect(messages).toHaveCount(0)
    let request = await sendAndWaitFor(`请记住：我的项目叫 ${PROJECT}（${rememberMarker}）。`, rememberMarker)
    expect(offeredTools(request), 'The runtime must offer tool discovery').toContain('tool_search')
    expect(offeredTools(request), 'MCP tools stay undiscovered until the model searches for them').not.toContain(
      MEMORY_TOOL
    )
    request.completeToolCall({
      id: 'mp57-search',
      name: 'tool_search',
      arguments: { query: MEMORY_SEARCH_QUERY, limit: 1 }
    })
    request = await requestFor(rememberMarker, 60_000)
    expect(toolResults(request)['mp57-search'], 'tool_search must surface the memory tool').toContain(MEMORY_TOOL)
    expect(offeredTools(request), 'tool_search must load the memory tool for the next call').toContain(MEMORY_TOOL)

    // Load the Memory snapshot before allowing the model to change it.
    const memoryAfter = await openMemoryFrom(await openAgentEditor(agentName))
    const listAfter = memoryAfter.getByRole('region', { name: 'Agent Memory', exact: true })
    const factButton = listAfter.getByRole('button', { name: /^Durable knowledge$/ })
    const factPage = dialogNamed('Durable knowledge')
    await expect(factButton).toBeEnabled()

    request.completeToolCall({
      id: 'mp57-update',
      name: MEMORY_TOOL,
      arguments: { action: 'update', content: factContent }
    })
    request = await requestFor(rememberMarker, 60_000)
    expect(toolResults(request)['mp57-update']).toContain('Memory updated.')
    request.completeToolCall({
      id: 'mp57-append',
      name: MEMORY_TOOL,
      arguments: { action: 'append', text: journalText, tags: ['project'] }
    })
    request = await requestFor(rememberMarker, 60_000)
    expect(toolResults(request)['mp57-append']).toMatch(/^Journal entry added at /)
    request.complete(`记住了：你的项目叫 ${PROJECT}（${rememberReplyMarker}）。`)

    // Step 3: the conversation content is in the memory files, on disk and on the refreshed Memory page.
    expect(await readFile(join(memoryDir, 'FACT.md'), 'utf8')).toBe(factContent)
    const [journalLine] = (await readFile(join(memoryDir, 'JOURNAL.jsonl'), 'utf8')).trim().split('\n')
    expect(JSON.parse(journalLine!)).toMatchObject({ ts: expect.any(String), tags: ['project'], text: journalText })
    await factButton.click()
    await expect(factPage, 'the open Memory snapshot still predates the tool write').toContainText('File not found.')
    await factPage.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(memoryAfter).toBeVisible()
    await listAfter.getByRole('button', { name: 'Refresh', exact: true }).click()
    await factButton.click()
    await expect(factPage).toContainText(`The user's project is named ${PROJECT}.`)
    await screenshot('MP-57 Memory page shows the fact written by the Agent')
    await factPage.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(memoryAfter).toBeVisible()
    await listAfter.getByRole('button', { name: 'Event log: Read-only', exact: true }).click()
    const journalPage = dialogNamed('Event log')
    await expect(journalPage).toContainText(journalText)
    await expect(journalPage.getByText(JOURNAL_READONLY, { exact: true })).toBeVisible()
    await journalPage.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(journalPage).toBeHidden()
    await expect(view.getByText(rememberReplyMarker)).toBeVisible({ timeout: 60_000 })
    await screenshot('MP-57 reply after the memory tool wrote FACT.md and the journal')

    // Step 4: a new session gets the project name from the memory files, not from the earlier conversation.
    await startNewAgentTask(page, agentName)
    await expect(messages).toHaveCount(0)
    request = await sendAndWaitFor(`我的项目叫什么？只回答项目名（${recallMarker}）。`, recallMarker)
    expect(systemText(request), 'The identity snapshot from the memory files must reach the model').toMatch(
      FACTS_SNAPSHOT
    )
    expect(
      JSON.stringify(request.body.messages),
      'A new session must not carry the earlier conversation'
    ).not.toContain(rememberMarker)
    request.complete(`你的项目叫 ${PROJECT}（${recallReplyMarker}）。`)
    await expect(view.getByText(recallReplyMarker)).toBeVisible({ timeout: 60_000 })

    // Step 5: the right-pane context panel lists the memory files and their share of the context window.
    const overviewToggle = page.getByRole('button', { name: 'Overview', exact: true })
    const overview = dialogNamed('Overview')
    await overviewToggle.click()
    const context = overview.getByRole('region', { name: 'Context', exact: true })
    await expect(context).toBeVisible({ timeout: 60_000 })
    const contextToggle = context.getByRole('button', { name: 'Context', exact: true })
    if ((await contextToggle.getAttribute('aria-expanded')) !== 'true') await contextToggle.click()
    const memoryRow = context
      .getByRole('table', { name: 'Context usage', exact: true })
      .getByRole('row')
      .filter({ has: page.getByRole('rowheader', { name: 'Memory files', exact: true }) })
    await expect(memoryRow).toBeVisible()
    await expect(memoryRow.getByRole('cell').first()).toHaveText(/[\d,.]+[KMB]?/)
    await expect(memoryRow.getByRole('cell').last()).toHaveText(/[\d,.]+%/)
    await context.getByRole('button', { name: /^Memory files/ }).click()
    const memoryFiles = context.getByRole('list', { name: 'Memory files', exact: true })
    await expect(memoryFiles.getByRole('listitem').filter({ hasText: 'FACT.md' })).toBeVisible()
    await expect(memoryFiles.getByRole('listitem').filter({ hasText: 'SOUL.md' })).toBeVisible()
    await screenshot('MP-57 context panel lists the memory files')
    await overviewToggle.click()
    await expect(overview).toBeHidden()

    // Step 6: with the memory tool turned off, a new session can no longer load it.
    const patched = await page.evaluate(
      ({ agentId, tool }) =>
        window.api.dataApi.request({
          id: 'mp57-disable-memory',
          method: 'PATCH',
          path: `/agents/${agentId}`,
          body: { disabledTools: [tool] }
        }),
      { agentId, tool: MEMORY_TOOL }
    )
    expect(patched.status).toBe(200)
    expect(AgentEntitySchema.parse(patched.data).disabledTools).toEqual([MEMORY_TOOL])
    await startNewAgentTask(page, agentName)
    await expect(messages).toHaveCount(0)
    request = await sendAndWaitFor(`我的项目叫什么？只回答项目名（${disabledMarker}）。`, disabledMarker)
    expect(offeredTools(request)).toContain('tool_search')
    expect(offeredTools(request)).not.toContain(MEMORY_TOOL)
    request.completeToolCall({
      id: 'mp57-search-disabled',
      name: 'tool_search',
      arguments: { query: MEMORY_SEARCH_QUERY, limit: 8 }
    })
    request = await requestFor(disabledMarker, 60_000)
    const results = toolResults(request)
    expect('mp57-search-disabled' in results, 'tool_search returned no result while enumerating deferred tools').toBe(
      true
    )
    const searchResult = results['mp57-search-disabled']
    expect(
      searchResult.trim(),
      'tool_search must enumerate deferred tools successfully without an error diagnostic'
    ).toMatch(/^(No matching tools found\.$|Loaded \d+ tools?\. They are available from your next call:\n)/)
    expect(offeredTools(request), 'A disabled memory tool must not be loadable').not.toContain(MEMORY_TOOL)
    expect(searchResult, 'tool_search must not offer the disabled memory tool').not.toContain(MEMORY_TOOL)
    await testInfo.attach('MP-57 model request after disabling the memory tool', {
      body: JSON.stringify(
        {
          offeredTools: offeredTools(request),
          toolSearchResult: searchResult,
          identitySnapshotKept: FACTS_SNAPSHOT.test(systemText(request))
        },
        null,
        2
      ),
      contentType: 'application/json'
    })
    request.complete(`(${disabledReplyMarker})`)
    await expect(view.getByText(disabledReplyMarker)).toBeVisible({ timeout: 60_000 })
  } finally {
    const cleanupErrors: string[] = []
    try {
      cleanupErrors.push(
        ...(await page
          .evaluate(
            async ({ agentId, agentName, providerId }) => {
              const errors: string[] = []
              const failure = (result: Extract<IpcResult<unknown>, { ok: false }>) =>
                `${result.error.code}: ${result.error.message}`
              if (agentId) {
                const sessions = await window.api.dataApi.request({
                  id: 'mp57-cleanup-sessions',
                  method: 'GET',
                  path: '/agent-sessions',
                  params: { limit: 200 }
                })
                if (sessions.status !== 200) errors.push(`Cannot list case sessions for cleanup (${sessions.status})`)
                const ownedSessions = (
                  (sessions.data as { items: AgentSessionEntity[] } | undefined)?.items ?? []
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
              const provider = await window.api.dataApi.request({
                id: 'mp57-delete-provider',
                method: 'DELETE',
                path: `/providers/${providerId}`
              })
              if (provider.status !== 204 && provider.status !== 404)
                errors.push(`Cannot delete case provider (${provider.status})`)
              const agents = await window.api.dataApi.request({
                id: 'mp57-verify-agents',
                method: 'GET',
                path: '/agents',
                params: { limit: 500 }
              })
              if (
                agents.status !== 200 ||
                ((agents.data as { items: AgentEntity[] } | undefined)?.items ?? []).some(
                  (agent) => agent.name === agentName
                )
              )
                errors.push('Cleanup left the case agent active')
              return errors
            },
            { agentId, agentName, providerId }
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
    }
    expect.soft(cleanupErrors, 'Case cleanup must leave no resources or preferences behind').toEqual([])
  }
}
