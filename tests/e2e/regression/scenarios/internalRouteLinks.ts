import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { AgentEntitySchema, ScheduledTaskEntitySchema } from '@shared/data/api/schemas/agents'
import type { ScheduledTaskEntity } from '@shared/data/types/agent'
import { AssistantSchema } from '@shared/data/types/assistant'
import { MessageSchema } from '@shared/data/types/message'
import { createUniqueModelId } from '@shared/data/types/model'
import { TopicSchema } from '@shared/data/types/topic'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { sendChatMarker } from '../helpers/chat'
import { selectSidebarApp } from '../helpers/navigation'
import { closeSettings } from '../helpers/settings'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** en-US labels of `ROUTE_LABELS` in NavigateTool.tsx; the app language is pinned below. */
const SCHEDULED_TASKS_ICON = '⏰'
const SCHEDULED_TASKS_LABEL = `${SCHEDULED_TASKS_ICON} Scheduled Tasks ✓`
const OPEN_LABEL = '📍 Open ✓'
const PROMPTS_LABEL = '⚡ Prompts'
const LINKS_MARKER = 'MP180_LINKS_READY'
const REPLAY_MARKER = 'MP180_NAVIGATE_REPLAY'

interface ActiveRoute {
  pathname: string
  params: Record<string, string>
}

/** Tab routes live in a per-tab MemoryRouter; the persisted tab cache is the only place the URL shows up. */
const readActiveRoute = (page: Page): Promise<ActiveRoute | null> =>
  page.evaluate(() => {
    const raw = localStorage.getItem('cs_cache_persist')
    if (!raw) return null
    const cache = JSON.parse(raw) as {
      'ui.tab.normal_tabs'?: { id: string; url: string }[]
      'ui.tab.pinned_tabs'?: { id: string; url: string }[]
      'ui.tab.active_tab_id'?: string
    }
    const tabs = [...(cache['ui.tab.normal_tabs'] ?? []), ...(cache['ui.tab.pinned_tabs'] ?? [])]
    const tab = tabs.find((candidate) => candidate.id === cache['ui.tab.active_tab_id'])
    if (!tab) return null
    const url = new URL(tab.url, 'https://mp180.invalid')
    return { pathname: url.pathname, params: Object.fromEntries(url.searchParams) }
  })

/**
 * MP-180: chat links to app routes keep their authored text and navigate buttons keep readable labels.
 *
 * The loopback mock model answers with three markdown links to known app routes (authored text, empty text,
 * path-as-text). A seeded assistant turn replays two `navigate` tool cards in the shape the assistant MCP
 * server emits (known route with a query, unknown route). Every control must expose a readable label (prefixed
 * with the route icon) and never the raw path or the task UUID, and clicking it must land on the target page with
 * the query preserved.
 */
export async function internalRouteLinks(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push(
    {
      type: 'data-source',
      description:
        'Loopback mock chat server scripts the model reply (markdown links); the navigate tool cards are seeded ' +
        'through DataApi in the shape the assistant MCP server produces. Real Electron UI, renderer link and tool ' +
        'rendering, tab routing, scheduled-task persistence and the Settings route.'
    },
    {
      type: 'uncovered',
      description:
        'Live tool execution: the mock model does not call the real assistant `navigate` tool, so the "Navigate link ' +
        'created" output is replayed from a seeded message instead of being produced by the MCP server in this run. ' +
        'The /settings/scheduled-tasks/<id>?source=chat link keeps its taskId and source parameter through the route redirect; ' +
        'the redirect to /app/scheduled-tasks preserves both query parameters, recorded as observed behaviour.'
    }
  )
  const server = await startMockChatServer()
  const providerId = `mp180-${Date.now()}`
  const assistantName = app.resourceName('Route links assistant')
  const topicName = app.resourceName('Route links')
  const agentName = app.resourceName('News agent')
  const taskName = app.resourceName('Hourly Tech News')
  // The model authors plain text; NavigateToolInline prefixes the route icon of the longest matching route.
  const taskDetailsText = `Open the "${taskName}" task details`
  const taskDetailsButton = `${SCHEDULED_TASKS_ICON} ${taskDetailsText}`
  const preferences = await page.evaluate(async () => ({
    namingEnabled: await window.api.preference.get('topic.naming.enabled'),
    menuMode: await window.api.preference.get('menu.presentation_mode'),
    language: await window.api.preference.get('app.language')
  }))
  let assistantId: string | undefined
  let agentId: string | undefined
  let taskId: string | undefined
  const chat = page.locator('[data-ui~="chat.view"]:visible')
  const strip = page.getByTestId('app-shell-tab-strip')
  const tabIds = () =>
    strip
      .locator('[data-tab-id]')
      .evaluateAll((elements) => elements.map((element) => element.getAttribute('data-tab-id') ?? ''))
  const tabOf = (id: string) => strip.locator(`[data-tab-id="${id}"]`)
  const message = (id: string) => chat.locator(`[data-message-id="${id}"]`)
  // Earlier cases may leave tabs open; only tabs this case opens are asserted and closed.
  const initialTabs: string[] = []
  const openedTabs = new Set<string>()
  const trackOpenedTabs = async () => {
    for (const id of await tabIds()) if (!initialTabs.includes(id)) openedTabs.add(id)
  }

  const openTopic = async (): Promise<void> => {
    await selectSidebarApp(page, 'Chat')
    const topics = chat.locator('[data-ui~="chat.topic-list"]:visible')
    // Reload restores the last topic-sidebar state; the seeded profile starts with it hidden.
    if (!(await topics.isVisible())) await chat.getByRole('button', { name: 'Show Sidebar', exact: true }).click()
    await expect(topics).toBeVisible()
    const group = chat.locator('[data-ui~="chat.group-header"]').filter({ hasText: assistantName }).first()
    // The topic list is virtualized: the group row only exists once scrolled into the window.
    await revealVirtualized(page, chat.locator('[data-virtual-scrolling]').first(), group)
    await expect(group).toBeVisible()
    await group.hover()
    const expand = group.getByRole('button', { name: 'Expand', exact: true })
    if (await expand.isVisible().catch(() => false)) await expand.click()
    await chat.getByTestId('topic-list-row').filter({ hasText: topicName }).click()
    await expect(chat.locator('[data-ui~="chat.composer"]')).toBeVisible()
  }

  try {
    await page.evaluate(() =>
      window.api.preference.setMultiple({
        'topic.naming.enabled': false,
        'menu.presentation_mode': 'cherry',
        'app.language': 'en-US'
      })
    )
    await attachScreenshot('MP-180 application before setup')
    const seeded = await page.evaluate(
      async ({ providerId, baseUrl, modelId }) => {
        const provider = await window.api.dataApi.request({
          id: 'mp180-provider',
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'MP180 mock',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
          }
        })
        const enabled = await window.api.dataApi.request({
          id: 'mp180-enable',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        })
        const model = await window.api.dataApi.request({
          id: 'mp180-model',
          method: 'POST',
          path: '/models',
          body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
        })
        return [provider.status, enabled.status, model.status]
      },
      { providerId, baseUrl: server.baseUrl, modelId: server.modelId }
    )
    expect(seeded).toEqual([201, 200, 201])
    const assistant = await page.evaluate(
      ({ name, modelId }) =>
        window.api.dataApi.request({
          id: 'mp180-assistant',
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
          id: 'mp180-topic',
          method: 'POST',
          path: '/topics',
          body: { name, assistantId }
        }),
      { name: topicName, assistantId }
    )
    expect(topic.status).toBe(201)
    const topicId = TopicSchema.parse(topic.data).id

    // The link target: a scheduled task whose UUID and route must never show up as visible text.
    const agent = (await page.evaluate(
      ({ name, model }) =>
        window.api.ipcApi.request('ai.agent.create', {
          name,
          model,
          type: 'pi-durable',
          configuration: { permission_mode: 'bypassPermissions' }
        }),
      { name: agentName, model: createUniqueModelId(providerId, server.modelId) }
    )) as IpcResult<unknown>
    if (!agent.ok) throw new Error(`ai.agent.create failed: ${agent.error.message}`)
    agentId = AgentEntitySchema.parse(agent.data).id
    const createdAgentId = agentId
    const task = (await page.evaluate(
      ({ agentId, name }) =>
        window.api.ipcApi.request('ai.agent.task.create', {
          agentId,
          name,
          prompt: 'Summarize the hourly technology news.',
          // A week away: the scheduler never fires it during the run.
          trigger: { kind: 'once', at: Date.now() + 7 * 86_400_000 },
          workspace: { type: 'system' },
          timeoutMinutes: null
        }),
      { agentId: createdAgentId, name: taskName }
    )) as IpcResult<ScheduledTaskEntity>
    if (!task.ok) throw new Error(`ai.agent.task.create failed: ${task.error.message}`)
    taskId = ScheduledTaskEntitySchema.parse(task.data).id
    expect(taskId).toMatch(UUID_PATTERN)
    const createdTaskId = taskId

    // Rows written through DataApi reach SQLite without a change broadcast, and the renderer only loads
    // assistants, providers and topics into memory on startup, so the seeded rows need a reload to show up.
    await page.reload()
    await openTopic()
    const chatTabId = await strip.locator('[data-tab-id][data-active]').first().getAttribute('data-tab-id')
    if (!chatTabId) throw new Error('The conversation tab has no tab id')
    initialTabs.push(...(await tabIds()))

    // Step 1: the model's markdown links keep their authored text; blank and path-only text fall back to page names.
    const prompt = `Where can I open my ${taskName} task? Give me the links.`
    const reply = [
      LINKS_MARKER,
      '',
      `[${taskDetailsText}](/settings/scheduled-tasks/${createdTaskId}?source=chat)`,
      '',
      '[](/settings/prompts)',
      '',
      '[/settings/prompts](/settings/prompts)'
    ].join('\n')
    const [replyId] = await Promise.all([
      sendChatMarker(page, prompt, LINKS_MARKER),
      (async () => {
        const request = await server.nextRequest()
        expect(request.body.model).toBe(server.modelId)
        expect(JSON.stringify(request.body.messages)).toContain(prompt)
        request.complete(reply)
      })()
    ])
    const replyMessage = message(replyId)
    await expect(replyMessage.getByRole('button', { name: taskDetailsButton, exact: true })).toBeVisible()
    await expect(replyMessage.getByRole('button', { name: PROMPTS_LABEL, exact: true })).toHaveCount(2)
    await expect(replyMessage).not.toContainText(taskId)
    await expect(replyMessage).not.toContainText('/settings/')
    await attachScreenshot('MP-180 markdown links keep authored text')

    // Step 2: navigate tool cards in the assistant MCP server's output shape show readable labels.
    const replay = await page.evaluate(
      async ({ topicId, taskId, marker }) => {
        const send = async (id: string, role: 'user' | 'assistant', parts: unknown[]) =>
          window.api.dataApi.request({
            id,
            method: 'POST',
            path: `/topics/${topicId}/messages`,
            body: { role, status: 'success', data: { parts } }
          })
        const user = await send('mp180-replay-user', 'user', [
          { type: 'text', text: 'Show my scheduled task.', state: 'done' }
        ])
        const assistant = await send('mp180-replay-assistant', 'assistant', [
          {
            type: 'tool-mcp__assistant__navigate',
            toolCallId: `mp180-navigate-${topicId}`,
            state: 'output-available',
            input: { path: '/app/scheduled-tasks', query: { taskId } },
            output: `Navigate link created: /app/scheduled-tasks?taskId=${taskId}`
          },
          {
            type: 'tool-mcp__assistant__navigate',
            toolCallId: `mp180-open-${topicId}`,
            state: 'output-available',
            input: { path: `/retired-route/${topicId}` },
            output: `Navigate link created: /retired-route/${topicId}`
          },
          { type: 'text', text: marker, state: 'done' }
        ])
        return { statuses: [user.status, assistant.status], messageData: assistant.data }
      },
      { topicId, taskId: createdTaskId, marker: REPLAY_MARKER }
    )
    expect(replay.statuses).toEqual([201, 201])
    await page.reload()
    await openTopic()
    const replayMessage = message(MessageSchema.parse(replay.messageData).id)
    await expect(replayMessage.getByText(REPLAY_MARKER, { exact: true })).toBeVisible()
    const messageList = chat.locator('[data-message-virtual-list-scroller]:visible').first()
    if (await messageList.count()) await revealVirtualized(page, messageList, replyMessage)
    await expect(replyMessage.getByRole('button', { name: taskDetailsButton, exact: true })).toBeVisible()
    await expect(replayMessage.getByRole('button', { name: SCHEDULED_TASKS_LABEL, exact: true })).toBeVisible()
    await expect(replayMessage.getByRole('button', { name: OPEN_LABEL, exact: true })).toBeVisible()
    await expect(replayMessage).not.toContainText(taskId)
    await expect(replayMessage).not.toContainText('/app/')
    await expect(replayMessage).not.toContainText('/retired-route/')
    await attachScreenshot('MP-180 navigate tool cards show readable labels')

    // Step 3: every control still navigates to its target; the task query survives the route redirect.
    const expectTaskPage = async (extraParams: Record<string, string> = {}) => {
      await expect
        .poll(() => readActiveRoute(page))
        .toEqual({ pathname: '/app/scheduled-tasks', params: { taskId: createdTaskId, ...extraParams } })
      await expect(page.getByRole('heading', { name: taskName, exact: true })).toBeVisible()
      await expect(page.getByText('The task or conversation is unavailable.', { exact: false })).toHaveCount(0)
      await trackOpenedTabs()
    }
    const returnToChat = async () => {
      await tabOf(chatTabId).click()
      await expect(chat).toBeVisible()
      await expect(tabOf(chatTabId)).toHaveAttribute('data-active', 'true')
    }

    await replyMessage.getByRole('button', { name: taskDetailsButton, exact: true }).click()
    await expectTaskPage({ source: 'chat' })
    await expect(tabOf(chatTabId)).not.toHaveAttribute('data-active', 'true')
    await attachScreenshot('MP-180 authored link opens the task details')
    await returnToChat()

    await replayMessage.getByRole('button', { name: SCHEDULED_TASKS_LABEL, exact: true }).click()
    await expectTaskPage()
    await returnToChat()

    await replyMessage.getByRole('button', { name: PROMPTS_LABEL, exact: true }).last().click()
    await expect.poll(() => readActiveRoute(page)).toEqual({ pathname: '/settings/prompts', params: {} })
    const settings = page.locator('[data-ui~="settings.view"]:visible')
    await expect(settings).toHaveCount(1)
    await expect(settings.getByRole('heading', { name: 'Prompts', exact: true })).toBeVisible()
    await trackOpenedTabs()
    await attachScreenshot('MP-180 path-only link opens the Prompts settings')
    await closeSettings(page)
    await returnToChat()
    await trackOpenedTabs()
  } finally {
    // Tabs opened by this case are closed through the same tab menu users have.
    for (const id of openedTabs) {
      const tab = tabOf(id)
      if (!(await tab.isVisible().catch(() => false))) continue
      await tab.click({ button: 'right', timeout: 5_000 }).catch(() => undefined)
      await page
        .getByRole('menuitem', { name: 'Close Tab', exact: true })
        .click({ timeout: 5_000 })
        .catch(() => undefined)
    }
    await selectSidebarApp(page, 'Chat').catch(() => undefined)
    await server.close()
    const cleanupErrors: string[] = []
    try {
      cleanupErrors.push(
        ...(await page.evaluate(
          async ({ assistantId, agentId, taskId, providerId, preferences }) => {
            const errors: string[] = []
            const failure = (result: Extract<IpcResult<unknown>, { ok: false }>) =>
              `${result.error.code}: ${result.error.message}`
            await window.api.preference.setMultiple({
              'topic.naming.enabled': preferences.namingEnabled,
              'menu.presentation_mode': preferences.menuMode,
              'app.language': preferences.language
            })
            if (agentId && taskId) {
              const removed = (await window.api.ipcApi.request('ai.agent.task.delete', {
                agentId,
                taskId
              })) as IpcResult<void>
              if (!removed.ok) errors.push(`Cannot delete case task (${failure(removed)})`)
            }
            if (agentId) {
              const deleted = (await window.api.ipcApi.request('ai.agent.delete_permanently', {
                agentId,
                deleteSessions: true
              })) as IpcResult<{ deleted: boolean }>
              if (!deleted.ok) errors.push(`Cannot delete case agent (${failure(deleted)})`)
              else if (!deleted.data.deleted) errors.push('Case agent was not active, so the purge removed nothing')
            }
            if (assistantId) {
              const trashed = (await window.api.ipcApi.request('trash.assistant.delete_permanently', {
                assistantId,
                deleteTopics: true
              })) as IpcResult<{ deleted: boolean }>
              if (!trashed.ok || !trashed.data.deleted) errors.push('Cannot delete case assistant')
            }
            const provider = await window.api.dataApi.request({
              id: 'mp180-delete-provider',
              method: 'DELETE',
              path: `/providers/${providerId}`
            })
            if (provider.status !== 204 && provider.status !== 404)
              errors.push(`Cannot delete case provider (${provider.status})`)
            return errors
          },
          { assistantId, agentId, taskId, providerId, preferences }
        ))
      )
    } catch (error) {
      cleanupErrors.push(`Cleanup failed: ${String(error)}`)
    }
    expect(cleanupErrors, 'cleanup must leave no case resource behind').toEqual([])
  }
}
