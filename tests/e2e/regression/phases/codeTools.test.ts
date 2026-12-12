import { once } from 'node:events'
import { mkdirSync, realpathSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { join } from 'node:path'

import type { JSHandle, Locator, Page } from '@playwright/test'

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
import { openLaunchpad, resizeGlobalSidebar } from '../helpers/navigation'
import { closeSettings } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

async function openCodeTool(page: Page, name: string): Promise<void> {
  await openLaunchpad(page)
  await page
    .locator('[data-ui~="app.content"]:visible')
    .getByRole('button', { name: /^(Agents|Agent services|Code|Code Mate)$/ })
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
  let sidebarWidth: number | undefined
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
  const diagnostics: Record<string, unknown> = {}
  const collect = async <T>(read: () => Promise<T>): Promise<T | { error: string }> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Diagnostic collection timed out after 500ms')), 500)
        })
      ])
    } catch (error) {
      return { error: String(error) }
    } finally {
      clearTimeout(timer)
    }
  }
  const readUi = async () => {
    const codeView = page.locator('[data-ui~="code.view"]:visible').first()
    const [tabs, codeViewVisible, buttons, webviewCount] = await Promise.all([
      page.locator('[data-ui~="app.tab-bar"] button[data-tab-id]').evaluateAll((elements) =>
        elements.map((element) => ({
          ariaLabel: element.getAttribute('aria-label'),
          text: element.textContent?.trim(),
          dataActive: element.getAttribute('data-active')
        }))
      ),
      codeView.isVisible(),
      page
        .locator('[data-ui~="code.view"]:visible')
        .getByRole('button')
        .evaluateAll((elements) =>
          elements.slice(0, 20).map((element) => element.getAttribute('aria-label') || element.textContent?.trim())
        ),
      page.locator('webview[data-mini-app-id="openclaw-dashboard"]').count()
    ])
    return {
      url: page.url(),
      tabs,
      activeTabs: tabs.filter((tab) => tab.dataActive === 'true'),
      codeViewVisible,
      buttons,
      dashboardWebviewExists: webviewCount > 0
    }
  }
  const attachDiagnostics = () =>
    collect(() =>
      testInfo.attach('code-03 state', {
        body: JSON.stringify(
          redact(diagnostics),
          (_key, value) => (typeof value === 'string' ? redactSecretText(value) : value),
          2
        ),
        contentType: 'application/json'
      })
    )
  let webUiProbe: JSHandle<{ finish: () => unknown }> | undefined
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
        if (await page.locator('[data-ui~="settings.view"]:visible').isVisible()) await closeSettings(page)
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
    if (await page.locator('#app-sidebar').isVisible()) sidebarWidth = await resizeGlobalSidebar(page, 6)
    if (usesAgentServices) {
      diagnostics.gatewayStatusBeforeOpenWebUi = await collect(() =>
        page.evaluate(
          async () => (await window.api.cache.getAllShared())['feature.openclaw.gateway_status']?.value ?? null
        )
      )
      diagnostics.webUiProbeSetup = await collect(async () => {
        webUiProbe = await page.evaluateHandle(() => {
          const startedAt = performance.now()
          const samples: Array<{ elapsedMs: number; tabs: Array<{ title: string; dataActive: string | null }> }> = []
          const alerts = new Set<string>()
          const errors: string[] = []
          const counts = { tabAbsent: 0, tabPresentInactive: 0, tabActive: 0 }
          const observe = (saveSample = false) => {
            try {
              const tabs = Array.from(
                document.querySelectorAll('[data-ui~="app.tab-bar"] button[data-tab-id]'),
                (element) => ({
                  title: element.getAttribute('aria-label') || element.textContent?.trim() || '',
                  dataActive: element.getAttribute('data-active')
                })
              )
              const dashboardTabs = tabs.filter((tab) => tab.title === 'OpenClaw')
              if (!dashboardTabs.length) counts.tabAbsent++
              else if (dashboardTabs.some((tab) => tab.dataActive === 'true')) counts.tabActive++
              else counts.tabPresentInactive++
              if (saveSample) samples.push({ elapsedMs: Math.round(performance.now() - startedAt), tabs })
              for (const element of document.querySelectorAll('[role="alert"], [data-sonner-toast]')) {
                const text = element.textContent?.trim()
                if (text) alerts.add(text)
              }
            } catch (error) {
              errors.push(String(error))
            }
          }
          const observer = new MutationObserver(() => observe())
          observer.observe(document.body, {
            subtree: true,
            childList: true,
            characterData: true,
            attributes: true,
            attributeFilter: ['aria-label', 'data-active']
          })
          observe(true)
          const interval = setInterval(() => observe(true), 2_000)
          const finish = () => {
            observer.disconnect()
            clearInterval(interval)
            clearTimeout(expiry)
            observe(true)
            return {
              samples,
              alerts: [...alerts],
              errors,
              counts,
              tabNeverObserved: counts.tabPresentInactive + counts.tabActive === 0,
              tabObservedButNeverActive: counts.tabPresentInactive > 0 && counts.tabActive === 0
            }
          }
          const expiry = setTimeout(finish, 60_000)
          return { finish }
        })
        return 'observing'
      })
      await codeView.getByRole('button', { name: 'Open WebUI', exact: true }).click()
    }
    try {
      await expect(dashboardTab).toHaveAttribute('data-active', 'true')
    } finally {
      const probe = webUiProbe
      if (probe) diagnostics.openWebUi = await collect(() => probe.evaluate((probe) => probe.finish()))
    }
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
    diagnostics.returnToCode = 'before openCodeTool'
    if (!(await codeView.isVisible())) await openCodeTool(page, 'OpenClaw')
    diagnostics.returnToCode = await collect(readUi)
    diagnostics.gatewayOwnedBeforeStop = await collect(() =>
      page.evaluate(
        async () => (await window.api.cache.getAllShared())['feature.openclaw.gateway_owned']?.value ?? null
      )
    )
    await codeView.getByRole('button', { name: usesAgentServices ? 'Stop service' : 'Stop', exact: true }).click()
    await expect.poll(gatewayStatus).toBe('stopped')
    await attachDiagnostics()
  } catch (error) {
    const [status, owned, ui, openWebUi] = await Promise.all([
      collect(() =>
        page.evaluate(
          async () => (await window.api.cache.getAllShared())['feature.openclaw.gateway_status']?.value ?? null
        )
      ),
      collect(() =>
        page.evaluate(
          async () => (await window.api.cache.getAllShared())['feature.openclaw.gateway_owned']?.value ?? null
        )
      ),
      collect(readUi),
      collect(async () => (webUiProbe ? webUiProbe.evaluate((probe) => probe.finish()) : null))
    ])
    Object.assign(diagnostics, { gatewayStatus: status, 'feature.openclaw.gateway_owned': owned, url: page.url(), ui })
    if (!diagnostics.openWebUi) diagnostics.openWebUi = openWebUi
    await attachDiagnostics()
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
      if (sidebarWidth !== undefined) await resizeGlobalSidebar(page, sidebarWidth)
    }
  }
})
