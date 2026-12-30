import { randomUUID } from 'node:crypto'
import { mkdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'

import { AgentEntitySchema } from '../../../src/shared/data/api/schemas/agents'
import { AgentSessionMessageEntitySchema } from '../../../src/shared/data/api/schemas/agentSessionMessages'
import { AgentSessionEntitySchema, type AgentSessionEntity } from '../../../src/shared/data/api/schemas/agentSessions'
import { AgentWorkspaceEntitySchema } from '../../../src/shared/data/api/schemas/agentWorkspaces'
import { createUniqueModelId } from '../../../src/shared/data/types/model'
import { startMockChatServer } from '../../helpers/http/mockChatServer'
import { selectSidebarApp } from '../regression/helpers/navigation'
import { expect, test } from './fixtures/electron.fixture'
import { uiLocator } from './utils/uiLocator'

test('Fork from a user message rebuilds a child ending at that input and links back to the original chat', async ({
  mainWindow: page
}, testInfo) => {
  test.setTimeout(150_000)
  expect(process.env.CS_DEV_PROFILE_ROOT, 'Run with an isolated CS_DEV_PROFILE_ROOT').toBeTruthy()
  const server = await startMockChatServer()
  const suffix = randomUUID()
  const providerId = `fork-boundary-smoke-${suffix}`
  const providerName = `Fork boundary provider ${suffix}`
  const agentName = `Fork boundary agent ${suffix}`
  const sessionName = `Fork source ${suffix}`
  const childName = `${sessionName} (1)`
  const prompt = `Fork boundary request ${suffix}`
  const replyMarker = `FORK_BOUNDARY_REPLY_${suffix}`
  // The app copies a system workspace before forking, and its copy scan rejects any path whose real
  // path differs from the resolved path (the smoke temp root is /tmp -> /private/tmp on macOS).
  // A user workspace is shared with the child without a copy, so the fork path stays testable.
  const profileRoot = await realpath(process.env.CS_DEV_PROFILE_ROOT!)
  const forkWorkspacePath = join(profileRoot, `fork-boundary-workspace-${suffix}`)
  await mkdir(forkWorkspacePath, { recursive: true })
  let agentId: string | undefined
  let previous: { naming: boolean; suggestions: boolean } | undefined
  const consoleProblems: string[] = []
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning')
      consoleProblems.push(`${message.type()}: ${message.text()}`)
  })
  page.on('pageerror', (error) => consoleProblems.push(`pageerror: ${error.message}`))

  const view = uiLocator(page, 'agent.view').filter({ visible: true }).first()
  const messages = uiLocator(view, 'chat.message')
  const continueInSource = view.getByRole('button', { name: 'Continue in the original chat', exact: true })
  const sessionRow = (name: string) =>
    view.getByTestId('agent-session-row').filter({ has: page.getByText(name, { exact: true }) })
  // Agent groups can start collapsed; the group header only offers Expand while hovered.
  const revealSessionRow = async (name: string) => {
    const row = sessionRow(name)
    if (!(await row.isVisible())) {
      await view.getByText(agentName, { exact: true }).first().hover()
      await view
        .getByRole('button', { name: agentName, exact: true })
        .first()
        .locator('..')
        .getByRole('button', { name: 'Expand', exact: true })
        .click()
    }
    await expect(row).toHaveCount(1)
    return row
  }
  const readMessages = async (sessionId: string) => {
    const response = await page.evaluate(
      (sessionId) =>
        window.api.dataApi.request({
          id: `fork-boundary-messages-${sessionId}`,
          method: 'GET',
          path: `/agent-sessions/${sessionId}/messages`,
          params: { limit: 200 }
        }),
      sessionId
    )
    expect(response.status, `Messages of session ${sessionId} must be readable`).toBe(200)
    const history = response.data as { items: unknown[]; nextCursor?: string }
    expect(history.nextCursor, 'The two-message conversation must fit in one history page').toBeUndefined()
    return history.items.map((item) => AgentSessionMessageEntitySchema.parse(item))
  }
  const listAgentSessions = async (ownerId: string) => {
    const response = await page.evaluate(
      (ownerId) =>
        window.api.dataApi.request({
          id: `fork-boundary-sessions-${ownerId}`,
          method: 'GET',
          path: '/agent-sessions',
          params: { agentId: ownerId, limit: 200 }
        }),
      ownerId
    )
    expect(response.status).toBe(200)
    return (response.data as { items: unknown[] }).items.map((item) => AgentSessionEntitySchema.parse(item))
  }
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await page.bringToFront()
    await page.screenshot({ path })
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }

  try {
    const languageSelect = page.locator('[data-onboarding-language-select]')
    await expect(uiLocator(page, 'chat.composer').or(languageSelect).filter({ visible: true }).first()).toBeVisible()
    if (await languageSelect.isVisible()) {
      await languageSelect.getByRole('combobox').click()
      await page.getByRole('option', { name: 'English', exact: false }).click()
      await page.getByRole('button', { name: 'Set up later', exact: true }).click()
    }
    await selectSidebarApp(page, 'Chat')
    previous = await page.evaluate(async () => ({
      naming: await window.api.preference.get('topic.naming.enabled'),
      suggestions: await window.api.preference.get('agent.input.suggestions.enabled')
    }))
    await page.evaluate(async () => {
      await window.api.preference.set('topic.naming.enabled', false)
      await window.api.preference.set('agent.input.suggestions.enabled', false)
    })
    const provider = await page.evaluate(
      ({ providerId, name, baseUrl }) =>
        window.api.dataApi.request({
          id: `${providerId}-create`,
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name,
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-key', isEnabled: true }]
          }
        }),
      { providerId, name: providerName, baseUrl: server.baseUrl }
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
    const created = await page.evaluate(
      ({ name, model }) =>
        window.api.ipcApi.request('ai.agent.create', {
          type: 'pi-durable',
          name,
          model,
          instructions: 'Answer briefly without using tools.'
        }),
      { name: agentName, model: createUniqueModelId(providerId, server.modelId) }
    )
    expect(created).toMatchObject({ ok: true })
    const agent = AgentEntitySchema.parse((created as { data: unknown }).data)
    agentId = agent.id
    const registeredWorkspace = await page.evaluate(
      ({ path, name }) => window.api.ipcApi.request('ai.agent.workspace.register', { path, name }),
      { path: forkWorkspacePath, name: `Fork boundary workspace ${suffix}` }
    )
    expect(registeredWorkspace).toMatchObject({ ok: true })
    const workspace = AgentWorkspaceEntitySchema.parse((registeredWorkspace as { data: unknown }).data)
    const sessionResponse = await page.evaluate(
      ({ agentId, name, workspaceId }) =>
        window.api.dataApi.request({
          id: `fork-boundary-session-${name}`,
          method: 'POST',
          path: '/agent-sessions',
          body: { agentId, name, workspace: { type: 'user', workspaceId } }
        }),
      { agentId, name: sessionName, workspaceId: workspace.id }
    )
    expect(sessionResponse.status).toBe(201)
    const session = AgentSessionEntitySchema.parse(sessionResponse.data)

    await page.reload()
    await selectSidebarApp(page, 'Chat')
    await expect(uiLocator(page, 'chat.composer').filter({ visible: true }).first()).toBeVisible()
    await selectSidebarApp(page, 'Work')
    await expect(view).toBeVisible()
    await (await revealSessionRow(sessionName)).getByText(sessionName, { exact: true }).click()
    const composer = uiLocator(view, 'chat.composer').filter({ visible: true }).first()
    await expect(composer).toBeVisible()

    const send = view.getByRole('button', { name: 'Send', exact: true })
    await composer.locator('[data-ui~="part:composer-input"]').click()
    await composer.locator('[contenteditable="true"]').first().fill(prompt)
    await send.click()
    let matched = false
    const deadline = Date.now() + 30_000
    while (!matched && Date.now() < deadline) {
      const request = await server.nextRequest(Math.max(1, deadline - Date.now()))
      matched =
        request.body.model === server.modelId &&
        request.body.messages.some((message) => {
          const value = message as { role?: string; content?: unknown }
          return value.role === 'user' && JSON.stringify(value.content).includes(prompt)
        })
      request.complete(matched ? replyMarker : 'Background request complete')
    }
    expect(matched, 'The intended conversation must reach the local mock provider').toBe(true)
    await expect(messages.filter({ hasText: replyMarker })).toBeVisible({ timeout: 30_000 })
    await expect(send).toBeVisible()
    let boundary: { userMessageId: string } | undefined
    await expect
      .poll(
        async () => {
          const rows = await readMessages(session.id)
          const reply = rows.find(
            (row) =>
              row.role === 'assistant' && row.status === 'success' && JSON.stringify(row.data).includes(replyMarker)
          )
          const user = rows.find((row) => row.role === 'user' && row.searchableText.includes(prompt))
          if (!reply || !user) return undefined
          expect(user.historyActions?.fork, 'Main must offer Fork at a ready user input').toBeNull()
          boundary = { userMessageId: user.id }
          return boundary
        },
        { timeout: 15_000 }
      )
      .toBeTruthy()
    await testInfo.attach('fork-boundary', {
      body: JSON.stringify({ sourceSessionId: session.id, ...boundary }),
      contentType: 'application/json'
    })

    const userInput = messages.filter({ hasText: prompt })
    await expect(userInput).toHaveCount(1)
    await userInput.hover()
    const forkButton = userInput.getByRole('button', { name: 'Fork', exact: true })
    await expect(forkButton, 'The user message toolbar must offer Fork').toBeVisible()
    await expect(forkButton).toBeEnabled()
    await forkButton.click()

    // Record what the app reports while the fork settles: a toast when the request is rejected,
    // the child session in the data API when the request succeeded but the view did not switch.
    const notifications = page.locator('[aria-label="notifications"]')
    const observed: string[] = []
    let createdChild: AgentSessionEntity | undefined
    const forkDeadline = Date.now() + 30_000
    while (Date.now() < forkDeadline) {
      if (await continueInSource.isVisible()) break
      const toast = (await notifications.allInnerTexts().catch(() => [])).join(' ').replace(/\s+/g, ' ').trim()
      if (toast && !observed.includes(`toast: ${toast}`)) observed.push(`toast: ${toast}`)
      if (!createdChild) {
        createdChild = (await listAgentSessions(agent.id)).find((item) => item.name === childName)
        if (createdChild) observed.push(`child session exists: ${createdChild.id}`)
      }
      await page.waitForTimeout(250)
    }
    await testInfo.attach('fork-observation', {
      body: JSON.stringify({ observed, console: consoleProblems.slice(-20) }, null, 2),
      contentType: 'application/json'
    })
    await expect(
      continueInSource,
      `Fork must open the child session (${observed.join('; ') || 'no toast, no child session, no console output'})`
    ).toBeVisible({ timeout: 5_000 })
    await expect(messages.filter({ hasText: prompt })).toHaveCount(1)
    await expect(
      messages.filter({ hasText: replyMarker }),
      'Only the prefix through the selected user input is copied'
    ).toHaveCount(0)
    const childRow = await revealSessionRow(childName)
    await expect(childRow).toHaveAttribute('aria-selected', 'true')
    let child: AgentSessionEntity | undefined
    await expect
      .poll(
        async () => {
          child = (await listAgentSessions(agent.id)).find((item) => item.name === childName)
          return child?.id
        },
        { timeout: 15_000 }
      )
      .toBeTruthy()
    const childMessages = await readMessages(child!.id)
    await testInfo.attach('fork-child-messages', {
      body: JSON.stringify({ childSessionId: child!.id, items: childMessages }),
      contentType: 'application/json'
    })
    expect(
      childMessages.map((row) => row.role),
      'The rebuilt child must end at the forked user input'
    ).toEqual(['user'])
    const [copiedInput] = childMessages
    expect(copiedInput.searchableText).toContain(prompt)
    expect(JSON.stringify(copiedInput.data)).not.toContain(replyMarker)
    const parts = copiedInput.data.parts ?? []
    expect(parts.filter((part) => part.type === 'data-agent-session-fork')).toEqual([
      { type: 'data-agent-session-fork', data: { sourceSessionId: session.id } }
    ])
    const sourceMessages = await readMessages(session.id)
    expect(
      sourceMessages.map((row) => row.role),
      'Forking must leave the original chat untouched'
    ).toEqual(['assistant', 'user'])
    expect(sourceMessages.some((row) => row.data.parts?.some((part) => part.type === 'data-agent-session-fork'))).toBe(
      false
    )
    await screenshot('fork-child-session')

    await continueInSource.click()
    await expect(
      messages.filter({ hasText: replyMarker }),
      'Returning to the original chat must restore the reply that follows the boundary'
    ).toBeVisible({ timeout: 30_000 })
    await expect(messages.filter({ hasText: prompt })).toHaveCount(1)
    await expect(continueInSource, 'The original chat carries no fork marker').toHaveCount(0)
    await expect(sessionRow(sessionName)).toHaveAttribute('aria-selected', 'true')
    await screenshot('fork-source-session-after-return')
  } finally {
    try {
      if (agentId) {
        const deleted = await page.evaluate(
          (agentId) =>
            window.api.ipcApi.request('ai.agent.delete_permanently', {
              agentId,
              deleteSessions: true
            }),
          agentId
        )
        expect(deleted).toMatchObject({ ok: true, data: { deleted: true } })
      }
    } finally {
      try {
        const deleted = await page.evaluate(
          (providerId) =>
            window.api.dataApi.request({
              id: `${providerId}-cleanup`,
              method: 'DELETE',
              path: `/providers/${providerId}`
            }),
          providerId
        )
        expect([200, 204, 404]).toContain(deleted.status)
        if (previous) {
          await page.evaluate(
            (value) =>
              window.api.preference.setMultiple({
                'topic.naming.enabled': value.naming,
                'agent.input.suggestions.enabled': value.suggestions
              }),
            previous
          )
        }
      } finally {
        await server.close()
      }
    }
  }
})
