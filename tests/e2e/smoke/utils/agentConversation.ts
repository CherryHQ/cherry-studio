import type { Page } from '@playwright/test'

import type { AgentEntity } from '@shared/data/types/agent'

import type { IpcResult } from '../../../../src/shared/ipc/errors/IpcError'
import type { OutputFor } from '../../../../src/shared/ipc/types'

export interface SmokeMessagePart {
  type: string
  text?: string
  state?: string
}

export interface SmokeSessionMessage {
  id: string
  role: string
  data: {
    parts: SmokeMessagePart[]
  }
}

export interface SmokeSeedMessage {
  sourceId: string
  parentSourceId?: string
  role: 'user' | 'assistant'
  parts: SmokeMessagePart[]
}

export interface SmokeConversationSeed {
  agent: {
    name: string
    emoji?: string
  }
  conversations: Array<{
    name: string
    activeSourceId?: string
    messages: SmokeSeedMessage[]
  }>
}

export async function createSmokeAgent(
  page: Page,
  input: { name: string; model?: string; instructions?: string }
): Promise<AgentEntity> {
  return page.evaluate(async (payload) => {
    const result = (await window.api.ipcApi.request('ai.agent.create', {
      type: 'pi-durable',
      name: payload.name,
      ...(payload.model ? { model: payload.model } : {}),
      ...(payload.instructions !== undefined ? { instructions: payload.instructions } : {})
    })) as IpcResult<OutputFor<'ai.agent.create'>>
    if (!result.ok) throw new Error(`Agent create failed: ${JSON.stringify(result)}`)
    return result.data
  }, input)
}

export async function createSmokeSession(
  page: Page,
  input: { agentId: string; name: string }
): Promise<{ id: string; name: string }> {
  return page.evaluate(async (payload) => {
    const response = await window.api.dataApi.request({
      id: crypto.randomUUID(),
      method: 'POST',
      path: '/agent-sessions',
      body: { agentId: payload.agentId, name: payload.name, workspace: { type: 'system' } }
    })
    if (response.status !== 201 || !response.data) {
      throw new Error(`Session create failed: ${JSON.stringify(response)}`)
    }
    return response.data as { id: string; name: string }
  }, input)
}

export async function seedAgentConversation(
  page: Page,
  input: SmokeConversationSeed
): Promise<{ agentId: string; sessionIds: string[]; messagesCount: number }> {
  return page.evaluate(async (payload) => {
    const result = (await window.api.ipcApi.request('ai.agent.import_conversations', payload as never)) as IpcResult<
      OutputFor<'ai.agent.import_conversations'>
    >
    if (!result.ok) throw new Error(`Agent conversation import failed: ${JSON.stringify(result)}`)
    return {
      agentId: result.data.agent.id,
      sessionIds: result.data.sessionIds,
      messagesCount: result.data.messagesCount
    }
  }, input)
}

export async function listSmokeSessionMessages(
  page: Page,
  sessionId: string
): Promise<{ items: SmokeSessionMessage[] }> {
  return page.evaluate(async (id) => {
    const response = await window.api.dataApi.request({
      id: crypto.randomUUID(),
      method: 'GET',
      path: `/agent-sessions/${id}/messages`
    })
    if (response.status !== 200 || !response.data) {
      throw new Error(`Session messages list failed: ${JSON.stringify(response)}`)
    }
    return response.data as { items: SmokeSessionMessage[] }
  }, sessionId)
}

export async function openAgentSessionRoute(page: Page, sessionId: string): Promise<void> {
  await page.evaluate(
    (id) => window.api.ipcApi.request('navigation.open_route_in_main', { path: `/app/agents?sessionId=${id}` }),
    sessionId
  )
}

export async function deleteSmokeAgentPermanently(page: Page, agentId: string): Promise<void> {
  await page.evaluate(async (id) => {
    const result = (await window.api.ipcApi.request('ai.agent.delete_permanently', {
      agentId: id,
      deleteSessions: true
    })) as IpcResult<OutputFor<'ai.agent.delete_permanently'>>
    if (!result.ok) throw new Error(`Agent delete failed: ${JSON.stringify(result)}`)
  }, agentId)
}

export async function openAgentSessionRow(page: Page, sessionName: string, agentName?: string): Promise<void> {
  const sessions = page.getByTestId('resource-list-session').filter({ visible: true }).first()
  const row = sessions.getByTestId('agent-session-row').filter({ hasText: sessionName }).first()
  if (agentName && !(await row.isVisible().catch(() => false))) {
    const header = sessions.getByRole('button', { name: agentName, exact: true }).first()
    await header.click()
    if (!(await row.isVisible().catch(() => false))) {
      await header.hover()
      const expand = header.locator('..').getByRole('button', { name: 'Expand', exact: true })
      if (await expand.isVisible().catch(() => false)) await expand.click()
    }
  }
  await row.click()
}
