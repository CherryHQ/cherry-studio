import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { AgentSessionEntity, LatestAgentSessionResponse } from '@shared/data/api/schemas/agentSessions'
import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import type { CursorPaginationResponse } from '@shared/data/api/types'
import type { AgentEntity } from '@shared/data/types/agent'
import type { CherryMessagePart } from '@shared/data/types/message'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { createAgent } from '../helpers/agents'
import { ensureCustomChatProvider } from '../helpers/models'
import { closeSettings } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

const HASH_SUBJECT = '#420'
const HASH_DESCRIPTION = 'Check source-order outcome'
const HASH_COMPLETION = 'Completion details'
const PLAIN_SUBJECT = 'Write handoff notes'
const NO_PROJECT = en['agent.session.workspace_selector.no_project']

/**
 * MP-211: plan history keeps an explicit hash-prefixed numeric task subject. A task created with
 * subject "#420" and a description, then completed with another description, stays listed as "#420"
 * (the subject used to be read as a task reference and replaced by the description), while a task
 * with an ordinary subject keeps showing that subject.
 */
export async function agentTaskPlanHashSubject(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const name = app.resourceName(`Task Plan Hash Subject ${Date.now()}`)
  const view = page.locator('[data-ui~="agent.view"]:visible').first()
  const capsule = view.getByTestId('agent-task-progress-capsule')
  const overviewToggle = page.getByRole('button', { name: 'Overview', exact: true })
  const overview = page.getByRole('dialog', { name: 'Overview', exact: true })
  const plan = overview.getByRole('region', { name: 'Plan', exact: true })
  const planRows = plan.locator('ol li')
  const observations: Record<string, unknown>[] = []
  testInfo.annotations.push({
    type: 'data-source',
    description: `Real Pi reply persisted first; TaskCreate/TaskUpdate parts seeded through DataApi to reproduce #28350 (plan history keeps the explicit "${HASH_SUBJECT}" subject).`
  })
  testInfo.annotations.push({
    type: 'uncovered',
    description:
      'The composer progress capsule is not asserted: it only mounts during an active turn, and a running row shows its spinner text instead of its title by design. The Overview Plan list is the surface that shows the preserved title.'
  })
  try {
    const registered = (await page.evaluate(
      ({ path, name }) => window.api.ipcApi.request('ai.agent.workspace.register', { path, name }),
      { path: app.paths.workspace, name: app.workspaceName }
    )) as IpcResult<AgentWorkspaceEntity>
    if (!registered.ok)
      throw new Error(`Project "${app.workspaceName}" was not registered: ${registered.error.message}`)
    const providerId = await ensureCustomChatProvider(app, page)
    await closeSettings(page)
    await createAgent(page, {
      name,
      runtime: 'Pi',
      providerId,
      model: app.config.customProvider.chatModel,
      permission: 'Full Access'
    })
    // The shared selectAgentWorkspace helper still matches the retired "No work directory" label, so the
    // registered project is selected here through the current trigger label and its option id.
    await view.getByRole('button', { name: NO_PROJECT, exact: true }).last().click()
    await page.locator(`[data-option-id="${registered.data.id}"]`).click()
    await expect(view.getByRole('button', { name: app.workspaceName, exact: true }).last()).toBeVisible()
    await view
      .locator('[data-ui~="chat.composer"] [contenteditable="true"]')
      .first()
      .fill('Reply with the single word OK.')
    await view.getByRole('button', { name: 'Send', exact: true }).click()

    let sessionId: string | null = null
    await expect
      .poll(
        async () => {
          sessionId = await page.evaluate(async (name) => {
            const agents = await window.api.dataApi.request({
              id: 'mp211-agents',
              method: 'GET',
              path: '/agents',
              params: { limit: 500 }
            })
            const agent = ((agents.data as { items: AgentEntity[] }).items ?? []).find((item) => item.name === name)
            if (!agent) return null
            const latest = await window.api.dataApi.request({
              id: 'mp211-latest-session',
              method: 'GET',
              path: '/agent-sessions/latest',
              params: { agentId: agent.id }
            })
            return latest.status === 200 ? ((latest.data as LatestAgentSessionResponse).session?.id ?? null) : null
          }, name)
          return sessionId
        },
        { timeout: 30_000 }
      )
      .toBeTruthy()

    let assistant: AgentSessionMessageEntity | undefined
    await expect
      .poll(
        async () => {
          const result = await page.evaluate(
            (id) =>
              window.api.dataApi.request({
                id: 'mp211-history',
                method: 'GET',
                path: `/agent-sessions/${id}/messages`,
                params: { limit: 200 }
              }),
            sessionId
          )
          expect(result.status).toBe(200)
          const history = result.data as CursorPaginationResponse<AgentSessionMessageEntity>
          expect(history.nextCursor, 'The case conversation must fit in one history page').toBeUndefined()
          assistant = history.items.find(
            (message) => message.role === 'assistant' && (message.data.parts?.length ?? 0) > 0
          )
          return assistant?.status
        },
        { timeout: 120_000 }
      )
      .toBe('success')
    const messageId = assistant!.id
    await expect(view.getByRole('button', { name: 'Pause', exact: true })).toBeHidden()
    await expect(view.getByRole('button', { name: 'Send', exact: true })).toBeVisible()

    const createHashSubject: CherryMessagePart = {
      type: 'dynamic-tool',
      toolName: 'TaskCreate',
      toolCallId: 'seed-create-hash',
      state: 'output-available',
      input: { subject: HASH_SUBJECT, description: HASH_DESCRIPTION },
      output: `Task #24 created successfully: ${HASH_SUBJECT}`
    }
    const createPlainSubject: CherryMessagePart = {
      type: 'dynamic-tool',
      toolName: 'TaskCreate',
      toolCallId: 'seed-create-plain',
      state: 'output-available',
      input: { subject: PLAIN_SUBJECT },
      output: `Task #25 created successfully: ${PLAIN_SUBJECT}`
    }
    const completeHashSubject: CherryMessagePart = {
      type: 'dynamic-tool',
      toolName: 'TaskUpdate',
      toolCallId: 'seed-update-hash',
      state: 'output-available',
      input: { taskId: '24', status: 'completed', description: HASH_COMPLETION },
      output: { success: true }
    }
    const phases: { phase: string; screenshot: string; parts: CherryMessagePart[]; completed: number }[] = [
      {
        phase: 'created',
        screenshot: 'MP-211 created tasks keep their subjects',
        parts: [createHashSubject, createPlainSubject],
        completed: 0
      },
      {
        phase: 'completed',
        screenshot: 'MP-211 completed task keeps the hash-prefixed subject',
        parts: [createHashSubject, createPlainSubject, completeHashSubject],
        completed: 1
      }
    ]
    for (const phase of phases) {
      const patched = await page.evaluate(
        async ({ sessionId, messageId, serializedParts }) => {
          const path = `/agent-sessions/${sessionId}/messages/${messageId}`
          const existing = await window.api.dataApi.request({ id: 'mp211-read-message', method: 'GET', path })
          if (existing.status !== 200) throw new Error('Cannot read case assistant message before patching')
          const message = existing.data as AgentSessionMessageEntity
          const parts = JSON.parse(serializedParts) as CherryMessagePart[]
          return window.api.dataApi.request({
            id: 'mp211-patch-message',
            method: 'PATCH',
            path,
            body: { data: { ...message.data, parts } }
          })
        },
        { sessionId, messageId, serializedParts: JSON.stringify(phase.parts) }
      )
      expect(patched.status).toBe(200)
      await page.reload()
      const opened = (await page.evaluate(
        (id) =>
          window.api.ipcApi.request('navigation.open_route_in_main', {
            path: `/app/agents?sessionId=${id}`
          }),
        sessionId
      )) as IpcResult<void>
      expect(opened.ok).toBe(true)
      await expect(view).toBeVisible({ timeout: 30_000 })
      await expect(view.locator(`[data-ui~="chat.message"][data-message-id="${messageId}"]`)).toBeVisible()

      // The turn has ended, so the plan is read back from history rather than a live stream.
      await expect(capsule).toBeHidden()
      if (!(await overview.isVisible())) await overviewToggle.click()
      await expect(overview).toBeVisible()
      await expect(plan).toContainText(`${phase.completed} / 2 complete`)
      await expect(planRows).toHaveText([HASH_SUBJECT, PLAIN_SUBJECT])
      await expect(plan.getByText(HASH_DESCRIPTION)).toHaveCount(0)
      await expect(plan.getByText(HASH_COMPLETION)).toHaveCount(0)
      await expect(plan.getByRole('img', { name: 'Running', exact: true })).toHaveCount(0)
      const hashRow = planRows.filter({ hasText: HASH_SUBJECT })
      await expect(
        hashRow.getByRole('img', { name: phase.completed ? 'Completed' : 'Pending', exact: true })
      ).toBeVisible()
      observations.push({
        phase: phase.phase,
        capsuleVisible: await capsule.isVisible(),
        planText: await plan.innerText(),
        rows: await planRows.allInnerTexts(),
        rowStatuses: await planRows.evaluateAll((rows) =>
          rows.map((row) => row.querySelector('[role="img"]')?.getAttribute('aria-label') ?? null)
        )
      })
      const path = testInfo.outputPath(`${phase.screenshot}.png`)
      await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
      await testInfo.attach(phase.screenshot, { path, contentType: 'image/png' })
    }
  } finally {
    await testInfo.attach('MP-211 observed plan', {
      body: JSON.stringify(observations, null, 2),
      contentType: 'application/json'
    })
    const cleanupErrors = await page
      .evaluate(async (name) => {
        const errors: string[] = []
        const agents = await window.api.dataApi.request({
          id: 'mp211-cleanup-agents',
          method: 'GET',
          path: '/agents',
          params: { limit: 500 }
        })
        if (agents.status !== 200) return ['Cannot list case agents for cleanup']
        const ownedAgents = ((agents.data as { items: AgentEntity[] }).items ?? []).filter(
          (agent) => agent.name === name
        )
        const sessions = await window.api.dataApi.request({
          id: 'mp211-cleanup-sessions',
          method: 'GET',
          path: '/agent-sessions',
          params: { limit: 200 }
        })
        if (sessions.status !== 200) return ['Cannot list case sessions for cleanup']
        const ownedSessions = ((sessions.data as { items: AgentSessionEntity[] }).items ?? []).filter((session) =>
          ownedAgents.some((agent) => agent.id === session.agentId)
        )
        for (const session of ownedSessions) {
          const stopped = (await window.api.ipcApi.request('ai.stream.abort', {
            topicId: `agent-session:${session.id}`
          })) as IpcResult<void>
          if (!stopped.ok) errors.push(`Cannot stop case session ${session.id}`)
        }
        for (const agent of ownedAgents) {
          const deleted = (await window.api.ipcApi.request('ai.agent.delete_permanently', {
            agentId: agent.id,
            deleteSessions: true
          })) as IpcResult<{ deleted: boolean }>
          if (!deleted.ok || !deleted.data.deleted) errors.push(`Cannot delete case agent ${agent.id}`)
        }
        const remainingAgents = await window.api.dataApi.request({
          id: 'mp211-verify-agents',
          method: 'GET',
          path: '/agents',
          params: { limit: 500 }
        })
        if (
          remainingAgents.status !== 200 ||
          ((remainingAgents.data as { items: AgentEntity[] }).items ?? []).some((agent) => agent.name === name)
        ) {
          errors.push('Cleanup left the case agent active')
        }
        const remainingSessions = await window.api.dataApi.request({
          id: 'mp211-verify-sessions',
          method: 'GET',
          path: '/agent-sessions',
          params: { limit: 200 }
        })
        if (
          remainingSessions.status !== 200 ||
          ((remainingSessions.data as { items: AgentSessionEntity[] }).items ?? []).some((session) =>
            ownedAgents.some((agent) => agent.id === session.agentId)
          )
        ) {
          errors.push('Cleanup left the case sessions active')
        }
        return errors
      }, name)
      .catch((error: unknown) => [String(error)])
    expect.soft(cleanupErrors, 'Case cleanup must not leave resources or mask the original failure').toEqual([])
  }
}
