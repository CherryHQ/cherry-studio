import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'
import { escapeRegExp } from 'es-toolkit'

import { AgentEntitySchema } from '@shared/data/api/schemas/agents'
import { AgentSessionEntitySchema } from '@shared/data/api/schemas/agentSessions'
import type { AgentEntity } from '@shared/data/types/agent'
import { createUniqueModelId } from '@shared/data/types/model'
import type { IpcResult } from '@shared/ipc/errors/IpcError'
import { McpEventSubscriptionSummarySchema, type McpEventSubscriptionSummary } from '@shared/types/mcpEvents'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import {
  INTERNAL_EVENTS_SERVER_NAME,
  seedOwnedMcpEventWatches,
  type SeededMcpEventWatch
} from '../helpers/mcpEventWatches'
import { ensureCustomChatProvider } from '../helpers/models'
import { dismissOnboarding } from '../helpers/navigation'
import type { RegressionApp } from '../RegressionApp'

/** The expired watch is saved with this ttl and paused in the same service call, so the ttl passes while paused. */
const EXPIRES_AFTER_MS = 3_000
/** Internal signals need no MCP server; nothing in CI publishes `terminal.exited`, the watch that becomes active. */
const EXPIRED_EVENT = 'channel.connected'
const CONTROL_EVENT = 'terminal.exited'
const CONTROL_INSTRUCTION = 'Report the exit code.'

const LABELS = {
  overview: en['agent.right_pane.tabs.details'],
  automations: en['agent.right_pane.info.automations'],
  resume: en['settings.mcp.events.resume'],
  pause: en['settings.mcp.events.pause'],
  paused: en['settings.mcp.events.status.paused'],
  resumeExpired: en['settings.mcp.events.resume_expired'],
  resumeSuccess: en['settings.mcp.events.resume_success'],
  watching: en['settings.mcp.tasks.capsule.watches'].replace('{{count}}', '1')
}
/** `getAutomationsSummary`: the watch count while none is active, otherwise the active-watch label. */
const IDLE_SUMMARY = '2'
const subtitle = (detail: string) => `${INTERNAL_EVENTS_SERVER_NAME} · ${detail}`

/**
 * MP-215: Resume refuses an MCP event trigger whose ttl has passed and leaves the record paused.
 *
 * Two session watches of one Agent conversation are saved with the product's own service: a ttl watch that is
 * paused right after creation and a persistent watch paused like the Pause button does. Once the ttl has passed,
 * Overview → Automations lists the expired trigger as paused; its Resume shows the "expired and cannot be
 * resumed" warning, never the success toast, and the saved record is unchanged. The unexpired trigger resumes
 * to Active with the success toast. The expired record is still listed as paused after the conversation is
 * reopened and after a restart, and is never reactivated.
 */
export async function mcpEventResumeExpired(app: RegressionApp, mainWindow: Page, testInfo: TestInfo): Promise<void> {
  let page = mainWindow
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push(
    {
      type: 'data-source',
      description:
        'Real Electron UI, IpcApi (ai.agent.create, navigation) and DataApi (/agent-sessions, ' +
        "/mcp-event-subscriptions). The two saved watches are created and paused by the owned application's " +
        'McpEventSubscriptionService through the main-process inspector: createSubscription with the ttl ' +
        'lifecycle (the entry point of the mcp_events_watch Agent tool) followed by pauseSubscription, so the ttl ' +
        'passes while the record is paused. No model request, network or external MCP server is involved.'
    },
    {
      type: 'uncovered',
      description:
        'The watches are saved through the service rather than the mcp_events_watch Agent tool, which needs an ' +
        'interactive model turn. A ttl watch that expires while it is active completes, and the session view ' +
        'lists no Resume button for completed watches, so only the paused-expired record has its Resume refusal ' +
        'checked.'
    }
  )
  const agentName = app.resourceName('Expired event watch Agent')
  const sessionName = app.resourceName('Expired event watch')
  let agentId: string | undefined
  const openRoute = (path: string) =>
    page.evaluate((value) => window.api.ipcApi.request('navigation.open_route_in_main', { path: value }), path)
  /** Every saved watch of the Agent, as the DataApi projects them for the session view. */
  const listWatches = async (): Promise<McpEventSubscriptionSummary[]> => {
    const data = await page.evaluate(async (agentId) => {
      const response = await window.api.dataApi.request({
        id: 'mp215-watches',
        method: 'GET',
        path: '/mcp-event-subscriptions',
        params: { agentId }
      })
      if (response.status !== 200) throw new Error(`GET /mcp-event-subscriptions answered ${response.status}`)
      return response.data
    }, agentId)
    return McpEventSubscriptionSummarySchema.array().parse(data)
  }
  /** The saved watch of one event name; the two watches differ in event, which is all the rows show. */
  const watchFor = (watches: McpEventSubscriptionSummary[], eventName: string) => {
    const matches = watches.filter((watch) => watch.eventName === eventName)
    expect(matches, `exactly one saved watch must carry ${eventName}`).toHaveLength(1)
    return matches[0]!
  }
  const overviewDialog = () => page.getByRole('dialog', { name: LABELS.overview, exact: true })
  /** Opens the session's Overview and its Automations accordion, whose trigger shows the given summary. */
  const openAutomations = async (summary: string): Promise<Locator> => {
    const view = page.locator('[data-ui~="agent.view"]:visible').first()
    const overview = overviewDialog()
    if (!(await overview.isVisible())) await view.getByRole('button', { name: LABELS.overview, exact: true }).click()
    await expect(overview).toBeVisible()
    const section = overview
      .locator('[data-slot="accordion-item"]')
      .filter({ has: page.getByText(LABELS.automations, { exact: true }) })
    const trigger = section.locator('[data-slot="accordion-trigger"]')
    await expect(trigger).toHaveText(new RegExp(`^${escapeRegExp(LABELS.automations)}\\s*${escapeRegExp(summary)}$`))
    if ((await trigger.getAttribute('data-state')) !== 'open') await trigger.click()
    await expect(trigger).toHaveAttribute('data-state', 'open')
    return section
  }
  /** The row of one watch, found by the event name in its title. */
  const rowFor = (section: Locator, eventName: string) =>
    section.locator('div.space-y-1').filter({ has: page.locator(`span[title="${eventName}"]`) })
  const alerts = () => page.getByRole('region', { name: 'notifications', exact: true }).getByRole('alert')
  const successes = () => page.getByRole('region', { name: 'notifications', exact: true }).getByRole('status')
  /** The expired row: a Resume button, no Pause button, and the Paused status under the server name. */
  const expectExpiredRow = async (section: Locator): Promise<Locator> => {
    const row = rowFor(section, EXPIRED_EVENT)
    await expect(row).toHaveCount(1)
    await expect(row.getByRole('button', { name: LABELS.resume, exact: true })).toBeEnabled()
    await expect(row.getByRole('button', { name: LABELS.pause, exact: true })).toHaveCount(0)
    await expect(row.getByText(subtitle(LABELS.paused), { exact: true })).toBeVisible()
    return row
  }
  /** The control row after its resume: a Pause button and the instruction shown for an active watch. */
  const expectResumedControlRow = async (section: Locator): Promise<void> => {
    const row = rowFor(section, CONTROL_EVENT)
    await expect(row).toHaveCount(1)
    await expect(row.getByRole('button', { name: LABELS.pause, exact: true })).toBeEnabled()
    await expect(row.getByRole('button', { name: LABELS.resume, exact: true })).toHaveCount(0)
    await expect(row.getByText(subtitle(CONTROL_INSTRUCTION), { exact: true })).toBeVisible()
  }
  /** Internal signals (`channel.connected`, `terminal.exited`) need no MCP server. */
  const spec: SeededMcpEventWatch[] = [
    {
      key: 'expired',
      scope: 'session',
      eventName: EXPIRED_EVENT,
      instruction: 'Report the connected channel.',
      outcome: { expiredAfterMs: EXPIRES_AFTER_MS }
    },
    { key: 'control', scope: 'session', eventName: CONTROL_EVENT, instruction: CONTROL_INSTRUCTION, outcome: 'paused' }
  ]
  try {
    const providerId = await ensureCustomChatProvider(app, page)
    const agent = (await page.evaluate(
      ({ name, model }) =>
        window.api.ipcApi.request('ai.agent.create', {
          name,
          model,
          type: 'pi-durable',
          configuration: { permission_mode: 'bypassPermissions' }
        }),
      { name: agentName, model: createUniqueModelId(providerId, app.config.customProvider.chatModel) }
    )) as IpcResult<AgentEntity>
    expect(agent.ok, JSON.stringify(agent)).toBe(true)
    if (!agent.ok) throw new Error(agent.error.message)
    agentId = AgentEntitySchema.parse(agent.data).id
    await page.reload()
    const sessionData = await page.evaluate(
      async ({ agentId, name }) => {
        const response = await window.api.dataApi.request({
          id: 'mp215-session',
          method: 'POST',
          path: '/agent-sessions',
          body: { agentId, name, workspace: { type: 'system' } }
        })
        if (response.status !== 201) throw new Error(`POST /agent-sessions answered ${response.status}`)
        return response.data
      },
      { agentId, name: sessionName }
    )
    const sessionId = AgentSessionEntitySchema.parse(sessionData).id

    // Step 1: save a paused ttl watch and a paused persistent watch; read both back through the DataApi.
    const seeded = McpEventSubscriptionSummarySchema.array().parse(
      await seedOwnedMcpEventWatches(app, { agentId, sessionId, watches: spec })
    )
    expect(seeded).toHaveLength(spec.length)
    const expired = watchFor(seeded, EXPIRED_EVENT)
    const control = watchFor(seeded, CONTROL_EVENT)
    expect(expired).toMatchObject({
      scope: 'session',
      sessionId,
      lifecycle: 'ttl',
      status: 'paused',
      lastError: null,
      lastErrorCode: null
    })
    const expiresAt = expired.expiresAt
    if (expiresAt === null) throw new Error('The ttl watch must carry an expiry')
    expect(expiresAt - expired.createdAt).toBeGreaterThanOrEqual(EXPIRES_AFTER_MS - 1_000)
    expect(expiresAt - expired.createdAt).toBeLessThanOrEqual(EXPIRES_AFTER_MS)
    expect(control).toMatchObject({
      scope: 'session',
      sessionId,
      lifecycle: 'persistent',
      expiresAt: null,
      status: 'paused',
      lastError: null,
      lastErrorCode: null
    })
    const saved = await listWatches()
    expect(watchFor(saved, EXPIRED_EVENT)).toEqual(expired)
    expect(watchFor(saved, CONTROL_EVENT)).toEqual(control)

    // Step 2: Overview → Automations lists both triggers as paused; the ttl passes before Resume is clicked.
    await openRoute(`/app/agents?sessionId=${sessionId}`)
    let section = await openAutomations(IDLE_SUMMARY)
    const expiredRow = await expectExpiredRow(section)
    const controlRow = rowFor(section, CONTROL_EVENT)
    await expect(controlRow).toHaveCount(1)
    await expect(controlRow.getByRole('button', { name: LABELS.resume, exact: true })).toBeEnabled()
    await expect(controlRow.getByText(subtitle(LABELS.paused), { exact: true })).toBeVisible()
    await expect
      .poll(() => page.evaluate((expiresAt) => Date.now() - expiresAt, expiresAt), {
        message: 'The ttl must have passed before Resume is clicked'
      })
      .toBeGreaterThan(0)
    await screenshot('MP-215 expired trigger listed as paused')

    // Step 3: Resume of the expired trigger is refused with the expired warning, and the record is untouched.
    await expiredRow.getByRole('button', { name: LABELS.resume, exact: true }).click()
    await expect(alerts()).toHaveText([LABELS.resumeExpired])
    await expect(successes()).toHaveCount(0)
    await expectExpiredRow(section)
    await screenshot('MP-215 expired Resume refused')
    expect(watchFor(await listWatches(), EXPIRED_EVENT)).toEqual(expired)
    expect(watchFor(await listWatches(), CONTROL_EVENT)).toEqual(control)
    // The warning dismisses itself; the control's success toast must not stack on top of it.
    await expect(alerts()).toHaveCount(0)

    // Step 4: the unexpired paused trigger resumes to Active with the success toast.
    await controlRow.getByRole('button', { name: LABELS.resume, exact: true }).click()
    await expect(successes()).toHaveText([LABELS.resumeSuccess])
    await expect(alerts()).toHaveCount(0)
    await expectResumedControlRow(section)
    await expect(section.locator('[data-slot="accordion-trigger"]')).toHaveText(
      new RegExp(`^${escapeRegExp(LABELS.automations)}\\s*${escapeRegExp(LABELS.watching)}$`)
    )
    await screenshot('MP-215 unexpired trigger resumed')
    const resumed = await listWatches()
    expect(watchFor(resumed, CONTROL_EVENT)).toMatchObject({
      status: 'active',
      lifecycle: 'persistent',
      expiresAt: null,
      lastError: null,
      lastErrorCode: null
    })
    expect(watchFor(resumed, EXPIRED_EVENT)).toEqual(expired)

    // Step 5: reopening the conversation still lists the expired trigger as paused with its Resume button.
    await page.keyboard.press('Escape')
    await expect(overviewDialog()).toBeHidden()
    await page.reload()
    await openRoute(`/app/agents?sessionId=${sessionId}`)
    section = await openAutomations(LABELS.watching)
    await expectExpiredRow(section)
    await expectResumedControlRow(section)
    await screenshot('MP-215 expired trigger still paused after reopening')
    const reopened = await listWatches()
    expect(watchFor(reopened, EXPIRED_EVENT)).toEqual(expired)
    expect(watchFor(reopened, CONTROL_EVENT).status).toBe('active')

    // Step 6: a restart neither drops nor reactivates the expired record.
    await page.keyboard.press('Escape')
    await expect(overviewDialog()).toBeHidden()
    page = await app.restart('authenticated')
    await dismissOnboarding(page)
    await openRoute(`/app/agents?sessionId=${sessionId}`)
    section = await openAutomations(LABELS.watching)
    await expectExpiredRow(section)
    await screenshot('MP-215 expired trigger still paused after the restart')
    const restarted = await listWatches()
    expect(watchFor(restarted, EXPIRED_EVENT)).toEqual(expired)
    expect(watchFor(restarted, CONTROL_EVENT).status).toBe('active')
  } finally {
    let cleanupErrors: string[] = []
    try {
      page = await app.mainWindow()
    } catch (error) {
      cleanupErrors.push(`Cannot reconnect to the application for cleanup: ${String(error)}`)
    }
    cleanupErrors.push(
      ...(await page
        .evaluate(
          async ({ agentId, agentName }) => {
            const errors: string[] = []
            const failure = (result: Extract<IpcResult<unknown>, { ok: false }>) =>
              `${result.error.code}: ${result.error.message}`
            if (agentId) {
              const watches = await window.api.dataApi.request({
                id: 'mp215-cleanup-watches',
                method: 'GET',
                path: '/mcp-event-subscriptions',
                params: { agentId }
              })
              if (watches.status !== 200) errors.push(`Cannot list case watches for cleanup (${watches.status})`)
              for (const watch of (watches.data as Array<{ id: string }> | undefined) ?? []) {
                const removed = (await window.api.ipcApi.request('mcp.events.delete_subscription', {
                  subscriptionId: watch.id
                })) as IpcResult<boolean>
                if (!removed.ok) errors.push(`Cannot delete case watch ${watch.id} (${failure(removed)})`)
                else if (!removed.data) errors.push(`Case watch ${watch.id} was already gone`)
              }
              const deleted = (await window.api.ipcApi.request('ai.agent.delete_permanently', {
                agentId,
                deleteSessions: true
              })) as IpcResult<{ deleted: boolean }>
              if (!deleted.ok) errors.push(`Cannot delete case agent (${failure(deleted)})`)
              else if (!deleted.data.deleted) errors.push('Case agent was not active, so the purge removed nothing')
              const remaining = await window.api.dataApi.request({
                id: 'mp215-verify-watches',
                method: 'GET',
                path: '/mcp-event-subscriptions',
                params: { agentId }
              })
              if (remaining.status !== 200 || ((remaining.data as Array<{ id: string }> | undefined) ?? []).length > 0)
                errors.push('Cleanup left case watches saved')
            }
            const agents = await window.api.dataApi.request({
              id: 'mp215-verify-agents',
              method: 'GET',
              path: '/agents',
              params: { limit: 500 }
            })
            if (
              agents.status !== 200 ||
              ((agents.data as { items: AgentEntity[] } | undefined)?.items ?? []).some(
                (candidate) => candidate.name === agentName
              )
            )
              errors.push('Cleanup left the case agent active')
            return errors
          },
          { agentId, agentName }
        )
        .catch((error: unknown) => [String(error)]))
    )
    expect.soft(cleanupErrors, 'Case cleanup must not leave resources or mask the original failure').toEqual([])
  }
}
