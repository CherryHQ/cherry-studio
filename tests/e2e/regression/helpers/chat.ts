import { expect, type Locator, type Page } from '@playwright/test'

import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type {
  AgentSessionMessageEntity,
  AgentSessionMessageSchemas
} from '@shared/data/api/schemas/agentSessionMessages'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { IpcResult } from '@shared/ipc/errors/IpcError'
import type { OutputFor } from '@shared/ipc/types'

import { selectVisibleModel } from './models'
import { selectSidebarApp, showConversationSidebar } from './navigation'
import { revealVirtualized } from './virtualList'

export const CHAT_MODE_DISABLED_TOOLS = [
  'read',
  'write',
  'edit',
  'bash',
  'powershell',
  'codemode',
  'mcp__cherry-tools__web_search',
  'mcp__cherry-tools__web_fetch',
  'mcp__cherry-tools__generate_image'
]

export interface RegressionSeedMessage {
  sourceId: string
  parentSourceId?: string
  role: 'user' | 'assistant'
  parts: unknown[]
  createdAt?: string
  updatedAt?: string
}

export interface RegressionConversationSeed {
  agent: {
    name: string
    emoji?: string
  }
  conversations: Array<{
    name: string
    createdAt?: string
    lastActivityAt?: string
    activeSourceId?: string
    messages: RegressionSeedMessage[]
  }>
}

export function findAgentGroupHeader(container: Locator, agentName: string): Locator {
  return container.locator('div[class~="group/resource-list-group"]').filter({ hasText: agentName }).first()
}

export async function createRegressionAgent(
  page: Page,
  input: {
    name: string
    model?: string | null
    instructions?: string
    mcps?: string[]
    knowledgeBaseIds?: string[]
    disabledTools?: string[]
    configuration?: Record<string, unknown>
  }
): Promise<AgentEntity> {
  const payload = {
    type: 'pi-durable' as const,
    name: input.name,
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
    ...(input.mcps !== undefined ? { mcps: input.mcps } : {}),
    ...(input.knowledgeBaseIds !== undefined ? { knowledgeBaseIds: input.knowledgeBaseIds } : {}),
    disabledTools: input.disabledTools ?? CHAT_MODE_DISABLED_TOOLS,
    configuration: {
      bootstrap_completed: true,
      permission_mode: 'bypassPermissions',
      prompt_mode: 'instructions-only',
      ...input.configuration
    }
  }
  return page.evaluate(async (payloadJson) => {
    const result = (await window.api.ipcApi.request('ai.agent.create', JSON.parse(payloadJson) as never)) as IpcResult<
      OutputFor<'ai.agent.create'>
    >
    if (!result.ok) throw new Error(`Agent create failed: ${JSON.stringify(result)}`)
    return result.data
  }, JSON.stringify(payload))
}

export async function createRegressionSession(
  page: Page,
  input: { agentId: string; name: string; model?: string | null }
): Promise<AgentSessionEntity> {
  return page.evaluate(async (payload) => {
    const response = await window.api.dataApi.request({
      id: `regression-session-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      method: 'POST',
      path: '/agent-sessions',
      body: {
        agentId: payload.agentId,
        name: payload.name,
        ...(payload.model !== undefined ? { model: payload.model } : {}),
        workspace: { type: 'system' }
      }
    })
    expect(response.status).toBe(201)
    return response.data as AgentSessionEntity
  }, input)
}

export async function seedRegressionConversation(
  page: Page,
  seed: RegressionConversationSeed
): Promise<{ agentId: string; sessionIds: string[]; messagesCount: number }> {
  return page.evaluate(async (payloadJson) => {
    const result = (await window.api.ipcApi.request(
      'ai.agent.import_conversations',
      JSON.parse(payloadJson) as never
    )) as IpcResult<OutputFor<'ai.agent.import_conversations'>>
    if (!result.ok) throw new Error(`Agent conversation import failed: ${JSON.stringify(result)}`)
    return {
      agentId: result.data.agent.id,
      sessionIds: result.data.sessionIds,
      messagesCount: result.data.messagesCount
    }
  }, JSON.stringify(seed))
}

export async function openRegressionSession(page: Page, sessionId: string): Promise<void> {
  await page.evaluate(
    (id) => window.api.ipcApi.request('navigation.open_route_in_main', { path: `/app/agents?sessionId=${id}` }),
    sessionId
  )
  await expect(page.locator('[data-ui~="agent.view"]:visible').first()).toBeVisible({ timeout: 30_000 })
}

export async function openRegressionSessionInSidebar(
  page: Page,
  input: { agentName: string; sessionId: string; sessionName?: string }
): Promise<{ view: Locator; sidebar: Locator; group: Locator; row: Locator }> {
  await selectSidebarApp(page, 'Work')
  const view = page.locator('[data-ui~="agent.view"]:visible').first()
  const sidebar = await showConversationSidebar(view)
  const group = findAgentGroupHeader(sidebar, input.agentName)
  const scroller = sidebar.getByRole('listbox').first()
  if (await scroller.isVisible().catch(() => false)) {
    await revealVirtualized(page, scroller, group).catch(() => undefined)
  }
  await expect(group).toBeVisible({ timeout: 20_000 })
  const byId = view.locator(`#resource-list-option-${encodeURIComponent(input.sessionId)}`).first()
  const byName = input.sessionName
    ? sidebar.getByTestId('agent-session-row').filter({ hasText: input.sessionName }).first()
    : byId
  const row = (await byId.count().catch(() => 0)) > 0 ? byId : byName
  if (!(await row.isVisible().catch(() => false))) {
    await group.hover()
    const expand = group.getByRole('button', { name: 'Expand', exact: true })
    if (await expand.isVisible().catch(() => false)) await expand.click()
    else await group.click()
  }
  await expect(row).toBeVisible({ timeout: 20_000 })
  await row.click()
  return { view, sidebar, group, row }
}

export async function deleteRegressionAgentPermanently(page: Page, agentId: string): Promise<void> {
  const result = await page.evaluate(
    (id) =>
      window.api.ipcApi.request('ai.agent.delete_permanently', {
        agentId: id,
        deleteSessions: true
      }),
    agentId
  )
  expect(result).toMatchObject({ ok: true })
}

export async function deleteRegressionSessionsPermanently(page: Page, sessionIds: string[]): Promise<void> {
  const result = await page.evaluate(
    (ids) => window.api.ipcApi.request('ai.agent.session.delete_permanently', { sessionIds: ids }),
    sessionIds
  )
  expect(result).toMatchObject({ ok: true })
}

export async function getActiveSessionId(page: Page): Promise<string> {
  const sessionId = await page.evaluate(() => {
    const query = window.location.hash.split('?')[1] ?? window.location.search.replace(/^\?/, '')
    const fromUrl = new URLSearchParams(query).get('sessionId')
    if (fromUrl) return fromUrl
    const persist = JSON.parse(localStorage.getItem('cs_cache_persist') ?? '{}') as {
      'ui.agent.last_used_session_id'?: string | null
    }
    return persist['ui.agent.last_used_session_id'] ?? null
  })
  if (!sessionId) throw new Error('Unable to resolve active agent session ID')
  return sessionId
}

export async function readSessionMessages(
  page: Page,
  sessionId: string,
  limit = 100
): Promise<AgentSessionMessageEntity[]> {
  const response = await page.evaluate(
    ({ id, limit }) =>
      window.api.dataApi.request({
        id: `regression-session-messages-${Date.now()}`,
        method: 'GET',
        path: `/agent-sessions/${id}/messages`,
        params: { limit }
      }),
    { id: sessionId, limit }
  )
  expect(response.status).toBe(200)
  return (response.data as AgentSessionMessageSchemas['/agent-sessions/:sessionId/messages']['GET']['response']).items
    .slice()
    .reverse()
}

export async function openAttachmentPicker(page: Page, composer: Locator): Promise<void> {
  const direct = composer.getByRole('button', { name: 'Upload attachment', exact: true })
  if (await direct.isVisible()) await direct.click()
  else {
    await composer.getByRole('button', { name: 'Input Quick Panel', exact: true }).click()
    await page.getByText('Upload attachment', { exact: true }).last().click()
  }
}

export async function selectChatModel(
  page: Page,
  model: string,
  providerId?: string,
  options?: { confirmSwitch?: boolean }
): Promise<void> {
  await selectSidebarApp(page, 'Work')
  await page.getByRole('button', { name: 'Selected models', exact: true }).click()
  await selectVisibleModel(page, model, providerId)
  if (options?.confirmSwitch !== false) {
    const confirm = page.getByRole('dialog').getByRole('button', { name: 'Switch model', exact: true })
    if (await confirm.isVisible({ timeout: 1_500 }).catch(() => false)) {
      await confirm.click()
      await expect(confirm).toBeHidden()
    }
  }
  await expect(page.getByRole('button', { name: 'Selected models', exact: true })).toBeVisible()
}

export async function sendChatMarker(
  page: Page,
  prompt: string,
  marker: string | RegExp,
  exact = true,
  sessionId?: string
): Promise<string> {
  const composer = page.locator('[data-ui~="chat.composer"] [contenteditable="true"]').first()
  await composer.fill(prompt)
  return submitChatMarker(page, marker, exact, sessionId)
}

export async function submitChatMarker(
  page: Page,
  marker: string | RegExp,
  exact = true,
  sessionId?: string
): Promise<string> {
  const messages = page.locator('[data-ui~="chat.message"][data-message-id]:visible')
  const previousIds = await messages.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute('data-message-id'))
  )
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  const excludePrevious = previousIds.map((id) => `:not([data-message-id="${id}"])`).join('')
  const response = page
    .locator(`[data-ui~="chat.message"][data-message-id]${excludePrevious}:visible`)
    .filter({ has: page.locator('.message-assistant') })
    .last()
  const answer = response
    .getByText(marker, { exact })
    .and(response.locator(':not([data-ui~="part:message-reasoning"] *)'))
    .last()
  await expect(answer).toBeVisible({ timeout: 2 * 60_000 })
  const id = await response.getAttribute('data-message-id')
  if (!id) throw new Error('Assistant response has no message ID')
  const resolvedSessionId = sessionId ?? (await getActiveSessionId(page))
  await expect
    .poll(
      () =>
        page.evaluate(
          async ({ sessionId, id }) => {
            const response = await window.api.dataApi.request({
              id: `regression-message-${Date.now()}`,
              method: 'GET',
              path: `/agent-sessions/${sessionId}/messages/${id}`
            })
            return (response.data as { status?: string } | undefined)?.status
          },
          { sessionId: resolvedSessionId, id }
        ),
      { timeout: 2 * 60_000 }
    )
    .toBe('success')
  return id
}
