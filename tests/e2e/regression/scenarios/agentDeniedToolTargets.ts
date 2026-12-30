import { existsSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { createAgent, selectRegisteredProject } from '../helpers/agents'
import { ensureCustomChatProvider } from '../helpers/models'
import { closeSettings } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

/** en-us labels; the regression fixture pins the English locale. */
const DENIED = en['agent.toolPermission.decisionDenied']
/** The denied card repeats the fixed model-facing rejection wording under the Denied decision. */
const REJECTION_WORDING = /rejected \(it did not run\)/
const ELLIPSIS = '…'
/** The denied Bash preview keeps at most this many characters before it truncates. */
const PREVIEW_LIMIT = 160

/**
 * MP-218: after a person denies an Agent permission request, the chat history tool row still names what
 * was requested. A denied Write row shows the target file name as plain text (no link, no file contents)
 * and a denied Bash row shows a truncated command preview whose title keeps the complete command, while
 * both rows keep the Denied decision and the rejection wording.
 */
export async function agentDeniedToolTargets(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Local aimock scripts one Write and one Bash tool call per turn; the real Pi runtime, permission ' +
      'composer, denial decisions and chat history are exercised, and neither tool may run.'
  })
  const registered = (await page.evaluate(
    ({ path, name }) => window.api.ipcApi.request('ai.agent.workspace.register', { path, name }),
    { path: app.paths.workspace, name: app.workspaceName }
  )) as IpcResult<AgentWorkspaceEntity>
  if (!registered.ok) {
    throw new Error(`Project "${app.workspaceName}" was not registered: ${registered.error.message}`)
  }
  const providerId = await ensureCustomChatProvider(app, page)
  await closeSettings(page)
  await createAgent(page, {
    name: app.resourceName(`Denied tool targets ${Date.now()}`),
    runtime: 'Pi',
    permission: 'Ask Before Acting',
    providerId,
    model: app.config.customProvider.chatModel
  })
  await selectRegisteredProject(page, { id: registered.data.id, name: app.workspaceName })

  const view = page.locator('[data-ui~="agent.view"]:visible').first()
  const composer = view.locator('[data-ui~="chat.composer"] [contenteditable="true"]').first()
  const preview = view.getByTestId('permission-preview')
  const pause = view.getByRole('button', { name: 'Pause', exact: true })
  const messages = view.locator('[data-ui~="chat.message"]:visible')

  const writeTarget = join(app.paths.workspace, 'qa-permission.txt')
  const writeBody = 'MP218_DENIED_WRITE_BODY'
  const bashTarget = join(app.paths.workspace, 'qa-denied-command.txt')
  // Single spaces and no shell separators keep the preview's cut position at a word boundary.
  const command =
    `printf '%s' 'MP218_BASH_DENIED_SENTINEL a deliberately long echoed value that forces the denied ` +
    `command preview to truncate while its title keeps every character of the whole command exactly ` +
    `as the model requested it' > '${bashTarget}'`

  const send = async (prompt: string) => {
    await composer.fill(prompt)
    await view.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(preview).toBeVisible({ timeout: 120_000 })
  }
  const deny = async () => {
    await view.getByRole('button', { name: /^Deny/ }).click()
    await expect(preview).toBeHidden()
    await expect(pause).toBeHidden({ timeout: 120_000 })
  }
  /** Opens the reply's completed process and returns the reply with its single denied tool row. */
  const expandDeniedRow = async (): Promise<{ reply: Locator; row: Locator }> => {
    const reply = messages.last()
    const process = reply.getByTestId('completed-process-trigger')
    await expect(process).toBeVisible({ timeout: 90_000 })
    if ((await process.getAttribute('aria-expanded')) !== 'true') await process.click()
    const row = reply.getByTestId('tool-call-denied-row')
    await expect(row).toHaveCount(1)
    return { reply, row }
  }
  const expectDeniedOutcome = async (row: Locator) => {
    const badge = row.getByTestId('tool-status-badge-denied')
    await expect(badge).toBeVisible()
    await expect(badge).toContainText(DENIED)
    await expect(row.getByText(DENIED, { exact: true }).first()).toBeVisible()
    await expect(row, 'The denied row keeps the rejection wording').toContainText(REJECTION_WORDING)
  }

  try {
    await rm(writeTarget, { force: true })
    await rm(bashTarget, { force: true })
    expect(command.length, 'The command must exceed the preview limit to exercise truncation').toBeGreaterThan(
      PREVIEW_LIMIT
    )

    await send(
      `Use the Write tool exactly once to create ${JSON.stringify(writeTarget)} containing exactly ${writeBody} with no trailing newline. Do not use any other tools. If permission is denied, stop without retrying and explain that the user denied the write. If allowed, report success only after the tool succeeds.`
    )
    await expect(preview).toContainText('qa-permission.txt')
    await expect(preview).toContainText(writeBody)
    expect(existsSync(writeTarget), 'The pending write must not execute before approval').toBe(false)
    await screenshot('MP-218 write awaiting denial')
    await deny()
    const { reply: writeReply, row: writeRow } = await expandDeniedRow()
    await expect(writeRow.getByText('qa-permission.txt', { exact: true })).toBeVisible()
    await expect(
      writeRow.getByRole('link'),
      'The denied Write target is plain text, not a link to open the file'
    ).toHaveCount(0)
    await expect(
      writeReply,
      'The denied Write row must not show the file contents it would have written'
    ).not.toContainText(writeBody)
    await expectDeniedOutcome(writeRow)
    expect(existsSync(writeTarget), 'Denied write must leave no file after the turn finishes').toBe(false)
    await screenshot('MP-218 denied write row')

    await send(
      `Use the Bash tool exactly once to run this exact command: \`${command}\`. Do not use any other tools or split or change the command. If permission is denied, stop without retrying and explain that the user denied the command. If allowed, report success only after the tool succeeds.`
    )
    await expect(preview).toContainText('MP218_BASH_DENIED_SENTINEL')
    expect(existsSync(bashTarget), 'The pending command must not execute before approval').toBe(false)
    await screenshot('MP-218 bash awaiting denial')
    await deny()
    const { row: bashRow } = await expandDeniedRow()
    const commandPreview = bashRow.getByTestId('tool-command-preview')
    await expect(commandPreview).toBeVisible()
    await expect(commandPreview).toHaveJSProperty('tagName', 'CODE')
    await expect(commandPreview, 'The preview title keeps the complete command').toHaveAttribute('title', command)
    const shown = ((await commandPreview.textContent()) ?? '').trim()
    expect(shown.length, 'The visible preview is shorter than the command').toBeLessThan(command.length)
    expect(shown.endsWith(ELLIPSIS), `The visible preview ends with an ellipsis: "${shown}"`).toBe(true)
    const prefix = shown.slice(0, -ELLIPSIS.length)
    expect(prefix, 'The preview shows command text before the ellipsis').not.toBe('')
    expect(command.startsWith(prefix), 'The visible preview is the start of the command').toBe(true)
    await expectDeniedOutcome(bashRow)
    expect(existsSync(bashTarget), 'Denied command must leave no file after the turn finishes').toBe(false)
    await screenshot('MP-218 denied bash row')
  } finally {
    if (await pause.isVisible().catch(() => false)) await pause.click()
    // Leave the case project as this run found it so a repeated phase is reproducible.
    await rm(writeTarget, { force: true })
    await rm(bashTarget, { force: true })
  }
}
