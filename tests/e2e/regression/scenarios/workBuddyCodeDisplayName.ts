import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { IpcResult } from '@shared/ipc/errors/IpcError'
import type { OutputFor } from '@shared/ipc/types'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { test } from '../fixture'
import { selectSidebarApp } from '../helpers/navigation'
import { closeOpenSettingsDrawer, openSettingsSection } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

/** The built-in runtime preset behind the product; its saved record is created through `ai.agent.create`. */
const PRESET_ID = 'codebuddy-code'
const PRODUCT_NAME = 'WorkBuddy Code'
/** Defaults earlier releases saved for this preset; PR #27842 renamed the product without rewriting records. */
const LEGACY_DEFAULT_NAMES = ['Codebuddy Code', 'CodeBuddy Code'] as const
/** `CLI_CONFIG_FILE_SPECS` labels of the two files the runtime owns. */
const CLI_CONFIG_FILE_LABELS = ['WorkBuddy Code settings.json', 'WorkBuddy Code models.json'] as const

const escapeRegExp = (value: string) => value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)
/** A directory row is `${name} · ${status}`; the row's own More button is `${name} · More`. */
const rowName = (name: string) => new RegExp(`^${escapeRegExp(name)} · (?!More$).`)

/**
 * MP-227: Settings → Agents lists the built-in CodeBuddy runtime as WorkBuddy Code. A saved record that still
 * carries an earlier default name (Codebuddy Code / CodeBuddy Code) is shown as WorkBuddy Code as well, a
 * user-defined name is kept verbatim, and the runtime's CLI config file labels use WorkBuddy Code.
 */
export async function workBuddyCodeDisplayName(
  app: RegressionApp,
  mainWindow: Page,
  testInfo: TestInfo
): Promise<void> {
  let page = mainWindow
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const codeView = () => page.locator('[data-ui~="code.view"]:visible')
  const directory = () => page.locator('[data-ui~="code.navigation"]:visible')
  const row = (name: string) => directory().getByRole('button', { name: rowName(name) })
  const detailTitle = () => codeView().locator('[data-ui~="code.content"] h1')
  const savedRecord = async () => {
    const response = await page.evaluate(async () => {
      const { status, data } = await window.api.dataApi.request({
        id: 'mp227-agents',
        method: 'GET',
        path: '/agents',
        params: { limit: 500 }
      })
      return { status, items: (data as { items: AgentEntity[] }).items }
    })
    expect(response.status).toBe(200)
    return response.items.find((agent) => agent.localRuntime?.presetId === PRESET_ID)
  }
  const openDirectory = async () => {
    await openSettingsSection(page, en['local_agents.title'])
    await expect(codeView()).toBeVisible()
    await expect(directory()).toBeVisible()
  }
  /** No earlier default name may survive anywhere on the page, neither as a row nor in the details. */
  const expectNoLegacyName = async () => {
    for (const legacy of LEGACY_DEFAULT_NAMES) {
      await expect(directory().getByRole('button', { name: rowName(legacy) })).toHaveCount(0)
      await expect(codeView(), `${legacy} must not be displayed`).not.toContainText(new RegExp(escapeRegExp(legacy)))
    }
  }
  /**
   * Selects the runtime's row and reads its name from the details header and from the Name field of the
   * Advanced Settings editor, where a preset-backed record shows the resolved display name read-only.
   */
  const expectDetailsName = async (
    name: string,
    { savedRecord: hasRecord, evidence }: { savedRecord: boolean; evidence: string }
  ) => {
    await row(name).click()
    await expect(row(name)).toHaveAttribute('aria-pressed', 'true')
    await expect(detailTitle()).toHaveText(name)
    await codeView().getByRole('button', { name: en['common.advanced_settings'], exact: true }).click()
    const editor = page.getByRole('dialog', { name: en['common.advanced_settings'], exact: true })
    await expect(editor).toBeVisible()
    // Save is disabled for an unchanged saved record and enabled for a preset without one, so the disabled state
    // proves the directory has loaded the seeded record before the names below are read.
    if (hasRecord) await expect(editor.getByRole('button', { name: en['common.save'], exact: true })).toBeDisabled()
    await expect(editor.locator('#local-agent-name')).toHaveValue(name)
    await screenshot(evidence)
    await closeOpenSettingsDrawer(page)
  }
  const rename = async (agentId: string, name: string) => {
    const renamed = await page.evaluate(
      ({ agentId, name }) =>
        window.api.dataApi.request({
          id: 'mp227-rename',
          method: 'PATCH',
          path: `/agents/${agentId}`,
          body: { name }
        }),
      { agentId, name }
    )
    expect(renamed.status, `the record must be renamed to ${name}`).toBe(200)
    expect((renamed.data as AgentEntity).name).toBe(name)
  }

  testInfo.annotations.push(
    {
      type: 'data-source',
      description:
        'Real Electron UI: the Settings > Agents directory, the details header, the Advanced Settings editor and ' +
        'the CLI Config File dialog. The saved record is seeded through IpcApi (ai.agent.create), renamed through ' +
        'DataApi (PATCH /agents/:agentId) and read back through DataApi; no WorkBuddy CLI is installed or started.'
    },
    {
      type: 'uncovered',
      description:
        'The WorkBuddy WebUI tab title (CodeBuddyWebUiActions) and the <title> matching in the ACP adapter need an ' +
        'enabled, signed-in WorkBuddy CLI and its WebUI process, which the CI runners do not have (no third-party ' +
        'login); they stay covered by the renderer and adapter unit tests. The Name field of a preset-backed Agent ' +
        'is read-only in the product, so the user-defined name is seeded through DataApi instead of typed in the UI.'
    }
  )

  let agentId: string | undefined
  let bodyFailed = true
  try {
    await test.step('1) Without a saved record the directory lists WorkBuddy Code and no earlier name', async () => {
      const before = await savedRecord()
      expect(before, 'No earlier case may leave a saved codebuddy-code record behind').toBeUndefined()
      await openDirectory()
      await expect(row(PRODUCT_NAME)).toHaveCount(1)
      await expectNoLegacyName()
      await expectDetailsName(PRODUCT_NAME, { savedRecord: false, evidence: 'MP-227 WorkBuddy Code by default' })
    })

    const customName = app.resourceName('WorkBuddy buddy')
    await test.step('2) A saved record with a user-defined name keeps that name', async () => {
      const created = (await page.evaluate(
        ({ name, presetId }) =>
          window.api.ipcApi.request('ai.agent.create', {
            type: 'local' as const,
            name,
            model: null,
            localRuntime: { presetId, enabled: false, args: [], env: {} }
          }),
        { name: customName, presetId: PRESET_ID }
      )) as IpcResult<OutputFor<'ai.agent.create'>>
      if (!created.ok) throw new Error(`The ${PRESET_ID} record was not created: ${created.error.message}`)
      agentId = created.data.id
      expect(created.data.localRuntime?.presetId).toBe(PRESET_ID)
      expect(created.data.name).toBe(customName)
      // The page reads the saved records when it mounts; the row only carries the custom name once they are loaded.
      await page.reload()
      await openDirectory()
      await expect(row(customName)).toHaveCount(1)
      await expect(row(PRODUCT_NAME)).toHaveCount(0)
      await expectDetailsName(customName, { savedRecord: true, evidence: 'MP-227 user-defined name is kept' })
    })

    for (const legacy of LEGACY_DEFAULT_NAMES) {
      await test.step(`3) A record still saved as ${legacy} is listed as WorkBuddy Code`, async () => {
        await rename(agentId!, legacy)
        await page.reload()
        await openDirectory()
        await expectDetailsName(PRODUCT_NAME, {
          savedRecord: true,
          evidence: `MP-227 saved name ${legacy} is shown as WorkBuddy Code`
        })
        await expect(row(PRODUCT_NAME)).toHaveCount(1)
        await expectNoLegacyName()
      })
    }

    await test.step('4) The CLI config file labels use WorkBuddy Code', async () => {
      await row(PRODUCT_NAME).click()
      await expect(row(PRODUCT_NAME)).toHaveAttribute('aria-pressed', 'true')
      const configButton = codeView().getByRole('button', { name: en['code.cli_config.title'], exact: true })
      await expect(configButton).toBeVisible()
      await configButton.click()
      const dialog = page.getByRole('dialog', { name: en['code.cli_config.title'], exact: true })
      await expect(dialog).toBeVisible()
      const tabs = dialog.getByRole('tab')
      await expect(tabs).toHaveCount(CLI_CONFIG_FILE_LABELS.length)
      for (const label of CLI_CONFIG_FILE_LABELS)
        await expect(dialog.getByRole('tab', { name: label, exact: true })).toBeVisible()
      await expect(dialog.getByRole('tab', { name: /Code[Bb]uddy/ })).toHaveCount(0)
      await screenshot('MP-227 CLI config file labels use WorkBuddy Code')
      await dialog.getByRole('button', { name: en['common.cancel'], exact: true }).click()
      await expect(dialog).toBeHidden()
    })
    bodyFailed = false
  } finally {
    // Best effort: a cleanup failure must not mask the original error, but fails a passing run.
    try {
      page = await app.mainWindow()
      if (agentId) {
        const deleted = (await page.evaluate(
          (agentId) => window.api.ipcApi.request('ai.agent.delete_permanently', { agentId, deleteSessions: true }),
          agentId
        )) as IpcResult<{ deleted: boolean }>
        if (!deleted.ok || !deleted.data.deleted) throw new Error(`Cannot delete the ${PRESET_ID} record ${agentId}`)
      }
      expect(await savedRecord(), 'cleanup must leave no saved codebuddy-code record behind').toBeUndefined()
    } catch (cleanupError) {
      if (!bodyFailed) throw cleanupError
      await testInfo.attach('MP-227 cleanup after failure', {
        body: cleanupError instanceof Error ? (cleanupError.stack ?? cleanupError.message) : String(cleanupError),
        contentType: 'text/plain'
      })
    }
    await selectSidebarApp(page, 'Chat').catch(() => undefined)
  }
}
