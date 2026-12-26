import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { LatestAgentSessionResponse } from '@shared/data/api/schemas/agentSessions'
import type { CursorPaginationResponse } from '@shared/data/api/types'
import { formatShortcutDisplay, type ShortcutBinding } from '@shared/utils/shortcut'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { createAgent, selectAgentWorkspace, startNewAgentTask } from '../helpers/agents'
import { ensureCustomChatProvider } from '../helpers/models'
import { closeSettings, openSettingsSection } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

export async function agentRuntimeMessages(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const original = await page.evaluate(async () => ({
    send: await window.api.preference.get('chat.input.send_message_shortcut'),
    newline: await window.api.preference.get('chat.input.newline_shortcut'),
    steer: await window.api.preference.get('chat.input.steer_shortcut')
  }))
  const mac = app.record.platform === 'macos'
  const combinations: ShortcutBinding[] = [
    ['Enter'],
    ['Shift', 'Enter'],
    ['CommandOrControl', 'Enter'],
    ['Alt', 'Enter'],
    ...(mac ? [['Ctrl', 'Enter'] as ShortcutBinding] : [])
  ]
  const keys = (label: string) => {
    const binding = combinations.find((candidate) => formatShortcutDisplay(candidate, mac) === label)
    expect(binding, `Unknown shortcut displayed in settings: ${label}`).toBeDefined()
    return binding!
      .map((key) => (key === 'CommandOrControl' ? (mac ? 'Meta' : 'Control') : key === 'Ctrl' ? 'Control' : key))
      .join('+')
  }
  const name = app.resourceName('Runtime messages')
  const view = page.locator('[data-ui~="agent.view"]:visible').first()
  const composerSlot = view.locator('[data-ui~="chat.composer"]').filter({ visible: true })
  const composer = composerSlot.locator('[data-ui~="part:composer-input"] [contenteditable="true"]').first()
  const messages = view.locator('[data-ui~="chat.message"]')
  const completed = view.getByTestId('completed-process-trigger')
  const history = async () => {
    const result = await page.evaluate(async (name) => {
      const agents = await window.api.dataApi.request({
        id: 'mp144-agents',
        method: 'GET',
        path: '/agents',
        params: { limit: 500 }
      })
      if (agents.status !== 200) throw new Error('Cannot read runtime-message Agent')
      const agent = (agents.data as { items: { id: string; name: string }[] }).items.find((item) => item.name === name)
      if (!agent) throw new Error('Runtime-message Agent is missing')
      const latest = await window.api.dataApi.request({
        id: 'mp144-session',
        method: 'GET',
        path: '/agent-sessions/latest',
        params: { agentId: agent.id }
      })
      if (latest.status !== 200) throw new Error('Cannot read runtime-message session')
      const session = (latest.data as LatestAgentSessionResponse).session
      if (!session) throw new Error('Runtime-message session is missing')
      return window.api.dataApi.request({
        id: 'mp144-history',
        method: 'GET',
        path: `/agent-sessions/${session.id}/messages`,
        params: { limit: 200 }
      })
    }, name)
    expect(result.status).toBe(200)
    const data = result.data as CursorPaginationResponse<AgentSessionMessageEntity>
    expect(data.nextCursor, 'The short test conversation must fit in one history page').toBeUndefined()
    return data.items.reverse()
  }
  let labels: string[] = []
  try {
    await openSettingsSection(page, 'Appearance')
    for (const role of ['send', 'newline', 'steer']) {
      labels.push((await page.locator(`#setting-appearance-${role}-shortcuts [role="combobox"]`).innerText()).trim())
    }
    expect(new Set(labels).size).toBe(3)
    await testInfo.attach('MP-144 original shortcut bindings and model source', {
      body: JSON.stringify({ original, displayed: labels, modelSource: 'local mock model' }),
      contentType: 'application/json'
    })
    await page.locator('#setting-appearance-send-shortcuts').scrollIntoViewIfNeeded()
    await screenshot('MP-144 input shortcut bindings')
    const providerId = await ensureCustomChatProvider(app, page)
    await closeSettings(page)
    await createAgent(page, {
      name,
      runtime: 'Pi',
      permission: 'Full Access',
      providerId,
      model: app.config.customProvider.chatModel
    })
    await page.evaluate(({ path, name }) => window.api.ipcApi.request('ai.agent.workspace.register', { path, name }), {
      path: app.paths.workspace,
      name: app.workspaceName
    })
    await selectAgentWorkspace(app, page)
    // The agent name is stable across runs, so a task from an earlier run may still hold messages:
    // start a fresh one before asserting on an empty history.
    await startNewAgentTask(page, name)
    await selectAgentWorkspace(app, page)

    const send = async (text: string, key = keys(labels[0])) => {
      await composer.fill(text)
      await composer.press(key)
    }
    const slow = async (marker: string) => {
      await send(
        `First output ${marker}_START. Then use your shell tool to run exactly: sleep 35. After the tool finishes output ${marker}_END. Do not skip the tool or simulate its result.`
      )
      const liveProcess = view.getByTestId('live-tool-group')
      await expect(liveProcess).toBeVisible({ timeout: 60_000 })
      // A running tool group renders collapsed by default, so its tool rows are not mounted until expanded.
      const liveProcessHeader = liveProcess.getByTestId('live-tool-group-header')
      if ((await liveProcessHeader.getAttribute('aria-expanded')) !== 'true') await liveProcessHeader.click()
      await expect(liveProcessHeader).toHaveAttribute('aria-expanded', 'true')
      const command = liveProcess
        .getByTestId('live-tool-group-content')
        .getByTestId('tool-command-preview')
        .filter({ hasText: /^sleep 35$/ })
      await expect(command).toBeVisible({ timeout: 30_000 })
      await expect(view.getByRole('button', { name: 'Pause', exact: true })).toBeVisible({ timeout: 30_000 })
      await expect(completed).toHaveCount(0)
    }
    await composer.fill('MP144 newline first')
    await composer.press(keys(labels[1]))
    await composer.pressSequentially('MP144 newline second')
    expect(await composer.innerText()).toMatch(/MP144 newline first\n+MP144 newline second/)
    await expect(messages).toHaveCount(0)
    await slow('MP144_QUEUE')
    const queued = 'MP144 queued summary: reply with MP144_QUEUE_ACK only.'
    await send(queued)
    const queue = view.getByRole('button', { name: /^Queued \(/ })
    await expect(queue).toHaveText('Queued (1)')
    await queue.click()
    await expect(view.getByText(queued, { exact: true })).toBeVisible()
    await expect(messages.filter({ hasText: queued })).toHaveCount(0)
    await expect(completed).toHaveCount(0)
    await screenshot('MP-144 follow-up queued during active turn')
    await expect(messages.filter({ hasText: queued })).toHaveCount(1, { timeout: 120_000 })
    await expect(view.getByRole('button', { name: 'Pause', exact: true })).toBeHidden({ timeout: 120_000 })
    await expect(queue).toBeHidden()
    await expect(messages.filter({ hasText: queued })).toHaveCount(1)
    await expect(messages.filter({ hasText: 'MP144_QUEUE_ACK' }).last()).toBeVisible()
    const firstTurn = await history()
    const firstEnd = firstTurn.findIndex(
      (message) => message.role === 'assistant' && message.searchableText.includes('MP144_QUEUE_END')
    )
    expect(firstEnd).toBeGreaterThan(-1)
    expect(firstEnd).toBeLessThan(
      firstTurn.findIndex((message) => message.role === 'user' && message.searchableText === queued)
    )

    await startNewAgentTask(page, name)
    await selectAgentWorkspace(app, page)
    await slow('MP144_STEER')
    const steer = 'MP144 steer now: acknowledge MP144_STEER_ACK in this turn before finishing the original task.'
    await send(steer, keys(labels[2]))
    await expect(messages.filter({ hasText: steer })).toHaveCount(1)
    await expect(queue).toBeHidden()
    await expect(view.getByRole('button', { name: 'Pause', exact: true })).toBeVisible()
    await expect(completed).toHaveCount(0)
    await screenshot('MP-144 steer injected into running conversation')

    const first = 'MP144 preserve queued original A'
    const second = 'MP144 queued original B'
    const edited = 'MP144 edited target B: reply MP144_EDIT_ACK'
    await send(first)
    await send(second)
    await expect(queue).toHaveText('Queued (2)')
    if ((await queue.getAttribute('aria-expanded')) === 'false') await queue.click()
    const row = (text: string) =>
      view.getByText(text, { exact: true }).filter({ visible: true }).locator('..').locator('..')
    await row(first).hover()
    await row(first).getByRole('button', { name: 'Edit', exact: true }).click()
    await expect(composer).toHaveText(first)
    await composerSlot.getByRole('button', { name: 'Cancel editing', exact: true }).click()
    await expect(composer).toHaveText('')
    await expect(row(first).getByText('Editing', { exact: true })).toHaveCount(0)
    await expect(queue).toHaveText('Queued (2)')
    await row(second).hover()
    await row(second).getByRole('button', { name: 'Edit', exact: true }).click()
    await expect(composer).toHaveText(second)
    await send(edited)
    await expect
      .soft(queue, 'Cancelling A and saving B must preserve both queued messages')
      .toHaveText('Queued (2)', { timeout: 1_000 })
    await expect
      .soft(view.getByText(first, { exact: true }), 'Original queued content must not disappear')
      .toBeVisible({ timeout: 1_000 })
    await expect(view.getByText(edited, { exact: true })).toBeVisible()
    await expect(view.getByText(second, { exact: true })).toHaveCount(0)
    await screenshot('MP-144 queued edit cancelled then next target saved')
    await expect(messages.filter({ hasText: 'MP144_STEER_ACK' }).filter({ hasNotText: steer }).last()).toBeVisible({
      timeout: 120_000
    })
    // A completed turn can briefly hide Pause before the next queued turn starts.
    await expect(messages.filter({ hasText: 'MP144_EDIT_ACK' }).filter({ hasNotText: edited }).last()).toBeVisible({
      timeout: 120_000
    })
    await expect(view.getByRole('button', { name: 'Pause', exact: true })).toBeHidden({ timeout: 120_000 })
    const steerHistory = await history()
    const acknowledgement = steerHistory.findIndex(
      (message) => message.role === 'assistant' && message.searchableText.includes('MP144_STEER_ACK')
    )
    const end = steerHistory.findIndex(
      (message) => message.role === 'assistant' && message.searchableText.includes('MP144_STEER_END')
    )
    expect(acknowledgement).toBeGreaterThan(-1)
    expect(end).toBeGreaterThanOrEqual(acknowledgement)
    const delivered = steerHistory.filter((message) => message.role === 'user').map((message) => message.searchableText)
    expect(
      delivered.filter((text) => text === first),
      'Preserved queue A must be delivered exactly once'
    ).toHaveLength(1)
    expect(delivered.filter((text) => text === edited)).toHaveLength(1)
    expect(delivered).not.toContain(second)
    expect(delivered.indexOf(first)).toBeLessThan(delivered.indexOf(edited))

    await openSettingsSection(page, 'Appearance')
    const steerSelect = page.locator('#setting-appearance-steer-shortcuts [role="combobox"]')
    await steerSelect.click()
    const conflict = page.getByRole('option', { name: labels[0], exact: true })
    await expect(conflict, 'The send binding must be excluded from steer choices').toHaveCount(0)
    testInfo.annotations.push({
      type: 'uncovered',
      description: 'Composer shortcuts exclude conflicting bindings; no rejected-selection warning path is available.'
    })
    await screenshot('MP-144 conflicting shortcut excluded')
    await page.keyboard.press('Escape')
    await expect(steerSelect).toHaveText(labels[2])
    await expect(page.locator('#setting-appearance-send-shortcuts [role="combobox"]')).toHaveText(labels[0])
    await expect(page.locator('#setting-appearance-newline-shortcuts [role="combobox"]')).toHaveText(labels[1])
  } finally {
    const stop = view.getByRole('button', { name: 'Pause', exact: true })
    if (await stop.isVisible().catch(() => false)) await stop.click()
    await page.evaluate(
      ({ send, newline, steer }) =>
        window.api.preference.setMultiple({
          'chat.input.send_message_shortcut': send,
          'chat.input.newline_shortcut': newline,
          'chat.input.steer_shortcut': steer
        }),
      original
    )
  }
}
