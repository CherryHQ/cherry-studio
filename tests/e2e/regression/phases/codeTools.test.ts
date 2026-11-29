import { once } from 'node:events'
import { mkdirSync, realpathSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { join } from 'node:path'

import type { Locator, Page } from '@playwright/test'

import { createUniqueModelId } from '@shared/data/types/model'
import type { IpcResult } from '@shared/ipc/errors/IpcError'
import type { OutputFor } from '@shared/ipc/types'
import { redactSecretText } from '@shared/utils/redaction'

import { caseDefinition } from '../../../../scripts/e2e/regression/cases'
import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { observeExternalResource, registerExternalResource } from '../../../../scripts/e2e/regression/externalResources'
import { createRedactor } from '../../../../scripts/e2e/regression/redaction'
import { chooseNativeFile } from '../../../../scripts/e2e/regression/systemAutomation'
import { expect, test } from '../fixture'
import { CUSTOM_CHAT_PROVIDER, ensureCustomChatProvider } from '../helpers/models'
import { openLaunchpad } from '../helpers/navigation'
import { closeSettings } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

async function openCodeTool(page: Page, name: string): Promise<void> {
  await openLaunchpad(page)
  await page
    .locator('[data-ui~="app.content"]:visible')
    .getByRole('button', { name: /^(Agent services|Code|Code Mate)$/ })
    .last()
    .click()
  await page
    .locator('[data-ui~="code.navigation"]:visible')
    .getByRole('button', { name: new RegExp(`^${name}(?:\\s|$)`) })
    .first()
    .click()
}

async function configureTool(page: Page, model: string, provider: string): Promise<void> {
  const codeView = page.locator('[data-ui~="code.view"]:visible').first()
  const providerCard: Locator = codeView
    .locator('[data-ui~="code.provider-card"]')
    .filter({ has: page.getByText(provider, { exact: true }) })
  await providerCard.scrollIntoViewIfNeeded()
  await providerCard.hover()
  const configure = providerCard.getByRole('button', { name: 'Configure', exact: true })
  await expect(configure).toBeVisible()
  await configure.click()
  const dialog = page.getByRole('dialog').last()
  await expect(dialog).toBeVisible()
  const selectModel = dialog.getByRole('button', { name: 'Model Selection', exact: true })
  await expect(selectModel).toBeVisible()
  await selectModel.click()
  const search = dialog.getByRole('textbox').last()
  if (await search.isVisible().catch(() => false)) await search.fill(model)
  await page.getByRole('option').filter({ hasText: model }).first().click()
  const save = dialog.getByRole('button', { name: 'Save', exact: true })
  await dialog.getByRole('button', { name: (await save.isEnabled()) ? 'Save' : 'Cancel', exact: true }).click()
  await expect(dialog).toBeHidden()
  await providerCard.hover()
  const disable = providerCard.getByRole('button', { name: 'Disable', exact: true })
  if (await disable.isVisible()) await disable.click()
  const enable = providerCard.getByRole('button', { name: 'Enable', exact: true }).first()
  await enable.click()
  await expect(disable).toBeAttached()
}

async function launchWithWorkspace(app: RegressionApp, page: Page, openTerminal: Locator): Promise<void> {
  const workspace =
    app.record.platform === 'windows' ? join(app.paths.workspace, 'code tools {literal}') : app.paths.workspace
  mkdirSync(workspace, { recursive: true })
  await openTerminal.click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: 'Select Folder', exact: true }).click()
  chooseNativeFile(app.record.platform, app.paths, workspace)
  await expect
    .poll(async () =>
      realpathSync(await dialog.getByPlaceholder('Select working directory', { exact: true }).inputValue())
    )
    .toBe(realpathSync(workspace))
  if (app.record.platform === 'windows') {
    await dialog.getByRole('combobox').click()
    await page.getByRole('option', { name: 'Command Prompt', exact: true }).click()
  }
  const resource = registerExternalResource(app.paths, app.record.platform, { kind: 'terminal', directory: workspace })
  await dialog.getByRole('button', { name: 'Launch', exact: true }).click()
  await expect.poll(() => observeExternalResource(app.paths, resource), { timeout: 30_000 }).toBe(true)
}

test(...caseDefinition('CODE-01'), async ({ app, mainWindow: page }) => {
  await ensureCustomChatProvider(app, page)
  await closeSettings(page)
  await openCodeTool(page, 'Claude Code')
  const codeView = page.locator('[data-ui~="code.view"]:visible').first()
  // Installation discovery can still be running when Agent Services opens.
  const terminal = codeView.getByRole('button', { name: 'Open CLI in terminal', exact: true })
  const legacyLaunch = codeView.getByRole('button', { name: 'Launch', exact: true })
  await expect(terminal.or(legacyLaunch)).toBeVisible({ timeout: 30_000 })
  if (await terminal.isVisible()) {
    await expect(terminal).toBeEnabled({ timeout: 30_000 })
    const models = codeView.getByRole('region', { name: 'Models', exact: true })
    await models.getByRole('button', { name: 'Search', exact: true }).click()
    await models
      .getByRole('textbox', { name: 'Search models...', exact: true })
      .fill(app.config.customProvider.chatModel)
    const model = models.getByRole('button', { name: app.config.customProvider.chatModel, exact: true })
    await model.click()
    await expect(model).toHaveAttribute('aria-pressed', 'true')
    await launchWithWorkspace(app, page, terminal)
  } else {
    await configureTool(page, app.config.customProvider.chatModel, 'Unified Gateway')
    await launchWithWorkspace(app, page, legacyLaunch)
  }
})

test(...caseDefinition('CODE-03'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(4 * 60_000)
  const previous = await page.evaluate(async () => ({
    port: await window.api.preference.get('feature.openclaw.gateway_port'),
    configs: await window.api.preference.get('feature.code_cli.configs')
  }))
  const reservation = createServer().listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const port = (reservation.address() as AddressInfo).port
  await new Promise<void>((resolve, reject) => reservation.close((error) => (error ? reject(error) : resolve())))
  const dashboardTab = page.locator('[data-ui~="app.tab-bar"]').getByRole('button', { name: 'OpenClaw', exact: true })
  const gatewayStatus = () =>
    page.evaluate(async () => {
      const result = (await window.api.ipcApi.request('openclaw.get_status')) as IpcResult<
        OutputFor<'openclaw.get_status'>
      >
      if (!result.ok) throw new Error(result.error.message)
      return result.data.status
    })
  const launchAlert = page.getByRole('region', { name: 'notifications', exact: true }).getByRole('alert').last()
  const redact = createRedactor(getSensitiveConfigValues())
  let lastAlert: string | undefined
  let fixtureAgentId: string | undefined
  try {
    await page.evaluate((port) => window.api.preference.set('feature.openclaw.gateway_port', port), port)
    const providerId = await ensureCustomChatProvider(app, page)
    await closeSettings(page)
    await openCodeTool(page, 'OpenClaw')
    const codeView = page.locator('[data-ui~="code.view"]:visible').first()
    const startService = codeView.getByRole('button', { name: 'Start service', exact: true })
    const legacyLaunch = codeView.getByRole('button', { name: 'Launch', exact: true })
    await expect(startService.or(legacyLaunch)).toBeVisible()
    const usesAgentServices = await startService.isVisible()
    if (usesAgentServices) {
      // OpenClaw start reads the persisted provider selection. Seed it before testing service controls.
      const uniqueModelId = createUniqueModelId(providerId, app.config.customProvider.chatModel)
      await page.evaluate(
        async ({ providerId, uniqueModelId, port }) => {
          const result = (await window.api.ipcApi.request('openclaw.sync_config', {
            uniqueModelId,
            port
          })) as IpcResult<OutputFor<'openclaw.sync_config'>>
          if (!result.ok || !result.data.success) throw new Error('OpenClaw config fixture was not applied')
          const configs = await window.api.preference.get('feature.code_cli.configs')
          await window.api.preference.set('feature.code_cli.configs', {
            ...configs,
            openclaw: {
              ...configs.openclaw,
              current: providerId,
              providers: { ...configs.openclaw?.providers, [providerId]: { modelId: uniqueModelId } }
            }
          })
        },
        { providerId, uniqueModelId, port }
      )
      const enable = codeView.getByRole('switch', { name: 'Enable this agent', exact: true })
      if (!(await enable.isChecked())) {
        // The WebUI scenario needs an enabled agent without opening an ACP session.
        const created = (await page.evaluate(() =>
          window.api.ipcApi.request('ai.agent.create', {
            type: 'local',
            name: 'OpenClaw',
            model: null,
            localRuntime: { presetId: 'openclaw', enabled: true, args: [], env: {} }
          })
        )) as IpcResult<OutputFor<'ai.agent.create'>>
        if (!created.ok) throw new Error(created.error.message)
        fixtureAgentId = created.data.id
        await closeSettings(page)
        await page.reload()
        await openCodeTool(page, 'OpenClaw')
      }
      await expect(enable).toBeChecked()
    } else {
      await configureTool(page, app.config.customProvider.chatModel, CUSTOM_CHAT_PROVIDER)
    }
    await expect(launchAlert).toBeHidden()
    await (usesAgentServices ? startService : legacyLaunch).click()
    await expect
      .poll(
        async () => {
          lastAlert = (await launchAlert.allTextContents())[0] ?? lastAlert
          return gatewayStatus()
        },
        { timeout: 2 * 60_000 }
      )
      .toBe('running')
    lastAlert = undefined
    if (usesAgentServices) {
      await codeView.getByRole('button', { name: 'Open WebUI', exact: true }).click()
    }
    await expect(dashboardTab).toHaveAttribute('data-active', 'true')
    const guest = page.locator('webview[data-mini-app-id="openclaw-dashboard"]:visible')
    await expect(guest).toBeVisible()
    await expect
      .poll(() =>
        guest.evaluate((element) => {
          const url = (element as unknown as { getURL(): string }).getURL()
          return url ? new URL(url).origin : ''
        })
      )
      .toBe(`http://127.0.0.1:${port}`)
    await dashboardTab.getByRole('button', { name: 'Close Tab', exact: true }).click()
    await expect(dashboardTab).toHaveCount(0)
    if (!(await codeView.isVisible())) await openCodeTool(page, 'OpenClaw')
    await codeView.getByRole('button', { name: usesAgentServices ? 'Stop service' : 'Stop', exact: true }).click()
    await expect.poll(gatewayStatus).toBe('stopped')
  } catch (error) {
    if (app.record.mode === 'branch') {
      const directory = join(app.paths.profiles, app.record.profile, 'logs')
      const names = await readdir(directory).catch(() => [])
      const logs = await Promise.all(
        names
          .filter((name) => /^app\.\d{4}-\d{2}-\d{2}\.log(?:\.\d+)?$/.test(name))
          .map((name) => readFile(join(directory, name), 'utf8').catch(() => ''))
      )
      const lines = logs
        .flatMap((log) => log.split('\n'))
        .filter((line) => /"module":"(?:OpenClawService|useOpenClawGatewayController|resolveLaunchModelId)"/.test(line))
        .slice(-24)
      await testInfo.attach('OpenClaw application log', {
        body: redact(redactSecretText(lines.join('\n'))),
        contentType: 'text/plain'
      })
    }
    if (lastAlert) throw new Error(`OpenClaw launch alert: ${redact(redactSecretText(lastAlert))}`, { cause: error })
    throw error
  } finally {
    try {
      const stopped = (await page.evaluate(() => window.api.ipcApi.request('openclaw.stop_gateway'))) as IpcResult<
        OutputFor<'openclaw.stop_gateway'>
      >
      expect(stopped.ok && stopped.data.success, 'Owned OpenClaw gateway must stop').toBe(true)
      if (await dashboardTab.isVisible())
        await dashboardTab.getByRole('button', { name: 'Close Tab', exact: true }).click()
      if (fixtureAgentId) {
        const result = (await page.evaluate(
          (agentId) => window.api.ipcApi.request('ai.agent.delete', { agentId }),
          fixtureAgentId
        )) as IpcResult<OutputFor<'ai.agent.delete'>>
        if (!result.ok) throw new Error(result.error.message)
      }
    } finally {
      await page.evaluate(
        ({ port, configs }) =>
          window.api.preference.setMultiple({
            'feature.openclaw.gateway_port': port,
            'feature.code_cli.configs': configs
          }),
        previous
      )
    }
  }
})
