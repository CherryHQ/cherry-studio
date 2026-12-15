import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import type { AgentEntity } from '@shared/data/types/agent'
import { createUniqueModelId } from '@shared/data/types/model'
import type { IpcResult } from '@shared/ipc/errors/IpcError'
import type { OutputFor } from '@shared/ipc/types'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { CUSTOM_CHAT_PROVIDER, ensureCustomChatProvider } from '../helpers/models'
import { openLaunchpad } from '../helpers/navigation'
import { closeSettings } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

const CLAUDE_PRESET_ID = 'claude'
const USE_NATIVE_CONFIGURATION = 'Use native configuration'

type ModelSelection = Pick<
  NonNullable<AgentEntity['localRuntime']>,
  'nativeModel' | 'sourceModelId' | 'sourceModelViaGateway'
>

async function openClaudeCode(page: Page): Promise<Locator> {
  // Agent services is a Settings tab (the tile opens /settings/local-agents), so a reload restores it as the
  // focused tab whose bar offers Back instead of the Launchpad button: leave it before re-entering via Launchpad.
  if (await page.locator('[data-ui~="settings.view"]:visible').first().isVisible()) await closeSettings(page)
  await openLaunchpad(page)
  await page
    .locator('[data-ui~="app.content"]:visible')
    .getByRole('button', { name: /^(Agent services|Code|Code Mate)$/ })
    .last()
    .click()
  await page
    .locator('[data-ui~="code.navigation"]:visible')
    .getByRole('button', { name: /^Claude Code(?:\s|$)/ })
    .first()
    .click()
  const content = page.locator('[data-ui~="code.content"]:visible')
  await expect(content.getByRole('heading', { name: 'Claude Code', exact: true, level: 1 })).toBeVisible()
  return content
}

/** Reads the Claude Code local Agent rows straight from the data layer, bypassing the UI. */
async function readClaudeAgents(page: Page): Promise<AgentEntity[]> {
  return page.evaluate(async (presetId) => {
    const response = await window.api.dataApi.request({
      id: 'mp-93-claude-code-agents',
      method: 'GET',
      path: '/agents',
      params: { limit: 500 }
    })
    if (response.status !== 200) throw new Error(`GET /agents returned ${response.status}`)
    return (response.data as { items: AgentEntity[] }).items.filter(
      (agent) => agent.type === 'local' && agent.localRuntime?.presetId === presetId
    )
  }, CLAUDE_PRESET_ID)
}

const selectionOf = (runtime: AgentEntity['localRuntime']): ModelSelection => ({
  nativeModel: runtime?.nativeModel,
  sourceModelId: runtime?.sourceModelId,
  sourceModelViaGateway: runtime?.sourceModelViaGateway
})

const describeBindings = (agents: AgentEntity[]) =>
  agents.map(({ id, localRuntime }) => ({ id, ...selectionOf(localRuntime) }))

/** Narrows the model list to the mock model so its provider group and row are always rendered. */
async function searchMockModel(content: Locator, model: string): Promise<{ group: Locator; row: Locator }> {
  const models = content.locator('section[aria-labelledby="local-agent-model-label"]')
  await models.getByRole('button', { name: 'Search', exact: true }).click()
  await models.getByRole('textbox', { name: 'Search models...', exact: true }).fill(model)
  const group = models.getByRole('button', { name: CUSTOM_CHAT_PROVIDER, exact: true })
  const row = models.getByRole('button', { name: model, exact: true })
  await expect(group).toBeVisible()
  await expect(row).toBeVisible()
  return { group, row }
}

export async function mp93CliProviderModelBinding(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const model = app.config.customProvider.chatModel
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const evidence: Record<string, unknown> = {}
  let agentsBefore: AgentEntity[] | undefined

  testInfo.annotations.push({
    type: 'uncovered',
    description:
      'Agent services lists provider models for Claude Code without an endpoint-type hint and switches models without an impact prompt; the legacy Code page hints (code.add_provider_hint_*) no longer exist.'
  })

  const providerId = await ensureCustomChatProvider(app, page)
  const expectedSourceModelId = createUniqueModelId(providerId, model)
  try {
    const content = await openClaudeCode(page)
    const models = content.locator('section[aria-labelledby="local-agent-model-label"]')
    await expect(models).toBeVisible()
    await models.scrollIntoViewIfNeeded()
    agentsBefore = await readClaudeAgents(page)
    evidence.before = describeBindings(agentsBefore)

    // An earlier case may have left the same model bound: clear it through the UI so the selection
    // below is a real transition whose persistence this case actually proves.
    const useNative = models.getByRole('button', { name: USE_NATIVE_CONFIGURATION, exact: true })
    await expect(useNative).toBeVisible()
    if (agentsBefore.some((agent) => agent.localRuntime?.sourceModelId)) {
      await expect(useNative).toHaveAttribute('aria-pressed', 'false')
      await useNative.click()
      await expect(useNative).toHaveAttribute('aria-pressed', 'true')
      await expect
        .poll(async () => (await readClaudeAgents(page)).some((agent) => agent.localRuntime?.sourceModelId))
        .toBe(false)
    }

    const { group, row } = await searchMockModel(content, model)
    await expect(group).toHaveAttribute('aria-expanded', 'true')
    await expect(row).toHaveAttribute('aria-pressed', 'false')
    await row.click()
    await expect(row).toHaveAttribute('aria-pressed', 'true')

    // The saved binding must reach the data layer, not only the selected row.
    await expect
      .poll(async () =>
        (await readClaudeAgents(page)).some((agent) => agent.localRuntime?.sourceModelId === expectedSourceModelId)
      )
      .toBe(true)
    const bound = (await readClaudeAgents(page)).find(
      (agent) => agent.localRuntime?.sourceModelId === expectedSourceModelId
    )!
    expect(bound.localRuntime).toMatchObject({ sourceModelViaGateway: true })
    expect(bound.localRuntime?.nativeModel).toBeUndefined()
    evidence.saved = describeBindings([bound])
    await screenshot('MP-93 provider model bound before reload')

    // Re-enter the page: the data layer and the UI must both still show the saved binding.
    await page.reload()
    const reentered = await openClaudeCode(page)
    const reloadedAgents = await readClaudeAgents(page)
    const reloaded = reloadedAgents.find((agent) => agent.id === bound.id)
    evidence.afterReload = describeBindings(reloadedAgents.filter((agent) => agent.id === bound.id))
    expect(reloaded, 'The Claude Code Agent carrying the binding must survive a page reload').toBeDefined()
    expect(selectionOf(reloaded!.localRuntime)).toEqual(selectionOf(bound.localRuntime))
    const again = await searchMockModel(reentered, model)
    await expect(again.group).toHaveAttribute('aria-expanded', 'true')
    await expect(again.row).toHaveAttribute('aria-pressed', 'true')
    await screenshot('MP-93 provider model binding retained after reload')
  } finally {
    await testInfo.attach('MP-93 binding evidence', {
      body: JSON.stringify(evidence, null, 2),
      contentType: 'application/json'
    })
    // Clean up only once the baseline is known, so a failure before that never touches existing Agents.
    const baseline = agentsBefore
    if (baseline) {
      const remaining = await readClaudeAgents(page)
      for (const { id } of remaining.filter((agent) => !baseline.some((before) => before.id === agent.id))) {
        const deleted = (await page.evaluate(
          (agentId) => window.api.ipcApi.request('ai.agent.delete', { agentId, deleteSessions: true }),
          id
        )) as IpcResult<OutputFor<'ai.agent.delete'>>
        expect(deleted.ok && deleted.data.deleted, `Claude Code Agent ${id} created by MP-93 must be removed`).toBe(
          true
        )
      }
      for (const previous of baseline) {
        const selection = selectionOf(previous.localRuntime)
        const restored = (await page.evaluate(
          ({ agentId, selection }) =>
            window.api.ipcApi.request('ai.local_agents.select_model', {
              agentId,
              nativeModel: selection.sourceModelId ? undefined : selection.nativeModel,
              sourceModelId: selection.sourceModelId,
              sourceModelViaGateway: selection.sourceModelId ? true : undefined
            }),
          { agentId: previous.id, selection }
        )) as IpcResult<OutputFor<'ai.local_agents.select_model'>>
        expect(restored.ok, `The previous Claude Code binding of ${previous.id} must be restored`).toBe(true)
      }
    }
  }
}
