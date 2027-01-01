import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import type { AgentSessionEntity, LatestAgentSessionResponse } from '@shared/data/api/schemas/agentSessions'
import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import type { AgentEntity } from '@shared/data/types/agent'
import type { IpcResult } from '@shared/ipc/errors/IpcError'
import type { TerminalResourceView } from '@shared/types/terminal'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { startMockChatServer, type MockChatRequest } from '../../../helpers/http/mockChatServer'
import { test } from '../fixture'
import { createAgent, selectRegisteredProject } from '../helpers/agents'
import type { RegressionApp } from '../RegressionApp'

/** en-us labels; the regression fixture pins the English locale. */
const MORE = en['agent.workbench.more_actions']
const SETTINGS_GROUP = en['terminal.settings.title']
const COPY = en['terminal.blocks.copy_output']
const ATTACH = en['terminal.blocks.attach']
const FIND = en['terminal.blocks.find']
const BACKGROUND = en['terminal.run_background']
const STOP = en['terminal.stop']
const CURSOR_STYLE = en['terminal.settings.cursor_style']
const CURSOR_BLINK = en['terminal.settings.cursor_blink']
const OUTPUT = en['terminal.output']
const OUTPUT_ONLY = en['terminal.output_only']
const ATTACHMENT_NAME = en['terminal.blocks.attachment_name']
const SEARCH_SCOPE = en['terminal.blocks.scope_terminal']
const CLOSE = en['common.close']
const AGENT_RUNNING = en['terminal.agent_active']
const AGENT_CONTROL = en['terminal.agent_control']

/** The output view opens in the right workbench dock, which needs the same 1440×900 window as MP-209. */
const DEFAULT_WINDOW_WIDTH = 1440
const DEFAULT_WINDOW_HEIGHT = 900

type ChatMessage = { role?: string; content?: unknown; tool_call_id?: unknown }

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

/** Tool results of a request by tool call id. */
function toolResults(request: MockChatRequest): Record<string, string> {
  const results: Record<string, string> = {}
  for (const message of request.body.messages as ChatMessage[]) {
    if (message?.role !== 'tool' || typeof message.tool_call_id !== 'string') continue
    results[message.tool_call_id] = contentText(message.content)
  }
  return results
}

/** Lets the closed menu's focus events and the find bar's mount effects run before focus is asserted. */
function settleFrames(page: Page): Promise<void> {
  return page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  )
}

/**
 * MP-214: terminal output actions live in the workbench header's More menu (PR #28569).
 *
 * A Pi Agent runs one bash command whose end is gated by a file the test writes. While it runs, its output
 * page opens in the right workbench: the view has no action bar or footer buttons of its own, and the header's
 * More menu lists Copy output, Attach to conversation, Find, Run in background and Stop task but no cursor
 * settings. Find moves focus into the find input instead of the menu trigger, Copy puts the output on the
 * clipboard and Attach adds the "Terminal output.txt" attachment to the composer. Once the command completes
 * the tab loses its "Agent running" badge and the menu keeps only the three output actions; the Agent control
 * badge no longer appears for completed commands.
 */
export async function agentTerminalOutputHeaderMenu(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const platform = app.record.platform
  const server = await startMockChatServer()
  const stamp = Date.now()
  const providerId = `mp214-${stamp}`
  const agentName = app.resourceName('Terminal Output Agent')
  const promptMarker = `MP214-RUN-${stamp}`
  const replyMarker = `MP214-DONE-${stamp}`
  const firstLine = `MP214-FIRST-${stamp}`
  const lastLine = `MP214-LAST-${stamp}`
  const toolCallId = `mp214-bash-${stamp}`
  /** Until this file exists the command keeps waiting, so the output view stays a running Agent command. */
  const releaseFile = join(app.paths.workspace, `mp214-release-${stamp}`)
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push(
    {
      type: 'data-source',
      description:
        'Loopback mock chat server scripts the model turn (one bash tool call, then the reply); real Electron UI, ' +
        'Pi runtime, TerminalService pipe resource, workbench header menu, find bar and composer. The command is ' +
        'released by a file the test writes, and the resource state is read back through terminal.list.'
    },
    {
      type: 'uncovered',
      description:
        'Requirement 2 (Background / Stop): Run in background and Stop task are verified as menu entries of the ' +
        'running output view only; invoking them would end or detach the command under test and belongs to the ' +
        'terminal run-management coverage. Copy output and Attach to conversation are invoked (clipboard text and ' +
        'the composer attachment); the attachment is not sent to the model.'
    },
    {
      type: 'uncovered',
      description:
        "Requirement 4 (focus callback): the output view's callback (Find request focuses the find input) is " +
        'exercised. The interactive-terminal variant that refocuses a spawned pty shell needs a workbench terminal ' +
        'and is covered by the renderer tests. Escape closes the menu back to its trigger in the resource header.'
    }
  )
  const view = page.locator('[data-ui~="agent.view"]:visible').first()
  const composerSlot = view.locator('[data-ui~="chat.composer"]').filter({ visible: true })
  const composer = composerSlot.locator('[data-ui~="part:composer-input"] [contenteditable="true"]').first()
  const send = composerSlot.getByRole('button', { name: 'Send', exact: true })
  const rightHeader = page.getByTestId('agent-resource-header')
  const rightPane = view.locator('[data-right-pane]')
  const more = rightHeader.getByTestId('workbench-more-button')
  const surface = rightPane.locator('[data-terminal-surface="true"]')
  const output = surface.getByLabel(OUTPUT, { exact: true })
  const tabRow = rightHeader.locator('[data-workbench-tab-key^="terminal:"]')
  /** The workbench menu is the one open menu carrying the terminal resource group. */
  const menu = page.getByRole('menu').filter({ hasText: SETTINGS_GROUP })
  /** Opens the header's More menu and waits for it; returns the menu for item checks. */
  const openMoreMenu = async (step: string): Promise<Locator> => {
    // A menu closed by selecting an item can still be settling; retry the trigger click until the menu shows.
    await expect(async () => {
      await more.click()
      await expect(menu).toBeVisible({ timeout: 5_000 })
    }, `${step}: the More menu opens`).toPass({ timeout: 30_000 })
    return menu
  }
  /** Waits for the chat request whose last user message carries `marker`; other requests stay unanswered. */
  const requestFor = async (marker: string, timeoutMs: number): Promise<MockChatRequest> => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error(`Timed out waiting for the chat request carrying "${marker}"`)
      const request = await server.nextRequest(remaining)
      if (lastUserText(request).includes(marker)) return request
    }
  }
  /** The Agent's command resource as Main reports it; the model's tool call id is the identity the renderer lists by. */
  const commandResource = async (sessionId: string) => {
    const listed = (await page.evaluate((args) => window.api.ipcApi.request('terminal.list', args), {
      sessionId
    })) as IpcResult<{ resources: TerminalResourceView[]; truncated: boolean }>
    if (!listed.ok) throw new Error(`terminal.list failed: ${listed.error.message}`)
    return listed.data.resources.find((resource) => resource.toolCallId === toolCallId)
  }
  const readClipboardText = async () =>
    (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n')
  let agentId: string | undefined
  let originalViewport: { width: number; height: number } | undefined
  const previousNaming = await page.evaluate(() => window.api.preference.get('topic.naming.enabled'))
  try {
    // A naming request would carry the user's text to the mock server outside the scripted turn.
    await page.evaluate(() => window.api.preference.set('topic.naming.enabled', false))
    await rm(releaseFile, { force: true })

    await test.step('1) Create a Full Access Pi Agent on the mock provider, bind the case project and size the window', async () => {
      const registered = (await page.evaluate(
        ({ path, name }) => window.api.ipcApi.request('ai.agent.workspace.register', { path, name }),
        { path: app.paths.workspace, name: app.workspaceName }
      )) as IpcResult<AgentWorkspaceEntity>
      if (!registered.ok) {
        throw new Error(`Project "${app.workspaceName}" was not registered: ${registered.error.message}`)
      }
      const seeded = await page.evaluate(
        async ({ providerId, baseUrl, modelId }) => {
          const provider = await window.api.dataApi.request({
            id: 'mp214-provider',
            method: 'POST',
            path: '/providers',
            body: {
              providerId,
              name: 'MP214 mock',
              defaultChatEndpoint: 'openai-chat-completions',
              endpointConfigs: { 'openai-chat-completions': { baseUrl } },
              apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
            }
          })
          const enabled = await window.api.dataApi.request({
            id: 'mp214-enable',
            method: 'PATCH',
            path: `/providers/${providerId}`,
            body: { isEnabled: true }
          })
          const model = await window.api.dataApi.request({
            id: 'mp214-model',
            method: 'POST',
            path: '/models',
            body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
          })
          return [provider.status, enabled.status, model.status]
        },
        { providerId, baseUrl: server.baseUrl, modelId: server.modelId }
      )
      expect(seeded).toEqual([201, 200, 201])
      await createAgent(page, {
        name: agentName,
        runtime: 'Pi',
        model: server.modelId,
        providerId,
        permission: 'Full Access'
      })
      const agent = await page.evaluate(async (name) => {
        const agents = await window.api.dataApi.request({
          id: 'mp214-agents',
          method: 'GET',
          path: '/agents',
          params: { limit: 500 }
        })
        if (agents.status !== 200) throw new Error('Cannot list the case Agent')
        const found = (agents.data as { items: AgentEntity[] }).items.find((item) => item.name === name)
        if (!found) throw new Error(`Case Agent is missing: ${name}`)
        return { id: found.id, permission: found.configuration?.permission_mode }
      }, agentName)
      expect(agent.permission, 'the command must run without approval prompts on every platform').toBe(
        'bypassPermissions'
      )
      agentId = agent.id
      await selectRegisteredProject(page, { id: registered.data.id, name: app.workspaceName })
      // createAgent reloads the page, so the layout is sized once the session is open.
      originalViewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
      const appliedViewport = {
        width: Math.max(originalViewport.width, DEFAULT_WINDOW_WIDTH),
        height: Math.max(originalViewport.height, DEFAULT_WINDOW_HEIGHT)
      }
      if (appliedViewport.width !== originalViewport.width || appliedViewport.height !== originalViewport.height) {
        await page.setViewportSize(appliedViewport)
      }
      await expect(rightPane).toBeHidden()
    })

    let sessionId = ''
    await test.step('2) Run a command and open its output while it runs: no action bar, the header More menu has every action but no cursor settings', async () => {
      await composer.fill(`Run the status command and report its output（${promptMarker}）。`)
      await send.click()
      const request = await requestFor(promptMarker, 120_000)
      const latest = await page.evaluate(async (id) => {
        const response = await window.api.dataApi.request({
          id: 'mp214-session',
          method: 'GET',
          path: '/agent-sessions/latest',
          params: { agentId: id }
        })
        if (response.status !== 200) throw new Error('Cannot read the case session')
        return (response.data as LatestAgentSessionResponse).session?.id
      }, agentId)
      expect(latest, 'the task session exists once the first message is sent').toBeTruthy()
      sessionId = latest ?? ''
      // Git Bash on Windows and bash elsewhere both take forward-slash paths inside [ -f ].
      const releasePath = releaseFile.replaceAll('\\', '/')
      request.completeToolCall({
        id: toolCallId,
        name: 'bash',
        arguments: {
          command: [
            `echo "${firstLine}"`,
            'n=0',
            `while [ ! -f "${releasePath}" ] && [ "$n" -lt 900 ]; do sleep 0.2; n=$((n + 1)); done`,
            `echo "${lastLine}"`
          ].join('\n')
        }
      })
      const openOutput = view.getByRole('button', { name: OUTPUT, exact: true })
      await expect(openOutput, 'the running tool card offers its terminal output').toBeVisible({ timeout: 120_000 })
      await openOutput.click()
      await expect(rightPane).toHaveAttribute('data-right-pane-mode', 'docked')
      await expect(tabRow).toHaveCount(1)
      await expect(tabRow).toHaveAttribute('data-workbench-tab-active', 'true')
      const tab = tabRow.getByRole('tab')
      await expect(tab, 'the running command shows its running badge').toHaveAccessibleName(/^bash 1\s*Agent running$/)
      await expect(tabRow).toContainText(AGENT_RUNNING)
      await expect(surface).toBeVisible()
      await expect(output, 'the first line arrives while the command keeps running').toContainText(firstLine, {
        timeout: 60_000
      })
      await expect(output, 'the last line is not shown while the command keeps running').not.toContainText(lastLine)

      // The output view renders no actions of its own; the only footer is plain text.
      await expect(
        surface.getByRole('button'),
        'no button, action bar or footer button row inside the output view'
      ).toHaveCount(0)
      const footer = surface.getByText(OUTPUT_ONLY, { exact: true })
      await expect(footer).toBeVisible()
      expect(await footer.evaluate((node) => node.closest('button') === null), 'the footer is plain text').toBe(true)
      for (const label of [COPY, ATTACH, FIND, BACKGROUND, STOP]) {
        await expect(surface.getByText(label, { exact: true }), `"${label}" is not rendered in the view`).toHaveCount(0)
      }

      await expect(more).toHaveAttribute('aria-label', MORE)
      const open = await openMoreMenu('running')
      for (const label of [COPY, ATTACH, FIND, BACKGROUND, STOP]) {
        await expect(
          open.getByRole('menuitem', { name: label, exact: true }),
          `${label} lives in the More menu`
        ).toBeVisible()
      }
      await expect(open.getByText(SETTINGS_GROUP, { exact: true })).toBeVisible()
      for (const label of [CURSOR_STYLE, CURSOR_BLINK]) {
        await expect(open.getByRole('menuitem', { name: label, exact: true }), 'no cursor settings').toHaveCount(0)
      }
      await expect(open.getByText(CURSOR_STYLE, { exact: true })).toHaveCount(0)
      await expect(open.getByText(CURSOR_BLINK, { exact: true })).toHaveCount(0)
      await screenshot('MP-214 running output view with the More menu open')
      await page.keyboard.press('Escape')
      await expect(menu).toBeHidden()
      await expect(more, 'Escape returns focus to the header trigger, not the document').toBeFocused()
    })

    await test.step('3) Find focuses the find input rather than the menu trigger; closing the find bar clears it', async () => {
      await (await openMoreMenu('find')).getByRole('menuitem', { name: FIND, exact: true }).click()
      await expect(menu).toBeHidden()
      const searchBar = surface.getByRole('search', { name: SEARCH_SCOPE, exact: true })
      await expect(searchBar).toBeVisible()
      await settleFrames(page)
      const findInput = searchBar.locator('input')
      await expect(findInput, 'Find puts focus on the find input').toBeFocused()
      await expect(more, 'focus does not fall back to the menu trigger').not.toBeFocused()
      await findInput.fill(firstLine)
      await expect(surface.locator('pre mark'), 'the needle highlights its match in the output').toHaveText(firstLine)
      await screenshot('MP-214 find bar focused inside the output view')
      await findInput.fill('')
      await expect(surface.locator('pre mark'), 'clearing the query removes the highlights').toHaveCount(0)
      await findInput.fill(firstLine)
      await expect(surface.locator('pre mark')).toHaveText(firstLine)
      await searchBar.getByRole('button', { name: CLOSE, exact: true }).click()
      await expect(searchBar).toHaveCount(0)
      await expect(output).toContainText(firstLine)
    })

    await test.step('4) Copy output puts the output on the clipboard; Attach to conversation adds it to the composer', async () => {
      await page.evaluate(() => navigator.clipboard.writeText('MP214_UNCHANGED'))
      await (await openMoreMenu('copy')).getByRole('menuitem', { name: COPY, exact: true }).click()
      await expect(menu).toBeHidden()
      await expect.poll(readClipboardText, 'Copy output copies the command output').toContain(firstLine)
      await expect.poll(readClipboardText).not.toContain(lastLine)

      await (await openMoreMenu('attach')).getByRole('menuitem', { name: ATTACH, exact: true }).click()
      await expect(menu).toBeHidden()
      const token = composerSlot.locator('[data-composer-token-kind="file"]').filter({ hasText: ATTACHMENT_NAME })
      await expect(token, 'Attach adds the terminal output attachment to the composer').toHaveCount(1)
      await screenshot('MP-214 terminal output attached to the conversation')
      await composer.click()
      await composer.press(platform === 'macos' ? 'Meta+A' : 'Control+A')
      await composer.press('Backspace')
      await expect(token).toHaveCount(0)
    })

    await test.step('5) Once the command completes the tab loses its badge and the menu keeps only the output actions', async () => {
      await writeFile(releaseFile, 'release')
      const finished = await requestFor(promptMarker, 120_000)
      expect(toolResults(finished)[toolCallId], 'the tool result carries both lines of output').toContain(lastLine)
      await expect
        .poll(
          async () => {
            const resource = await commandResource(sessionId)
            return resource && [resource.process.kind, resource.cleanup]
          },
          { message: 'Main reports the command as exited and cleaned up' }
        )
        .toEqual(['exited', 'confirmed'])
      await testInfo.attach('MP-214 terminal resource after completion', {
        body: JSON.stringify(await commandResource(sessionId), null, 2),
        contentType: 'application/json'
      })
      finished.complete(`The command finished（${replyMarker}）。`)
      await expect(view.getByText(replyMarker), 'the turn ends with the reply').toBeVisible({ timeout: 60_000 })

      const tab = tabRow.getByRole('tab')
      await expect(tabRow, 'the completed command keeps its tab').toHaveCount(1)
      await expect(tab, 'a completed command shows no Agent badge in its tab').toHaveAccessibleName(/^bash 1$/)
      await expect(tabRow).not.toContainText(AGENT_RUNNING)
      await expect(tabRow).not.toContainText(AGENT_CONTROL)
      await expect(output).toContainText(firstLine)
      await expect(output).toContainText(lastLine)
      await expect(surface.getByRole('button')).toHaveCount(0)
      await expect(surface.getByText(OUTPUT_ONLY, { exact: true })).toBeVisible()
      const open = await openMoreMenu('completed')
      for (const label of [COPY, ATTACH, FIND]) {
        await expect(
          open.getByRole('menuitem', { name: label, exact: true }),
          `${label} stays in the More menu`
        ).toBeVisible()
      }
      for (const label of [BACKGROUND, STOP, CURSOR_STYLE, CURSOR_BLINK]) {
        await expect(open.getByRole('menuitem', { name: label, exact: true }), `${label} leaves the menu`).toHaveCount(
          0
        )
      }
      await screenshot('MP-214 completed output view with the More menu open')
      await page.keyboard.press('Escape')
      await expect(menu).toBeHidden()
    })
  } finally {
    if (
      originalViewport &&
      (originalViewport.width < DEFAULT_WINDOW_WIDTH || originalViewport.height < DEFAULT_WINDOW_HEIGHT)
    ) {
      await page.setViewportSize(originalViewport).catch(() => undefined)
    }
    // Let a command the steps never released exit on its own before its session is purged.
    await writeFile(releaseFile, 'release').catch(() => undefined)
    const cleanupErrors: string[] = []
    try {
      cleanupErrors.push(
        ...(await page
          .evaluate(
            async ({ agentId, agentName, providerId }) => {
              const errors: string[] = []
              const failure = (result: Extract<IpcResult<unknown>, { ok: false }>) =>
                `${result.error.code}: ${result.error.message}`
              if (agentId) {
                const sessions = await window.api.dataApi.request({
                  id: 'mp214-cleanup-sessions',
                  method: 'GET',
                  path: '/agent-sessions',
                  params: { limit: 200 }
                })
                if (sessions.status !== 200) errors.push(`Cannot list case sessions for cleanup (${sessions.status})`)
                const ownedSessions = (
                  (sessions.data as { items: AgentSessionEntity[] } | undefined)?.items ?? []
                ).filter((session) => session.agentId === agentId)
                // A turn the mock model never answered holds the session: the purge drains it only after the stream is aborted.
                for (const session of ownedSessions) {
                  const stopped = (await window.api.ipcApi.request('ai.stream.abort', {
                    topicId: `agent-session:${session.id}`
                  })) as IpcResult<void>
                  if (!stopped.ok) errors.push(`Cannot stop case session ${session.id} (${failure(stopped)})`)
                }
                const deleted = (await window.api.ipcApi.request('ai.agent.delete_permanently', {
                  agentId,
                  deleteSessions: true
                })) as IpcResult<{ deleted: boolean }>
                if (!deleted.ok) errors.push(`Cannot delete case agent (${failure(deleted)})`)
                else if (!deleted.data.deleted) errors.push('Case agent was not active, so the purge removed nothing')
              }
              const provider = await window.api.dataApi.request({
                id: 'mp214-delete-provider',
                method: 'DELETE',
                path: `/providers/${providerId}`
              })
              if (provider.status !== 204 && provider.status !== 404)
                errors.push(`Cannot delete case provider (${provider.status})`)
              const agents = await window.api.dataApi.request({
                id: 'mp214-verify-agents',
                method: 'GET',
                path: '/agents',
                params: { limit: 500 }
              })
              if (
                agents.status !== 200 ||
                ((agents.data as { items: AgentEntity[] } | undefined)?.items ?? []).some(
                  (agent) => agent.name === agentName
                )
              )
                errors.push('Cleanup left the case agent active')
              return errors
            },
            { agentId, agentName, providerId }
          )
          .catch((error: unknown) => [String(error)]))
      )
    } finally {
      try {
        await page.evaluate((enabled) => window.api.preference.set('topic.naming.enabled', enabled), previousNaming)
      } catch (error) {
        cleanupErrors.push(`Cannot restore topic naming preference: ${String(error)}`)
      }
      await server.close()
    }
    await rm(releaseFile, { force: true }).catch((error: unknown) => {
      cleanupErrors.push(`Cannot remove the release file: ${String(error)}`)
    })
    expect.soft(cleanupErrors, 'Case cleanup must leave no resources or preferences behind').toEqual([])
  }
}
