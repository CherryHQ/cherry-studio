import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import { AgentEntitySchema } from '@shared/data/api/schemas/agents'
import { AgentSessionEntitySchema } from '@shared/data/api/schemas/agentSessions'
import type { AgentEntity } from '@shared/data/types/agent'
import { createUniqueModelId } from '@shared/data/types/model'
import type { IpcResult } from '@shared/ipc/errors/IpcError'
import {
  MCP_EVENTS_CIRCUIT_BREAKER_LIMIT,
  McpEventSubscriptionSummarySchema,
  type McpEventSubscriptionSummary
} from '@shared/types/mcpEvents'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import {
  INTERNAL_EVENTS_SERVER_NAME,
  seedOwnedMcpEventWatches,
  type SeededMcpEventWatch
} from '../helpers/mcpEventWatches'
import { ensureCustomChatProvider } from '../helpers/models'
import { dismissOnboarding } from '../helpers/navigation'
import type { RegressionApp } from '../RegressionApp'

type Language = 'zh-CN' | 'en-US'
type WatchKey = 'kill_switch' | 'server_changed' | 'circuit_breaker' | 'external'

/** `settings.mcp.events.reason.circuit_breaker` renders the shared breaker limit; a changed limit must follow. */
const LIMIT = String(MCP_EVENTS_CIRCUIT_BREAKER_LIMIT)
/** The external transport error is saved verbatim and never translated. */
const TRANSPORT_ERROR = 'Transport unavailable: ECONNRESET'
/**
 * The English sentences the main process persisted before the reasons were localized (matched exactly by
 * `McpAutomationReadService` for old records); neither language may show them.
 */
const LEGACY_ENGLISH_REASONS = [
  'Paused via global Kill Switch',
  'MCP server disabled, removed, or reconfigured; subscription paused'
]

/** Catalog wording of the session view, pinned per language: `settings.mcp.events.*` and `agent.right_pane.*`. */
const LABELS: Record<
  Language,
  Record<WatchKey | 'paused' | 'circuit_open' | 'overview' | 'automations' | 'standing', string>
> = {
  'zh-CN': {
    kill_switch: '已通过全局停止开关暂停',
    server_changed: 'MCP 服务器已停用、移除或重新配置，订阅已暂停并已清除游标',
    circuit_breaker: `连续 ${LIMIT} 次无人值守触发后已熔断`,
    external: TRANSPORT_ERROR,
    paused: '已暂停',
    circuit_open: '已熔断',
    overview: '概览',
    automations: '自动化',
    standing: '常驻触发器'
  },
  'en-US': {
    kill_switch: 'Paused via global kill switch',
    server_changed: 'MCP server was disabled, removed, or reconfigured; subscription paused and cursor cleared',
    circuit_breaker: `Circuit breaker opened after ${LIMIT} consecutive unattended fires`,
    external: TRANSPORT_ERROR,
    paused: 'Paused',
    circuit_open: 'Paused (circuit open)',
    overview: 'Overview',
    automations: 'Automations',
    standing: 'Standing trigger'
  }
}

/** Status label each saved outcome renders under: the breaker opens the circuit, the others pause. */
const STATUS_OF: Record<WatchKey, 'paused' | 'circuit_open'> = {
  kill_switch: 'paused',
  server_changed: 'paused',
  circuit_breaker: 'circuit_open',
  external: 'paused'
}

/**
 * MP-206: built-in pause and circuit-breaker reasons of saved MCP event watches follow the interface language.
 *
 * Four watches of one Agent conversation are saved with the product's own service: a kill-switch pause, a
 * server-change pause, an open circuit breaker and a transport error. Under zh-CN the Overview → Automations
 * section shows the three built-in reasons in Chinese (the breaker names the 15-fire threshold) under the
 * localized 已暂停 / 已熔断 labels with amber pause icons, while `Transport unavailable: ECONNRESET` stays
 * verbatim. The conversation is then reopened in en-US and, after a restart, in zh-CN again: every reason is
 * rendered in the current language each time.
 */
export async function mcpEventPauseReasonLocalization(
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
  testInfo.annotations.push(
    {
      type: 'data-source',
      description:
        'Real Electron UI, IpcApi (mcp.events.kill_all, navigation) and DataApi (/agent-sessions, ' +
        "/mcp-event-subscriptions). The four saved watches are created and paused by the owned application's " +
        'McpEventSubscriptionService through the main-process inspector: createSubscription (the entry point of ' +
        'the mcp_events_watch Agent tool), flushBatch tripping the circuit breaker, and pauseSubscription. ' +
        'No model request, network or external MCP server is involved.'
    },
    {
      type: 'uncovered',
      description:
        'The natural triggers of the saved outcomes are not exercised: a real server disable or removal (needs an ' +
        'external events-capable MCP server), fifteen real unattended fires, and a live transport failure (needs ' +
        'an external MCP event connection to drop). The kill switch is invoked through its IpcApi route because ' +
        'the renderer has no kill-switch control.'
    }
  )
  const language = await page.evaluate(() => window.api.preference.get('app.language'))
  const agentName = app.resourceName('Event watch Agent')
  const sessionName = app.resourceName('Paused event watches')
  let agentId: string | undefined
  const setLanguage = async (next: Language) => {
    await page.evaluate((value) => window.api.preference.set('app.language', value), next)
    await expect(page.locator('html')).toHaveAttribute('lang', next)
  }
  const openRoute = (path: string) =>
    page.evaluate((value) => window.api.ipcApi.request('navigation.open_route_in_main', { path: value }), path)
  /** Every saved watch, or one Agent's, as the DataApi projects them for the session view. */
  const listWatches = async (owner?: string): Promise<McpEventSubscriptionSummary[]> => {
    const data = await page.evaluate(async (owner) => {
      const response = await window.api.dataApi.request({
        id: 'mp206-watches',
        method: 'GET',
        path: '/mcp-event-subscriptions',
        params: owner ? { agentId: owner } : undefined
      })
      if (response.status !== 200) throw new Error(`GET /mcp-event-subscriptions answered ${response.status}`)
      return response.data
    }, owner)
    return McpEventSubscriptionSummarySchema.array().parse(data)
  }
  /**
   * The saved watch of one spec entry: the DataApi lists are ordered by `updatedAt` (newest first), not by spec order,
   * and the kill-switch and standing watches share `knowledge.index_ready`, so only (scope, eventName) identifies one.
   */
  const byKey = (watches: McpEventSubscriptionSummary[], spec: SeededMcpEventWatch[], key: WatchKey) => {
    const entry = spec.find((candidate) => candidate.key === key)
    if (!entry) throw new Error(`No spec entry for ${key}`)
    const matches = watches.filter((watch) => watch.scope === entry.scope && watch.eventName === entry.eventName)
    expect(matches, `${key}: exactly one saved watch must carry ${entry.scope}:${entry.eventName}`).toHaveLength(1)
    return matches[0]!
  }
  /** Opens the session's Overview and its Automations accordion in the current language. */
  const openAutomations = async (current: Language): Promise<Locator> => {
    const labels = LABELS[current]
    const view = page.locator('[data-ui~="agent.view"]:visible').first()
    const overview = page.getByRole('dialog', { name: labels.overview, exact: true })
    if (!(await overview.isVisible())) await view.getByRole('button', { name: labels.overview, exact: true }).click()
    await expect(overview).toBeVisible()
    const section = overview
      .locator('[data-slot="accordion-item"]')
      .filter({ has: page.locator(`span[title="${labels.automations}"]`) })
    const trigger = section.locator('[data-slot="accordion-trigger"]')
    await expect(trigger).toHaveText(new RegExp(`^${labels.automations}\\s*${spec.length}$`))
    if ((await trigger.getAttribute('data-state')) !== 'open') await trigger.click()
    await expect(trigger).toHaveAttribute('data-state', 'open')
    return section
  }
  /** The row of one watch: event name, plus the standing-trigger badge that tells the agent-scoped one apart. */
  const rowFor = (section: Locator, current: Language, key: WatchKey): Locator => {
    const labels = LABELS[current]
    const badge = page.getByText(labels.standing, { exact: true })
    const scoped = key === 'external'
    return section
      .locator('div.space-y-1')
      .filter({ has: page.locator(`span[title="${spec.find((watch) => watch.key === key)?.eventName}"]`) })
      .filter(scoped ? { has: badge } : { hasNot: badge })
  }
  /** Resolved colors of the theme tokens, read the same way the browser reports an element's color. */
  const tokenColors = () =>
    page.evaluate(() => {
      const probe = document.createElement('span')
      document.body.appendChild(probe)
      probe.style.color = 'var(--warning)'
      const warning = getComputedStyle(probe).color
      probe.style.color = 'var(--muted-foreground)'
      const muted = getComputedStyle(probe).color
      probe.remove()
      return { warning, muted }
    })
  /** Every watch row: localized status and reason, the threshold in the breaker text, verbatim external text, amber icon. */
  const expectAutomations = async (section: Locator, current: Language): Promise<void> => {
    const labels = LABELS[current]
    const colors = await tokenColors()
    expect(colors.warning, 'the warning token must differ from the muted text color').not.toBe(colors.muted)
    for (const key of Object.keys(STATUS_OF) as WatchKey[]) {
      const row = rowFor(section, current, key)
      await expect(row).toHaveCount(1)
      const status = `${INTERNAL_EVENTS_SERVER_NAME} · ${labels[STATUS_OF[key]]}`
      await expect(row.locator('p.truncate')).toHaveText(status)
      await expect(row.locator('p.truncate')).toHaveAttribute('title', status)
      const reason = row.locator('p.line-clamp-2')
      await expect(reason).toHaveText(labels[key])
      await expect(reason).toHaveAttribute('title', labels[key])
      await expect(reason).toHaveClass(/text-warning/)
      const icon = row.locator('svg.lucide-pause')
      await expect(icon).toHaveCount(1)
      expect(await icon.evaluate((node) => getComputedStyle(node).color), `${key}: the pause icon is amber`).toBe(
        colors.warning
      )
    }
    await expect(rowFor(section, current, 'circuit_breaker').locator('p.line-clamp-2')).toContainText(LIMIT)
    // The built-in reasons of the other language, and the pre-localization English sentences, must be gone.
    const other = current === 'zh-CN' ? 'en-US' : 'zh-CN'
    for (const foreign of [LABELS[other].kill_switch, LABELS[other].server_changed, LABELS[other].circuit_breaker]) {
      await expect(section).not.toContainText(foreign)
    }
    for (const legacy of LEGACY_ENGLISH_REASONS) await expect(section).not.toContainText(legacy)
  }
  /** Internal signals (`knowledge.index_ready`, `terminal.exited`, `channel.connected`) need no MCP server. */
  const spec: SeededMcpEventWatch[] = [
    {
      key: 'kill_switch',
      scope: 'session',
      eventName: 'knowledge.index_ready',
      instruction: 'Report the indexed item.',
      outcome: 'kill_switch'
    },
    {
      key: 'server_changed',
      scope: 'session',
      eventName: 'terminal.exited',
      instruction: 'Report the exit code.',
      outcome: 'server_changed'
    },
    {
      key: 'circuit_breaker',
      scope: 'session',
      eventName: 'channel.connected',
      instruction: 'Report the connected channel.',
      outcome: 'circuit_breaker'
    },
    // The standing trigger shares its event with the kill-switch watch; its scope and badge tell the two apart.
    {
      key: 'external',
      scope: 'agent',
      eventName: 'knowledge.index_ready',
      instruction: 'Report the indexed item.',
      outcome: { transportError: TRANSPORT_ERROR }
    }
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
          id: 'mp206-session',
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

    // Step 1: save four watches; the breaker, the server change and the transport error through the service,
    // the kill switch through its IpcApi route. Read every record back through the DataApi.
    const seeded = McpEventSubscriptionSummarySchema.array().parse(
      await seedOwnedMcpEventWatches(app, { agentId, sessionId, watches: spec })
    )
    expect(seeded).toHaveLength(spec.length)
    expect(byKey(seeded, spec, 'circuit_breaker')).toMatchObject({
      status: 'circuit_open',
      lastError: null,
      lastErrorCode: 'circuit_breaker',
      consecutiveAutoFires: MCP_EVENTS_CIRCUIT_BREAKER_LIMIT
    })
    expect(byKey(seeded, spec, 'server_changed')).toMatchObject({
      status: 'paused',
      lastError: null,
      lastErrorCode: 'server_changed'
    })
    expect(byKey(seeded, spec, 'external')).toMatchObject({
      status: 'paused',
      lastError: TRANSPORT_ERROR,
      lastErrorCode: null
    })
    expect(byKey(seeded, spec, 'kill_switch')).toMatchObject({ status: 'active', lastError: null, lastErrorCode: null })
    // The switch pauses every active watch in the app; the case's kill-switch watch is the one still active.
    const activeBefore = (await listWatches()).filter((watch) => watch.status === 'active')
    expect(activeBefore.map((watch) => watch.id)).toContain(byKey(seeded, spec, 'kill_switch').id)
    const killed = (await page.evaluate(() => window.api.ipcApi.request('mcp.events.kill_all'))) as IpcResult<number>
    expect(killed.ok, JSON.stringify(killed)).toBe(true)
    if (!killed.ok) throw new Error(killed.error.message)
    expect(killed.data).toBe(activeBefore.length)
    const saved = await listWatches(agentId)
    expect(saved).toHaveLength(spec.length)
    expect(byKey(saved, spec, 'kill_switch')).toMatchObject({
      scope: 'session',
      sessionId,
      status: 'paused',
      lastError: null,
      lastErrorCode: 'kill_switch'
    })
    expect(byKey(saved, spec, 'circuit_breaker')).toMatchObject({
      status: 'circuit_open',
      lastErrorCode: 'circuit_breaker',
      lastError: null
    })
    expect(byKey(saved, spec, 'external')).toMatchObject({
      scope: 'agent',
      sessionId: null,
      status: 'paused',
      lastErrorCode: null,
      lastError: TRANSPORT_ERROR
    })

    // Step 2-3: zh-CN shows the built-in reasons in Chinese, the threshold, verbatim transport text, localized
    // status labels and amber icons.
    await setLanguage('zh-CN')
    await openRoute(`/app/agents?sessionId=${sessionId}`)
    await screenshot('MP-206 zh-CN conversation before the Overview')
    let section = await openAutomations('zh-CN')
    await expectAutomations(section, 'zh-CN')
    await screenshot('MP-206 zh-CN Automations reasons')

    // Step 4: the open Overview follows a live language switch, and the reopened conversation renders in en-US.
    await setLanguage('en-US')
    section = await openAutomations('en-US')
    await expectAutomations(section, 'en-US')
    await screenshot('MP-206 en-US Automations reasons after the live switch')
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog', { name: LABELS['en-US'].overview, exact: true })).toBeHidden()
    await page.reload()
    await openRoute(`/app/agents?sessionId=${sessionId}`)
    section = await openAutomations('en-US')
    await expectAutomations(section, 'en-US')
    await screenshot('MP-206 en-US Automations reasons after reopening')

    // Step 4 again: back to zh-CN, the saved watches survive a restart and render in Chinese on a fresh open.
    await page.keyboard.press('Escape')
    await setLanguage('zh-CN')
    page = await app.restart('authenticated')
    await dismissOnboarding(page)
    await openRoute(`/app/agents?sessionId=${sessionId}`)
    section = await openAutomations('zh-CN')
    await expectAutomations(section, 'zh-CN')
    await screenshot('MP-206 zh-CN Automations reasons after the restart')
    expect(await listWatches(agentId)).toEqual(saved.map((watch) => ({ ...watch, updatedAt: expect.any(Number) })))
  } finally {
    const cleanupErrors: string[] = []
    try {
      page = await app.mainWindow()
      cleanupErrors.push(
        ...(await page
          .evaluate(
            async ({ agentId, agentName }) => {
              const errors: string[] = []
              const failure = (result: Extract<IpcResult<unknown>, { ok: false }>) =>
                `${result.error.code}: ${result.error.message}`
              if (agentId) {
                const watches = await window.api.dataApi.request({
                  id: 'mp206-cleanup-watches',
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
                  id: 'mp206-verify-watches',
                  method: 'GET',
                  path: '/mcp-event-subscriptions',
                  params: { agentId }
                })
                if (
                  remaining.status !== 200 ||
                  ((remaining.data as Array<{ id: string }> | undefined) ?? []).length > 0
                )
                  errors.push('Cleanup left case watches saved')
              }
              const agents = await window.api.dataApi.request({
                id: 'mp206-verify-agents',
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
    } finally {
      try {
        await page.evaluate((value) => window.api.preference.set('app.language', value), language)
      } catch (error) {
        cleanupErrors.push(`Cannot restore the interface language: ${String(error)}`)
      }
    }
    expect.soft(cleanupErrors, 'Case cleanup must not leave resources or mask the original failure').toEqual([])
  }
}
