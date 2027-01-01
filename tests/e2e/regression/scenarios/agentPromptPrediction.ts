import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import type { LatestAgentSessionResponse } from '@shared/data/api/schemas/agentSessions'
import type { AgentEntity } from '@shared/data/types/agent'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { setOwnedMainWindowFocus } from '../../../../scripts/e2e/regression/debugBridge'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer, type MockChatRequest } from '../../../helpers/http/mockChatServer'
import { createAgent, startNewAgentTask } from '../helpers/agents'
import { ensureCustomChatProvider } from '../helpers/models'
import { readActiveRoute } from '../helpers/navigation'
import { closeSettings, openSettingsSection } from '../helpers/settings'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'

/** The runtime delivers the prediction instruction as the last user message of its own model request. */
const SUGGESTION_MARKER = '[SUGGESTION MODE:'
const SUGGESTION_LABEL = 'Prompt prediction'

type ChatMessage = { role?: string; content?: unknown }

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

/**
 * MP-212: Agent input prompt prediction.
 *
 * Settings → General owns the "Prompt prediction" switch (Appearance no longer has it); it is turned on.
 * A Pi Agent session completes two scripted turns through the loopback mock model: the runtime then asks
 * the model for the next prompt in a request of its own, and the composer shows the reply as ghost text with a
 * clickable Tab badge. Clicking the badge with the mouse fills the draft without sending and the draft stays
 * editable; clearing it brings the prediction back, as does reopening the session after switching to another
 * task. Tab fills it too, and Escape dismisses the prediction for that reply across clearing and switching.
 * A further reply gets its own prediction, and turning the switch off stops the predictions.
 *
 * The runtime predicts only once the conversation holds two Agent replies, so the first prediction follows
 * the second turn.
 */
export async function agentPromptPrediction(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const server = await startMockChatServer()
  const agentName = app.resourceName(SUGGESTION_LABEL)
  const prediction = 'Run the MP212 checks again'
  const nextPrediction = 'Commit the MP212 changes'
  const turns = [
    { text: 'MP212 ping one', reply: 'MP212-PONG-ONE' },
    { text: 'MP212 ping two', reply: 'MP212-PONG-TWO' },
    { text: 'MP212 ping three', reply: 'MP212-PONG-THREE' },
    { text: 'MP212 ping four', reply: 'MP212-PONG-FOUR' }
  ] as const
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push(
    {
      type: 'data-source',
      description:
        'Loopback mock chat server scripts the four Agent replies and the two prediction replies; real Electron UI, ' +
        'Pi runtime, main-process prediction gating (focused interaction window, two completed replies), the ' +
        'per-session suggestion cache and Settings → General.'
    },
    {
      type: 'uncovered',
      description:
        'Step 6 is exercised through Settings → General. The Prompt prediction switch rendered on the suggestion ' +
        'itself is checked for presence only; toggling it off from there is not exercised.'
    },
    {
      type: 'uncovered',
      description:
        'Prediction wording: the mock model returns scripted text, so a real model choosing the next prompt, or ' +
        'staying silent when no next step is obvious, is not exercised. What is verified: the request carries the ' +
        'conversation plus the prediction instruction, and its text reaches the composer unchanged.'
    }
  )
  const view = page.locator('[data-ui~="agent.view"]:visible').first()
  const composerSlot = view.locator('[data-ui~="chat.composer"]').filter({ visible: true })
  const composer = composerSlot.locator('[data-ui~="part:composer-input"] [contenteditable="true"]').first()
  /** Clears the composer draft through select-all + Backspace; Playwright's fill('') can leave the ProseMirror draft behind on macOS, so retry. */
  const clearComposer = async () => {
    await expect(async () => {
      await composer.press('ControlOrMeta+a')
      await composer.press('Backspace')
      await expect(composer).toHaveText('', { timeout: 1_000 })
    }).toPass({ timeout: 15_000, intervals: [500, 1000, 2000] })
  }
  const send = composerSlot.getByRole('button', { name: 'Send', exact: true })
  const pause = view.getByRole('button', { name: 'Pause', exact: true })
  const messages = view.locator('[data-ui~="chat.message"]:visible')
  const userMessages = messages.filter({ hasText: 'MP212 ping' })
  const assistantMessages = messages.filter({ hasText: 'MP212-PONG' })
  const tabBadge = composerSlot.getByRole('button', { name: 'Tab', exact: true })
  const suggestionSwitch = composerSlot.getByRole('switch', { name: SUGGESTION_LABEL, exact: true })
  const ghost = (text: string) => composerSlot.getByText(text, { exact: true })
  const sessionList = () => page.getByTestId('resource-list-session').filter({ visible: true }).last()
  const agentGroup = () =>
    view
      .locator('div[class~="group/resource-list-group"]')
      .filter({ has: page.getByRole('button', { name: agentName, exact: true }) })
      .filter({ has: page.getByRole('button', { name: 'New task', exact: true, includeHidden: true }) })
  const original = await page.evaluate(async () => ({
    suggestions: await window.api.preference.get('agent.input.suggestions.enabled'),
    naming: await window.api.preference.get('topic.naming.enabled')
  }))
  /** Waits for the chat request that satisfies `match`; other requests are recorded, not answered. */
  const skipped: string[] = []
  const requestWhere = async (
    match: (request: MockChatRequest) => boolean,
    label: string,
    timeoutMs: number
  ): Promise<MockChatRequest> => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error(`Timed out waiting for the chat request carrying "${label}"`)
      const request = await server.nextRequest(remaining)
      if (match(request)) return request
      skipped.push(`${request.body.stream ? 'stream' : 'json'} ${lastUserText(request).slice(0, 80)}`)
    }
  }
  /** The turn request whose last user message carries the user's `text`. */
  const requestFor = (text: string, timeoutMs: number) =>
    requestWhere((request) => lastUserText(request).includes(text), text, timeoutMs)
  /** The runtime's own prediction request; its instruction is never committed to the conversation. */
  const predictionRequestFor = (timeoutMs: number) =>
    requestWhere(
      (request) => JSON.stringify(request.body.messages).includes(SUGGESTION_MARKER),
      SUGGESTION_MARKER,
      timeoutMs
    )
  /** The prediction starts only if the interaction window is focused when the reply ends. */
  const focusWindow = async () => {
    await setOwnedMainWindowFocus(app.record, true)
    await expect.poll(() => page.evaluate(() => document.hasFocus()), { timeout: 10_000 }).toBe(true)
  }
  /** Sends `text` in the current task and answers its model request with `reply`. */
  const turn = async (text: string, reply: string) => {
    await composer.fill(text)
    await send.click()
    const request = await requestFor(text, 120_000)
    await focusWindow()
    request.complete(reply)
    await expect(view.getByText(reply)).toBeVisible({ timeout: 60_000 })
    await expect(pause).toBeHidden({ timeout: 60_000 })
  }
  const latestSessionId = async (): Promise<string | null> =>
    page.evaluate(async (name) => {
      const agents = await window.api.dataApi.request({
        id: 'mp212-agents',
        method: 'GET',
        path: '/agents',
        params: { limit: 500 }
      })
      if (agents.status !== 200) throw new Error(`Cannot list Agents (${agents.status})`)
      const agent = ((agents.data as { items: AgentEntity[] } | undefined)?.items ?? []).find(
        (item) => item.name === name
      )
      if (!agent) return null
      const latest = await window.api.dataApi.request({
        id: 'mp212-latest-session',
        method: 'GET',
        path: '/agent-sessions/latest',
        params: { agentId: agent.id }
      })
      if (latest.status !== 200) throw new Error(`Cannot read the latest Agent session (${latest.status})`)
      return (latest.data as LatestAgentSessionResponse).session?.id ?? null
    }, agentName)
  /** Opens the Agent's group and clicks the row of `sessionId`, as a user returning to a task does. */
  const openSession = async (sessionId: string) => {
    const group = agentGroup()
    await revealVirtualized(page, sessionList().getByRole('listbox'), group)
    await expect(group).toHaveCount(1)
    await group.hover()
    const expand = group.getByRole('button', { name: 'Expand', exact: true })
    if (await expand.isVisible()) await expand.click()
    const row = sessionList().locator(
      `[data-testid="agent-session-row"][id="resource-list-option-${encodeURIComponent(sessionId)}"]`
    )
    await revealVirtualized(page, sessionList().getByRole('listbox'), row)
    await row.click()
    await expect(row).toHaveAttribute('aria-selected', 'true')
  }
  let providerId: string | undefined
  try {
    // A naming request would carry the user's text to the mock server outside the scripted turns.
    await page.evaluate(() => window.api.preference.set('topic.naming.enabled', false))

    // Step 1: Settings → General owns the switch; Appearance no longer lists it.
    await openSettingsSection(page, 'Appearance')
    const settingsView = page.locator('[data-ui~="settings.view"]:visible')
    const settingsSwitch = () => settingsView.getByRole('switch', { name: SUGGESTION_LABEL, exact: true })
    await expect.poll(async () => (await readActiveRoute(page))?.pathname).toBe('/settings/appearance')
    await expect(settingsView.locator('[id^="setting-appearance-"]').first()).toBeVisible()
    await expect(settingsSwitch(), 'Appearance must no longer own the Prompt prediction switch').toHaveCount(0)
    await openSettingsSection(page, 'General')
    const row = page.locator('#setting-general-prompt-prediction')
    await expect.poll(async () => (await readActiveRoute(page))?.pathname).toBe('/settings/general')
    await expect(row).toBeVisible()
    await expect(row).toContainText(SUGGESTION_LABEL)
    await expect(settingsSwitch()).toHaveCount(1)
    const generalSwitch = row.getByRole('switch')
    if ((await generalSwitch.getAttribute('aria-checked')) !== 'true') await generalSwitch.click()
    await expect(generalSwitch).toHaveAttribute('aria-checked', 'true')
    await expect
      .poll(() => page.evaluate(() => window.api.preference.get('agent.input.suggestions.enabled')))
      .toBe(true)
    await row.scrollIntoViewIfNeeded()
    await screenshot('MP-212 Settings General prompt prediction switch')

    providerId = await ensureCustomChatProvider(app, page)
    const serverAnthropicBaseUrl = server.baseUrl.replace(/\/v1$/, '')
    const repointed = await page.evaluate(
      async ({ providerId, baseUrl, anthropicBaseUrl }) => {
        const updated = await window.api.dataApi.request({
          id: 'mp212-endpoint',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: {
            endpointConfigs: {
              'openai-chat-completions': { baseUrl },
              'anthropic-messages': { baseUrl: anthropicBaseUrl }
            }
          }
        })
        return updated.status
      },
      { providerId, baseUrl: server.baseUrl, anthropicBaseUrl: serverAnthropicBaseUrl }
    )
    expect(repointed, 'The case provider must point at the loopback mock chat server').toBe(200)
    await closeSettings(page)
    await createAgent(page, {
      name: agentName,
      runtime: 'Pi',
      permission: 'Full Access',
      providerId,
      model: app.config.customProvider.chatModel
    })
    await expect(messages).toHaveCount(0)

    // Step 2: two completed replies, then the runtime's own prediction request fills the composer ghost.
    await turn(turns[0].text, turns[0].reply)
    await turn(turns[1].text, turns[1].reply)
    const predictionRequest = await predictionRequestFor(60_000)
    const predictionMessages = predictionRequest.body.messages as ChatMessage[]
    const transcript = JSON.stringify(predictionMessages)
    expect(
      predictionMessages.some(
        (message) => message.role === 'user' && contentText(message.content).includes(SUGGESTION_MARKER)
      ),
      'The prediction instruction must reach the model as a user message'
    ).toBe(true)
    expect(transcript).toContain('Suggest what the user might naturally type next')
    expect(transcript, 'The prediction must be derived from the conversation').toContain(turns[0].text)
    expect(transcript).toContain(turns[0].reply)
    expect(transcript).toContain(turns[1].reply)
    predictionRequest.complete(prediction)
    await expect(ghost(prediction)).toBeVisible({ timeout: 30_000 })
    await expect(tabBadge).toBeVisible()
    await expect(suggestionSwitch).toBeAttached()
    await expect(composer, 'The prediction is an overlay, not draft text').toHaveText('')
    await expect(userMessages).toHaveCount(2)
    await expect(assistantMessages).toHaveCount(2)
    const firstSession = await latestSessionId()
    expect(firstSession, 'The Agent session must exist after its first turn').toBeTruthy()
    await testInfo.attach('MP-212 prediction request', {
      body: JSON.stringify(
        {
          predictionRequest: {
            stream: predictionRequest.body.stream,
            roles: predictionMessages.map((message) => message.role),
            toolCount: Array.isArray(predictionRequest.body.tools) ? predictionRequest.body.tools.length : 0
          },
          displayed: prediction,
          skippedRequests: skipped
        },
        null,
        2
      ),
      contentType: 'application/json'
    })
    await screenshot('MP-212 prediction shown after the reply')

    // Step 3: the mouse click on the Tab badge fills the draft without sending; the draft stays editable.
    await tabBadge.click()
    await expect(composer).toHaveText(prediction)
    await expect(tabBadge).toHaveCount(0)
    await expect(userMessages, 'Clicking Tab fills the draft without sending').toHaveCount(2)
    await expect(messages.filter({ hasText: prediction })).toHaveCount(0)
    await composer.pressSequentially(' now')
    await expect(composer).toHaveText(`${prediction} now`)

    // Step 5: clearing the draft restores the prediction.
    await clearComposer()
    await expect(ghost(prediction)).toBeVisible()
    await expect(tabBadge).toBeVisible()

    // Step 4: the Tab key fills the draft as well.
    await composer.press('Tab')
    await expect(composer).toHaveText(prediction)
    await expect(tabBadge).toHaveCount(0)
    await expect(userMessages, 'Tab fills the draft without sending').toHaveCount(2)
    await clearComposer()
    await expect(ghost(prediction)).toBeVisible()
    await expect(tabBadge).toBeVisible()

    // Step 5: switching to another task and coming back restores the same prediction.
    await startNewAgentTask(page, agentName)
    await expect(messages).toHaveCount(0)
    await expect(tabBadge).toHaveCount(0)
    await openSession(firstSession!)
    await expect(view.getByText(turns[1].reply)).toBeVisible()
    await expect(ghost(prediction)).toBeVisible({ timeout: 30_000 })
    await expect(tabBadge).toBeVisible()
    await expect(composer).toHaveText('')
    await screenshot('MP-212 prediction restored after switching tasks')

    // Step 4: Escape dismisses the prediction for that reply; clearing or switching does not bring it back.
    await composer.press('Escape')
    await expect(tabBadge).toHaveCount(0)
    await expect(ghost(prediction)).toHaveCount(0)
    await expect(composer).toHaveText('')
    await composer.fill('x')
    await clearComposer()
    await expect(tabBadge, 'Clearing the draft must not revive a dismissed prediction').toHaveCount(0)
    await startNewAgentTask(page, agentName)
    await openSession(firstSession!)
    await expect(view.getByText(turns[1].reply)).toBeVisible()
    await expect(composer).toHaveText('')
    // A restore would be served from a new prediction request; none may be made for a dismissed reply.
    expect(
      await server.nextRequest(2_000).then(
        () => 'received',
        () => 'none'
      ),
      'A dismissed prediction must not be requested again for that reply'
    ).toBe('none')
    await expect(tabBadge, 'Escape keeps the prediction dismissed for that reply').toHaveCount(0)
    await expect(ghost(prediction)).toHaveCount(0)

    // Step 6: a new reply gets its own prediction; turning the switch off stops the predictions.
    await turn(turns[2].text, turns[2].reply)
    const nextRequest = await predictionRequestFor(60_000)
    expect(JSON.stringify(nextRequest.body.messages)).toContain(turns[2].reply)
    nextRequest.complete(nextPrediction)
    await expect(ghost(nextPrediction)).toBeVisible({ timeout: 30_000 })
    await openSettingsSection(page, 'General')
    const generalRow = page.locator('#setting-general-prompt-prediction')
    const offSwitch = generalRow.getByRole('switch')
    await offSwitch.click()
    await expect(offSwitch).toHaveAttribute('aria-checked', 'false')
    await expect
      .poll(() => page.evaluate(() => window.api.preference.get('agent.input.suggestions.enabled')))
      .toBe(false)
    await generalRow.scrollIntoViewIfNeeded()
    await screenshot('MP-212 Settings General prompt prediction switched off')
    await closeSettings(page)
    await expect(view.getByText(turns[2].reply)).toBeVisible()
    await expect(tabBadge).toHaveCount(0)
    await turn(turns[3].text, turns[3].reply)
    await expect(tabBadge).toHaveCount(0)
    await expect(ghost(nextPrediction)).toHaveCount(0)
    expect(
      await server.nextRequest(3_000).then(
        () => 'received',
        () => 'none'
      ),
      'No prediction request may reach the model once the switch is off'
    ).toBe('none')
    await expect(composer).toHaveText('')
  } finally {
    const cleanupErrors: string[] = []
    try {
      if (await pause.isVisible().catch(() => false)) await pause.click()
      if (providerId) {
        const { baseUrl, anthropicBaseUrl } = app.config.customProvider
        cleanupErrors.push(
          ...(await page
            .evaluate(
              async ({ providerId, baseUrl, anthropicBaseUrl }) => {
                const updated = await window.api.dataApi.request({
                  id: 'mp212-restore-endpoint',
                  method: 'PATCH',
                  path: `/providers/${providerId}`,
                  body: {
                    endpointConfigs: {
                      'openai-chat-completions': { baseUrl },
                      'anthropic-messages': { baseUrl: anthropicBaseUrl }
                    }
                  }
                })
                return updated.status === 200 ? [] : [`Cannot restore the provider endpoint (${updated.status})`]
              },
              { providerId, baseUrl, anthropicBaseUrl }
            )
            .catch((error: unknown) => [`Cannot restore the provider endpoint: ${String(error)}`]))
        )
      }
      cleanupErrors.push(
        ...(await page
          .evaluate(
            ({ suggestions, naming }) =>
              window.api.preference.setMultiple({
                'agent.input.suggestions.enabled': suggestions,
                'topic.naming.enabled': naming
              }),
            original
          )
          .then(
            () => [],
            (error: unknown) => [`Cannot restore the preferences: ${String(error)}`]
          ))
      )
    } finally {
      await server.close()
    }
    expect.soft(cleanupErrors, 'Case cleanup must leave the provider and preferences as it found them').toEqual([])
  }
}
