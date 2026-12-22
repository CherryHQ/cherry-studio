import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'

import { expect, type Page, type TestInfo } from '@playwright/test'

import type { KnowledgeBaseListResponse } from '@shared/data/api/schemas/knowledges'
import type { AgentEntity } from '@shared/data/types/agent'
import { KnowledgeBaseSchema, KnowledgeItemSchema } from '@shared/data/types/knowledge'
import { createUniqueModelId } from '@shared/data/types/model'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { selectAgentWorkspace, startNewAgentTask } from '../helpers/agents'
import { dismissOnboarding, selectSidebarApp } from '../helpers/navigation'
import type { RegressionApp } from '../RegressionApp'

interface OpenAIToolDef {
  type?: string
  function?: { name?: string }
  name?: string
}

interface OpenAIMessage {
  role: string
  content?: unknown
  tool_calls?: Array<{ id: string; function?: { name?: string; arguments?: string } }>
}

interface OpenAIRequest {
  messages: OpenAIMessage[]
  tools?: OpenAIToolDef[]
  stream?: boolean
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === 'object' && 'text' in part ? String(part.text ?? '') : ''))
      .join('\n')
  }
  return ''
}

function findToolName(tools: OpenAIToolDef[] | undefined, suffix: string): string | undefined {
  for (const tool of tools ?? []) {
    const name = tool.function?.name ?? tool.name
    if (name && (name === suffix || name.endsWith(`__${suffix}`) || name.endsWith(`_${suffix}`))) return name
  }
  return undefined
}

function extractBaseId(text: string): string | undefined {
  const jsonMatch = text.match(/"baseId"\s*:\s*"([^"]+)"/)
  if (jsonMatch?.[1]) return jsonMatch[1]
  const plainMatch = text.match(/\bbaseId[:=]\s*([a-zA-Z0-9_-]+)/)
  return plainMatch?.[1]
}

export async function agentKnowledgeManage(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }

  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback mock OpenAI model scripting kb_manage/kb_search calls; real Pi runtime, cherry-tools MCP server, approval UI, BM25 knowledge indexing, and app restart.'
  })

  const suffix = Date.now()
  const docsDir = testInfo.outputPath(`mp157-docs-${suffix}`)
  await mkdir(docsDir, { recursive: true })
  const file1 = join(docsDir, 'alpha.txt')
  const file2 = join(docsDir, 'beta.md')
  const file3 = join(docsDir, 'gamma.txt')
  await writeFile(file1, 'MP157_ALPHA_TOKEN_7391: Alpha orbital telemetry handbook for keyword retrieval.\n')
  await writeFile(file2, '# Beta Checklist\nMP157_BETA_TOKEN_8422: Beta launch verification steps.\n')
  await writeFile(file3, 'MP157_GAMMA_TOKEN_9513: Gamma recovery protocol and fallback notes.\n')

  const kbName = `QA-KB-Agent-${suffix}`
  const deniedKbName = `QA-KB-Denied-${suffix}`
  const providerId = `mp157-provider-${suffix}`
  const modelId = 'mp157-chat'
  const agentName = app.resourceName(`KB Manage Agent ${suffix}`)

  // Seed one bound KB so the custom Pi agent starts with a restricted knowledge scope,
  // exercising sessionCreatedBaseIds elevation when kb_manage creates a new base.
  const seedCreated = (await page.evaluate(
    (name) => window.api.ipcApi.request('knowledge.create_base', { base: { name } }),
    app.resourceName(`MP157 Seed ${suffix}`)
  )) as IpcResult<unknown>
  expect(seedCreated.ok, JSON.stringify(seedCreated)).toBe(true)
  if (!seedCreated.ok) throw new Error('Seed knowledge base creation failed')
  const seedBase = KnowledgeBaseSchema.parse(seedCreated.data)

  let createdBaseId: string | undefined
  let addToolResult = ''
  let searchToolResult = ''
  let mixedToolResult = ''
  let requestCounter = 0

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString()) as OpenAIRequest
    requestCounter += 1

    const messages = body.messages ?? []
    const lastUserIndex = messages.findLastIndex((m) => m.role === 'user')
    const lastUserText = lastUserIndex >= 0 ? messageText(messages[lastUserIndex]?.content) : ''
    const turnMessages = lastUserIndex >= 0 ? messages.slice(lastUserIndex + 1) : []
    const toolResults = turnMessages.filter((m) => m.role === 'tool').map((m) => messageText(m.content))
    const kbManageTool = findToolName(body.tools, 'kb_manage')
    const kbSearchTool = findToolName(body.tools, 'kb_search')
    const toolSearchTool = findToolName(body.tools, 'tool_search')

    const toolCall = (name: string, args: Record<string, unknown>) => ({
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: `mp157-call-${requestCounter}`,
          type: 'function',
          function: { name, arguments: JSON.stringify(args) }
        }
      ]
    })

    const reply = (content: string) => ({ role: 'assistant', content })

    let message: Record<string, unknown> = reply('MP157_FALLBACK')
    let finishReason: 'stop' | 'tool_calls' = 'stop'

    const hasCalled = (suffixName: string) =>
      turnMessages.some(
        (m) =>
          m.role === 'assistant' &&
          (m.tool_calls ?? []).some((tc) => {
            const n = tc.function?.name ?? ''
            return n === suffixName || n.endsWith(`__${suffixName}`) || n.endsWith(`_${suffixName}`)
          })
      )

    if (lastUserText.includes('MP157_CREATE')) {
      if (hasCalled('kb_manage') && toolResults.length > 0) {
        const lastResult = toolResults[toolResults.length - 1] ?? ''
        createdBaseId = extractBaseId(lastResult) ?? createdBaseId
        message = reply(`MP157_CREATE_DONE:${createdBaseId ?? 'unknown'}`)
      } else if (!kbManageTool && toolSearchTool) {
        message = toolCall(toolSearchTool, { query: 'kb_manage' })
        finishReason = 'tool_calls'
      } else {
        message = toolCall(kbManageTool ?? 'kb_manage', { action: 'create', name: kbName })
        finishReason = 'tool_calls'
      }
    } else if (lastUserText.includes('MP157_BATCH_ADD')) {
      if (hasCalled('kb_manage') && toolResults.length > 0) {
        addToolResult = toolResults[toolResults.length - 1] ?? ''
        message = reply('MP157_ADD_DONE')
      } else if (!kbManageTool && toolSearchTool) {
        message = toolCall(toolSearchTool, { query: 'kb_manage' })
        finishReason = 'tool_calls'
      } else {
        message = toolCall(kbManageTool ?? 'kb_manage', {
          action: 'add',
          baseId: createdBaseId,
          items: [
            { type: 'file', path: file1 },
            { type: 'file', path: file2 },
            { type: 'file', path: file3 }
          ]
        })
        finishReason = 'tool_calls'
      }
    } else if (lastUserText.includes('MP157_SEARCH')) {
      if (hasCalled('kb_search') && toolResults.length > 0) {
        searchToolResult = toolResults[toolResults.length - 1] ?? ''
        message = reply('MP157_SEARCH_DONE')
      } else if (!kbSearchTool && toolSearchTool) {
        message = toolCall(toolSearchTool, { query: 'kb_search' })
        finishReason = 'tool_calls'
      } else {
        message = toolCall(kbSearchTool ?? 'kb_search', {
          query: 'MP157_ALPHA_TOKEN_7391',
          baseIds: createdBaseId ? [createdBaseId] : []
        })
        finishReason = 'tool_calls'
      }
    } else if (lastUserText.includes('MP157_MIXED_ERROR')) {
      if (hasCalled('kb_manage') && toolResults.length > 0) {
        mixedToolResult = toolResults[toolResults.length - 1] ?? ''
        message = reply('MP157_MIXED_DONE')
      } else if (!kbManageTool && toolSearchTool) {
        message = toolCall(toolSearchTool, { query: 'kb_manage' })
        finishReason = 'tool_calls'
      } else {
        message = toolCall(kbManageTool ?? 'kb_manage', {
          action: 'add',
          baseId: createdBaseId,
          type: 'file',
          path: file1,
          items: [{ type: 'file', path: file2 }]
        })
        finishReason = 'tool_calls'
      }
    } else if (lastUserText.includes('MP157_DENY')) {
      if (hasCalled('kb_manage') && toolResults.length > 0) {
        message = reply('MP157_DENY_DONE')
      } else if (!kbManageTool && toolSearchTool) {
        message = toolCall(toolSearchTool, { query: 'kb_manage' })
        finishReason = 'tool_calls'
      } else {
        message = toolCall(kbManageTool ?? 'kb_manage', { action: 'create', name: deniedKbName })
        finishReason = 'tool_calls'
      }
    }

    if (body.stream !== false) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      res.flushHeaders()
      const chunk = (choices: unknown[], usage?: Record<string, number>) => {
        res.write(
          `data: ${JSON.stringify({
            id: `mp157-${requestCounter}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: modelId,
            choices,
            ...(usage ? { usage } : {})
          })}\n\n`
        )
      }
      chunk([{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }])
      const toolCalls = message.tool_calls as OpenAIMessage['tool_calls']
      if (toolCalls && toolCalls.length > 0) {
        chunk([
          {
            index: 0,
            delta: {
              tool_calls: toolCalls.map((call, index) => ({
                index,
                id: call.id,
                type: 'function',
                function: { name: call.function?.name ?? '', arguments: call.function?.arguments ?? '{}' }
              }))
            },
            finish_reason: null
          }
        ])
      }
      if (typeof message.content === 'string' && message.content.length > 0) {
        chunk([{ index: 0, delta: { content: message.content }, finish_reason: null }])
      }
      chunk([{ index: 0, delta: {}, finish_reason: finishReason }])
      chunk([], { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 })
      res.end('data: [DONE]\n\n')
      return
    }

    if (body.stream === false) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          id: `mp157-${requestCounter}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: modelId,
          choices: [{ index: 0, message, finish_reason: finishReason }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
        })
      )
    }
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Mock model server did not bind')

  let agentId: string | undefined

  try {
    // Register the loopback provider through the same DataApi DTOs the renderer uses. POST /providers
    // is a strict schema (providerId / endpointConfigs / apiKeys) and never creates model rows, so the
    // model must be added separately before an Agent can bind it (agents.model references user_model.id).
    const providerCreated = await page.evaluate(
      ({ providerId, baseUrl }) =>
        window.api.dataApi.request({
          id: 'mp157-provider',
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'MP157 Mock Provider',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mp157-key', key: 'mp157-key', isEnabled: true }]
          }
        }),
      { providerId, baseUrl: `http://127.0.0.1:${address.port}/v1` }
    )
    expect(providerCreated.status, JSON.stringify(providerCreated.data)).toBe(201)

    const providerEnabled = await page.evaluate(
      (id) =>
        window.api.dataApi.request({
          id: 'mp157-provider-enable',
          method: 'PATCH',
          path: `/providers/${id}`,
          body: { isEnabled: true }
        }),
      providerId
    )
    expect(providerEnabled.status, JSON.stringify(providerEnabled.data)).toBe(200)

    const modelCreated = await page.evaluate(
      ({ providerId, modelId }) =>
        window.api.dataApi.request({
          id: 'mp157-model',
          method: 'POST',
          path: '/models',
          body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
        }),
      { providerId, modelId }
    )
    expect(modelCreated.status, JSON.stringify(modelCreated.data)).toBe(201)

    // Create custom Pi agent with Ask Before Acting and bound to seedBase
    const createdAgent = (await page.evaluate((input) => window.api.ipcApi.request('ai.agent.create', input), {
      name: agentName,
      type: 'pi-durable' as const,
      model: createUniqueModelId(providerId, modelId),
      configuration: { permission_mode: 'default' as const },
      knowledgeBaseIds: [seedBase.id]
    })) as IpcResult<AgentEntity>
    expect(createdAgent.ok, JSON.stringify(createdAgent)).toBe(true)
    if (!createdAgent.ok) throw new Error('Agent creation failed')
    agentId = createdAgent.data.id

    await page.reload()
    await startNewAgentTask(page, agentName)
    await page.evaluate(({ path, name }) => window.api.ipcApi.request('ai.agent.workspace.register', { path, name }), {
      path: app.paths.workspace,
      name: app.workspaceName
    })
    await selectAgentWorkspace(app, page)

    const view = page.locator('[data-ui~="agent.view"]:visible').first()
    const composer = view.locator('[data-ui~="chat.composer"] [contenteditable="true"]').first()
    const preview = view.getByTestId('permission-preview')
    const pause = view.getByRole('button', { name: 'Pause', exact: true })

    const sendTurn = async (prompt: string) => {
      await composer.fill(prompt)
      await view.getByRole('button', { name: 'Send', exact: true }).click()
    }

    // Step 1-2: Create knowledge base via kb_manage (requires approval)
    await sendTurn(`MP157_CREATE: Create knowledge base ${kbName}`)
    await expect(preview).toBeVisible({ timeout: 90_000 })
    await screenshot('MP-157 create awaiting approval')
    await view.getByRole('button', { name: /^Allow/ }).click()
    await expect(preview).toBeHidden()
    await expect(pause).toBeHidden({ timeout: 90_000 })
    await expect.poll(() => createdBaseId, { timeout: 30_000 }).toBeTruthy()

    // Step 3: Verify newly created KB in Knowledge page (0 items, no embedding model / BM25 only)
    const createdBaseRecord = await page.evaluate(
      (baseId) =>
        window.api.dataApi.request({ id: 'mp157-get-base', method: 'GET', path: `/knowledge-bases/${baseId}` }),
      createdBaseId!
    )
    expect(createdBaseRecord.status).toBe(200)
    const parsedBase = KnowledgeBaseSchema.parse(createdBaseRecord.data)
    expect(parsedBase.name).toBe(kbName)
    expect(parsedBase.embeddingModelId).toBeNull()

    const initialItemsRes = await page.evaluate(
      (baseId) =>
        window.api.dataApi.request({
          id: 'mp157-initial-items',
          method: 'GET',
          path: `/knowledge-bases/${baseId}/items`
        }),
      createdBaseId!
    )
    expect(initialItemsRes.status).toBe(200)
    expect(initialItemsRes.data).toMatchObject({ items: [], total: 0 })

    await selectSidebarApp(page, 'Knowledge Base')
    await expect(page.getByText(kbName, { exact: true }).first()).toBeVisible({ timeout: 30_000 })
    await screenshot('MP-157 new kb visible in knowledge page')

    // Step 4: Return to Agent session and batch-add 3 files via kb_manage action=add + items
    await selectSidebarApp(page, 'Work')
    await expect(view).toBeVisible({ timeout: 30_000 })
    await sendTurn(`MP157_BATCH_ADD: Add ${file1}, ${file2}, ${file3}`)
    await expect(preview).toBeVisible({ timeout: 90_000 })
    await screenshot('MP-157 batch add awaiting approval')
    await view.getByRole('button', { name: /^Allow/ }).click()
    await expect(preview).toBeHidden()
    await expect(pause).toBeHidden({ timeout: 90_000 })
    expect(addToolResult).toBeTruthy()

    // Wait for all 3 file items to finish processing in the new KB
    await expect
      .poll(
        async () => {
          const res = await page.evaluate(
            (baseId) =>
              window.api.dataApi.request({
                id: 'mp157-poll-items',
                method: 'GET',
                path: `/knowledge-bases/${baseId}/items`
              }),
            createdBaseId!
          )
          const rawItems = (res.data as { items?: unknown[] } | null)?.items
          if (res.status !== 200 || !Array.isArray(rawItems)) return { count: 0, done: false }
          const items = rawItems.map((raw) => KnowledgeItemSchema.parse(raw))
          return {
            count: items.length,
            done: items.length === 3 && items.every((item) => item.type === 'file' && item.status === 'completed')
          }
        },
        { timeout: 90_000 }
      )
      .toEqual({ count: 3, done: true })

    // Step 5: Search newly added content in the same session via kb_search (BM25 + session scope elevation)
    await sendTurn('MP157_SEARCH: Search for MP157_ALPHA_TOKEN_7391')
    await expect(pause).toBeHidden({ timeout: 90_000 })
    await expect.poll(() => searchToolResult, { timeout: 30_000 }).toContain('MP157_ALPHA_TOKEN_7391')
    await screenshot('MP-157 search hit in same session')

    // Step 6a: Mixed items + top-level type/path rejected with clear guidance
    await sendTurn('MP157_MIXED_ERROR: Mix items and top-level type/path')
    await expect(preview).toBeVisible({ timeout: 90_000 })
    await view.getByRole('button', { name: /^Allow/ }).click()
    await expect(preview).toBeHidden()
    await expect(pause).toBeHidden({ timeout: 90_000 })
    expect(mixedToolResult.toLowerCase()).toContain('items')
    expect(mixedToolResult.toLowerCase()).toContain('not both')

    // Step 6b: Deny approval on kb_manage -> no new KB created, existing 3 items intact
    await sendTurn(`MP157_DENY: Create ${deniedKbName}`)
    await expect(preview).toBeVisible({ timeout: 90_000 })
    await screenshot('MP-157 deny awaiting decision')
    await view.getByRole('button', { name: /^Deny/ }).click()
    await expect(preview).toBeHidden()
    await expect(pause).toBeHidden({ timeout: 90_000 })

    const allBasesBeforeRestart = await page.evaluate(() =>
      window.api.dataApi.request({ id: 'mp157-list-bases', method: 'GET', path: '/knowledge-bases' })
    )
    expect(allBasesBeforeRestart.status).toBe(200)
    // The list endpoint returns KnowledgeBaseListItem (base fields + itemCount), which is wider
    // than the strict KnowledgeBase schema, so read the names the list contract exposes.
    const listedBases = (allBasesBeforeRestart.data as KnowledgeBaseListResponse).items
    expect(Array.isArray(listedBases)).toBe(true)
    const namesBeforeRestart = listedBases.map((base) => base.name)
    expect(namesBeforeRestart).toContain(kbName)
    expect(namesBeforeRestart).not.toContain(deniedKbName)

    // Step 7: Full restart and verify KB and 3 sources persist
    page = await app.restart('authenticated')
    await dismissOnboarding(page)
    await selectSidebarApp(page, 'Knowledge Base')
    await expect(page.getByText(kbName, { exact: true }).first()).toBeVisible({ timeout: 30_000 })

    const afterRestartBase = await page.evaluate(
      (baseId) =>
        window.api.dataApi.request({
          id: 'mp157-after-restart-base',
          method: 'GET',
          path: `/knowledge-bases/${baseId}`
        }),
      createdBaseId!
    )
    expect(afterRestartBase.status).toBe(200)
    const persistedBase = KnowledgeBaseSchema.parse(afterRestartBase.data)
    expect(persistedBase.name).toBe(kbName)

    const afterRestartItems = await page.evaluate(
      (baseId) =>
        window.api.dataApi.request({
          id: 'mp157-after-restart-items',
          method: 'GET',
          path: `/knowledge-bases/${baseId}/items`
        }),
      createdBaseId!
    )
    expect(afterRestartItems.status).toBe(200)
    const persistedItems = ((afterRestartItems.data as { items?: unknown[] } | null)?.items ?? []).map((raw) =>
      KnowledgeItemSchema.parse(raw)
    )
    expect(persistedItems).toHaveLength(3)
    expect(persistedItems.every((item) => item.type === 'file')).toBe(true)
    await screenshot('MP-157 persisted after restart')
  } finally {
    server.close()
    await page.evaluate(
      async ({ providerId, agentId, seedId, createdId }) => {
        try {
          if (agentId) {
            const deleted = (await window.api.ipcApi.request('ai.agent.delete_permanently', {
              agentId,
              deleteSessions: true
            })) as IpcResult<{ deleted: boolean }>
            if (!deleted.ok || !deleted.data.deleted) {
              throw new Error(`MP-157 failed to delete agent ${agentId}: ${JSON.stringify(deleted)}`)
            }
          }
        } finally {
          if (createdId) {
            await window.api.ipcApi.request('knowledge.delete_base', { baseId: createdId }).catch(() => undefined)
          }
          await window.api.ipcApi.request('knowledge.delete_base', { baseId: seedId }).catch(() => undefined)
          await window.api.dataApi
            .request({ id: `delete-${providerId}`, method: 'DELETE', path: `/providers/${providerId}` })
            .catch(() => undefined)
        }
      },
      { providerId, agentId, seedId: seedBase.id, createdId: createdBaseId }
    )
  }
}
