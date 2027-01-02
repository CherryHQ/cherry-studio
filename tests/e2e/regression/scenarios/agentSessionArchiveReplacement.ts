import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import type { AgentSessionEntity, LatestAgentSessionResponse } from '@shared/data/api/schemas/agentSessions'
import type { AgentEntity } from '@shared/data/types/agent'
import { createUniqueModelId } from '@shared/data/types/model'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { test } from '../fixture'
import { ensureCustomChatProvider } from '../helpers/models'
import { readActiveRoute, selectSidebarApp } from '../helpers/navigation'
import { closeSettings } from '../helpers/settings'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'

/** Both removals share one replacement plan in the session list but reach it through different UI. */
type Removal = 'archive' | 'delete-permanently'

interface SeededTasks {
  /** Agent A's newest task: active when the removal starts. */
  active: AgentSessionEntity
  /** Agent B's only task, created between Agent A's two tasks. */
  other: AgentSessionEntity
  /** Agent A's older task: the expected first replacement. */
  remaining: AgentSessionEntity
}

const ARCHIVE = en['common.archive']
const DELETE_PERMANENTLY = en['common.delete_permanently']
/** Time bucket headers in list order, as the en-US list renders them. */
const TIME_BUCKETS = [
  en['agent.session.group.today'],
  en['agent.session.group.yesterday'],
  en['agent.session.group.this_week'],
  en['agent.session.group.earlier']
]
const [TODAY] = TIME_BUCKETS

const FLOWS: ReadonlyArray<{ grouping: 'agent' | 'time'; removal: Removal }> = [
  { grouping: 'agent', removal: 'archive' },
  { grouping: 'time', removal: 'archive' },
  { grouping: 'time', removal: 'delete-permanently' }
]

/**
 * MP-243: removing the active task from the Agent session list (Archive or Delete Permanently) selects the same
 * Agent's neighbouring task — the next row of the same time bucket in Time grouping, or of the same Agent group —
 * even when another Agent's task sits right below it in the list; another Agent's latest task takes over only
 * after the Agent has no task left.
 */
export async function agentSessionArchiveReplacement(
  app: RegressionApp,
  page: Page,
  testInfo: TestInfo
): Promise<void> {
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Two case-owned Agents and three tasks per flow are seeded through IpcApi and DataApi without any model ' +
      'turn; the session list, its context menu, the permanent delete confirmation, the archived or purged ' +
      'records and the active task route are real.'
  })
  testInfo.annotations.push({
    type: 'uncovered',
    description:
      'The cross-bucket fallback (Agent A keeps only a Yesterday / This week / Earlier task while Agent B shares ' +
      "the active task's Today bucket): a task's lastActivityAt is fixed to its createdAt on insert and only " +
      'conversation activity or a history import advances it, so no DataApi or IpcApi seed can move a task out ' +
      "of Today without a model turn. Covered by the renderer test 'stays inside the same agent when archiving " +
      "the active session in time grouping' in Sessions.test.tsx."
  })
  // List preferences are shared with later cases, so the original values come back.
  const preferences = await page.evaluate(async () => ({
    displayMode: await window.api.preference.get('agent.session.display_mode'),
    sort: await window.api.preference.get('agent.session.sort'),
    position: await window.api.preference.get('agent.session.position'),
    menuMode: await window.api.preference.get('menu.presentation_mode')
  }))
  const agentNames = [app.resourceName('Agent A'), app.resourceName('Agent B')]
  const agents: AgentEntity[] = []
  const sessions: AgentSessionEntity[] = []

  const list = () => page.getByTestId('resource-list-session').filter({ visible: true }).last()
  // ResourceList.Item stamps each row with `id="resource-list-option-<session id>"`.
  const rowSelector = (session: AgentSessionEntity) =>
    `[data-testid="agent-session-row"][id="resource-list-option-${encodeURIComponent(session.id)}"]`
  const rowOf = (session: AgentSessionEntity) => list().locator(rowSelector(session))
  const timeBucketHeader = (name: string) => list().getByRole('button', { name, exact: true })
  const reveal = (target: Locator) => revealVirtualized(page, list().getByRole('listbox'), target)
  const expectRow = async (session: AgentSessionEntity) => {
    await reveal(rowOf(session))
    await expect(rowOf(session), `${session.name} must render one row`).toHaveCount(1)
    await expect(rowOf(session)).toContainText(session.name)
  }
  const sessionStatus = async (id: string) => {
    const response = await page.evaluate(
      (path) => window.api.dataApi.request({ id: 'mp243-session-status', method: 'GET', path }),
      `/agent-sessions/${id}`
    )
    return response.status
  }
  const archivedIds = async (ids: string[]) => {
    const response = await page.evaluate(
      (ids) =>
        window.api.dataApi.request({
          id: 'mp243-archived',
          method: 'GET',
          path: '/agent-sessions',
          params: { inTrash: true, ids }
        }),
      ids
    )
    expect(response.status).toBe(200)
    return ((response.data as { items: AgentSessionEntity[] } | undefined)?.items ?? []).map((item) => item.id)
  }
  /** The tab URL is the conversation's sole identity channel; the active tab route is read from the persisted tab cache. */
  const activeRouteSessionId = async () => (await readActiveRoute(page))?.params.sessionId ?? null
  const latestActiveSessionId = async () => {
    const latest = await page.evaluate(() =>
      window.api.dataApi.request({ id: 'mp243-latest', method: 'GET', path: '/agent-sessions/latest' })
    )
    expect(latest.status).toBe(200)
    return (latest.data as LatestAgentSessionResponse | undefined)?.session?.id ?? null
  }
  // Agent groups start collapsed and their label click selects the first task, so the chevron expands them.
  const expandAgentGroup = async (name: string) => {
    const label = list().getByRole('button', { name, exact: true })
    await reveal(label)
    await expect(label).toHaveCount(1)
    await label.hover()
    const chevron = label.locator('xpath=..').locator(':scope > [aria-expanded]')
    if ((await chevron.getAttribute('aria-expanded')) === 'false') await chevron.click()
    await expect(chevron, `${name}: the group must be expanded`).toHaveAttribute('aria-expanded', 'true')
  }
  // Time grouping hides the header of the only bucket, so an all-Today list has no toggle and nothing to expand;
  // with several buckets each header is a toggle named after its label; toggle or rows prove the list has loaded.
  const expandToday = async (seeded: SeededTasks) => {
    const today = timeBucketHeader(TODAY)
    await reveal(today)
    const seededRows = list().locator([seeded.remaining, seeded.other, seeded.active].map(rowSelector).join(', '))
    await expect
      .poll(async () => (await today.count()) + (await seededRows.count()), {
        message: 'Time grouping must render the Today toggle or the seeded tasks'
      })
      .toBeGreaterThan(0)
    if ((await today.count()) === 0) {
      // No Today toggle is only the sole-bucket state, so no other bucket toggle may exist either.
      for (const name of TIME_BUCKETS) {
        await expect(timeBucketHeader(name), `${name} toggle without a Today toggle`).toHaveCount(0)
      }
      return
    }
    if ((await today.getAttribute('aria-expanded')) !== 'true') await today.click()
    await expect(today).toHaveAttribute('aria-expanded', 'true')
  }
  /** Removes the active task through its row menu and verifies the record left the active list. */
  const removeActiveTask = async (session: AgentSessionEntity, removal: Removal) => {
    await reveal(rowOf(session))
    await expect(rowOf(session), `${session.name} must be the active task`).toHaveAttribute('aria-selected', 'true')
    await rowOf(session).click({ button: 'right' })
    if (removal === 'archive') {
      await page.getByRole('menuitem', { name: ARCHIVE, exact: true }).click()
    } else {
      // The shortcut rides along as assistive text, so the item name is a prefix match.
      await page.getByRole('menuitem', { name: new RegExp(`^${DELETE_PERMANENTLY}`) }).click()
      const dialog = page.getByRole('dialog', {
        name: en['conversation.delete_permanently.title'].replace('{{name}}', session.name),
        exact: true
      })
      await expect(dialog).toBeVisible()
      await dialog.getByRole('button', { name: DELETE_PERMANENTLY, exact: true }).click()
      await expect(dialog).toBeHidden()
    }
    await expect(rowOf(session), `${session.name} must leave the session list`).toHaveCount(0)
    await expect
      .poll(() => sessionStatus(session.id), { message: `${session.name} must no longer be an active task` })
      .toBe(404)
    // Archive moves the task to the Archive; Delete Permanently purges the record.
    expect(await archivedIds([session.id]), `${session.name} in the Archive`).toEqual(
      removal === 'archive' ? [session.id] : []
    )
  }
  /** Agent and Time groupings both expand the groups that hold the seeded tasks. */
  const revealSeededTasks = async (grouping: 'agent' | 'time', seeded: SeededTasks) => {
    if (grouping === 'agent') {
      for (const name of agentNames) await expandAgentGroup(name)
    } else {
      await expandToday(seeded)
    }
    for (const session of [seeded.remaining, seeded.other, seeded.active]) await expectRow(session)
  }

  try {
    await test.step('1) Seed two case-owned Agents', async () => {
      // The agent.model column references the model table, so the custom provider's chat model must exist.
      const providerId = await ensureCustomChatProvider(app, page)
      await closeSettings(page)
      const model = createUniqueModelId(providerId, app.config.customProvider.chatModel)
      for (const name of agentNames) {
        const created = (await page.evaluate(
          ({ name, model }) =>
            window.api.ipcApi.request('ai.agent.create', { type: 'claude-code' as const, name, model }),
          { name, model }
        )) as IpcResult<AgentEntity>
        if (!created.ok) throw new Error(`Agent "${name}" was not created: ${created.error.message}`)
        agents.push(created.data)
      }
    })

    for (const [index, { grouping, removal }] of FLOWS.entries()) {
      const flow = `${index + 2}) ${grouping} grouping, ${removal}`
      const seeded = {} as SeededTasks
      const createTask = async (agent: AgentEntity, label: string, after?: AgentSessionEntity) => {
        // Tasks created within the same millisecond tie on lastActivityAt and fall back to id order.
        if (after) await page.waitForFunction((createdAt) => Date.now() > Date.parse(createdAt), after.createdAt)
        const name = `MP-243 #${index + 1} ${label}`
        const created = await page.evaluate(
          ({ agentId, name }) =>
            window.api.dataApi.request({
              id: 'mp243-create',
              method: 'POST',
              path: '/agent-sessions',
              body: { agentId, name, workspace: { type: 'system' } }
            }),
          { agentId: agent.id, name }
        )
        expect(created.status, `create ${name}`).toBe(201)
        const session = created.data as AgentSessionEntity
        sessions.push(session)
        return session
      }

      await test.step(`${flow}: seed Agent A's older task, Agent B's task, then Agent A's newer task`, async () => {
        // lastActivityAt is fixed to createdAt on insert, so creation order is the activity order: Agent B's
        // task ends up between Agent A's two tasks in Time grouping, where a display-neighbour pick would land.
        seeded.remaining = await createTask(agents[0], 'A older')
        seeded.other = await createTask(agents[1], 'B latest', seeded.remaining)
        seeded.active = await createTask(agents[0], 'A newer', seeded.other)
      })

      await test.step(`${flow}: open the Work session list`, async () => {
        await page.evaluate(
          (grouping) =>
            window.api.preference.setMultiple({
              'agent.session.display_mode': grouping,
              'agent.session.position': 'left',
              'agent.session.sort': { by: 'lastActivityAt' as const, direction: 'desc' as const },
              'menu.presentation_mode': 'cherry'
            }),
          grouping
        )
        await page.reload()
        await expect(page.locator('html')).toHaveAttribute('lang', 'en-US')
        await selectSidebarApp(page, 'Work')
        const view = page.locator('[data-ui~="agent.view"]:visible')
        const showSidebar = view.getByRole('button', { name: 'Show Sidebar', exact: true })
        if (await showSidebar.isVisible()) await showSidebar.click()
        await expect(list().getByRole('listbox')).toBeVisible()
        await expect
          .poll(() => page.evaluate(() => window.api.preference.get('agent.session.display_mode')))
          .toBe(grouping)
        await revealSeededTasks(grouping, seeded)
        if (grouping === 'time') {
          const tops = await Promise.all(
            [seeded.active, seeded.other, seeded.remaining].map(async (session) => {
              const box = await rowOf(session).boundingBox()
              expect(box, `${session.name} must be laid out`).not.toBeNull()
              return box!.y
            })
          )
          expect(tops[0], 'Agent A newer task above Agent B task').toBeLessThan(tops[1])
          expect(tops[1], 'Agent B task above Agent A older task').toBeLessThan(tops[2])
        }
      })

      await test.step(`${flow}: removing the active Agent A task keeps the replacement inside Agent A`, async () => {
        await reveal(rowOf(seeded.active))
        await rowOf(seeded.active).click()
        await expect(rowOf(seeded.active)).toHaveAttribute('aria-selected', 'true')
        await expect.poll(activeRouteSessionId).toBe(seeded.active.id)
        await removeActiveTask(seeded.active, removal)
        await reveal(rowOf(seeded.remaining))
        await expect(rowOf(seeded.remaining), "Agent A's older task takes over").toHaveAttribute(
          'aria-selected',
          'true'
        )
        await reveal(rowOf(seeded.other))
        await expect(rowOf(seeded.other), "another Agent's task must not take over").toHaveAttribute(
          'aria-selected',
          'false'
        )
        await expect.poll(activeRouteSessionId).toBe(seeded.remaining.id)
      })

      await test.step(`${flow}: removing Agent A's last task falls back to the globally latest task`, async () => {
        await expect
          .poll(latestActiveSessionId, { message: 'Agent B task is the latest active task of the whole run' })
          .toBe(seeded.other.id)
        await removeActiveTask(seeded.remaining, removal)
        await reveal(rowOf(seeded.other))
        await expect(rowOf(seeded.other), 'the globally latest task takes over').toHaveAttribute(
          'aria-selected',
          'true'
        )
        await expect.poll(activeRouteSessionId).toBe(seeded.other.id)
        for (const session of [seeded.active, seeded.remaining]) await expect(rowOf(session)).toHaveCount(0)
        await screenshot(`MP-243 ${grouping} ${removal}`)
      })
    }
  } finally {
    const cleanupPage = await app.mainWindow().catch(() => page)
    const leftovers = await cleanupPage.evaluate(
      async ({ preferences, sessionIds, agentIds }) => {
        await window.api.preference.setMultiple({
          'agent.session.display_mode': preferences.displayMode,
          'agent.session.sort': preferences.sort,
          'agent.session.position': preferences.position,
          'menu.presentation_mode': preferences.menuMode
        })
        // Archive leaves tasks in the Archive and Delete Permanently purges them, so both scopes are emptied.
        await window.api.ipcApi.request('ai.agent.session.delete_permanently', { sessionIds })
        await window.api.ipcApi.request('ai.agent.session.delete', { sessionIds, permanent: true })
        for (const agentId of agentIds) {
          const deleted = (await window.api.ipcApi.request('ai.agent.delete_permanently', {
            agentId,
            deleteSessions: true
          })) as IpcResult<{ deleted: boolean }>
          if (!deleted.ok || !deleted.data.deleted) throw new Error(`Case Agent ${agentId} cleanup failed`)
        }
        if (sessionIds.length === 0) return []
        // Each deletion reports only the rows it removed, so a task the Delete Permanently flow already purged
        // is in no deletedIds: the end state of both scopes is read back instead of collecting returned ids.
        const remaining = new Set<string>()
        for (const inTrash of [false, true]) {
          const response = await window.api.dataApi.request({
            id: 'mp243-remaining',
            method: 'GET',
            path: '/agent-sessions',
            params: { ids: sessionIds, inTrash }
          })
          if (response.status !== 200) {
            throw new Error(`Reading the case tasks (inTrash: ${inTrash}) failed: ${response.status}`)
          }
          for (const item of (response.data as { items: AgentSessionEntity[] } | undefined)?.items ?? [])
            remaining.add(item.id)
        }
        return sessionIds.filter((id) => remaining.has(id))
      },
      { preferences, sessionIds: sessions.map((session) => session.id), agentIds: agents.map((agent) => agent.id) }
    )
    expect(leftovers, 'cleanup must purge every case task').toEqual([])
  }
}
