import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import { AgentEntitySchema } from '@shared/data/api/schemas/agents'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { ArchiveEntry } from '@shared/data/api/schemas/archives'
import type { DataResponse, HttpMethod } from '@shared/data/api/types'
import { createUniqueModelId } from '@shared/data/types/model'
import type { Pin } from '@shared/data/types/pin'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { builtinAssistantAgent, selectAgentWorkspace } from '../helpers/agents'
import { selectSidebarApp } from '../helpers/navigation'
import { closeSettings, openSettingsSection } from '../helpers/settings'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'

const TRIGGER = 'Archive all conversations'
const confirmWithCount = (name: string, count: number) =>
  `Archive all conversations of “${name}” (${count} total)? The Agent will be kept. You can restore the conversations from Settings → Archive.`

export async function mp161ArchiveAllSessions(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const attach = (name: string, body: unknown) =>
    testInfo.attach(name, { body: JSON.stringify(body, null, 2), contentType: 'application/json' })
  testInfo.annotations.push({
    type: 'data-source',
    description: 'One real Pi reply served by a loopback mock chat server; real Electron UI, IPC and persisted data.'
  })
  await page.addLocatorHandler(
    page.getByRole('dialog').filter({ hasText: 'Enable the API Gateway?' }),
    async (dialog) => {
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    }
  )

  const reply = 'MP161_ARCHIVE_REPLY_OK'
  const prompt = `Reply with the exact text ${reply} and nothing else.`
  const stamp = Date.now()
  const names = {
    content: `MP161 content ${stamp}`,
    pinned: `MP161 pinned ${stamp}`,
    plain: `MP161 plain ${stamp}`,
    builtin: `MP161 builtin ${stamp}`
  }
  const providerId = `mp161-${stamp}`
  const agentName = app.resourceName(`Archive sessions ${stamp}`)
  const server = await startMockChatServer()
  const ours: AgentSessionEntity[] = []
  const builtin: AgentSessionEntity[] = []
  let agentId: string | undefined
  let assistantId: string | undefined
  // Original values are restored in finally; if they cannot be read, nothing is written back.
  const readPreferences = () =>
    page.evaluate(async () => ({
      mode: await window.api.preference.get('agent.session.display_mode'),
      position: await window.api.preference.get('agent.session.position'),
      menuMode: await window.api.preference.get('menu.presentation_mode')
    }))
  let preferences: Awaited<ReturnType<typeof readPreferences>> | undefined

  const dataRequest = <T>(
    id: string,
    method: HttpMethod,
    path: string,
    params?: Record<string, unknown>,
    body?: unknown
  ) =>
    page.evaluate(
      async ({ id, method, path, params, body }) =>
        window.api.dataApi.request({ id, method, path, params, body }) as Promise<DataResponse<T>>,
      { id, method, path, params, body }
    )
  // Reads every page so a busy run database cannot hide the case rows behind a cursor.
  const listAll = async <T>(id: string, path: string, params: Record<string, unknown>) => {
    const items: T[] = []
    let cursor: string | undefined
    do {
      const response = await dataRequest<{ items: T[]; nextCursor?: string }>(id, 'GET', path, {
        ...params,
        limit: 200,
        cursor
      })
      expect(response.status, `GET ${path} must be readable`).toBe(200)
      items.push(...(response.data?.items ?? []))
      cursor = response.data?.nextCursor
    } while (cursor)
    return items
  }
  const caseIds = () => [...ours, ...builtin].map((session) => session.id)
  const sorted = (ids: string[]) => [...ids].sort()
  const activeSessionIdsOf = async (ownerId: string) =>
    sorted(
      (await listAll<AgentSessionEntity>('mp161-active', '/agent-sessions', { agentId: ownerId })).map(
        (session) => session.id
      )
    )
  const trashedCaseSessionIds = async () =>
    sorted(
      (await listAll<AgentSessionEntity>('mp161-trashed', '/agent-sessions', { inTrash: true }))
        .filter((session) => caseIds().includes(session.id))
        .map((session) => session.id)
    )
  const archivedCaseSessions = async () =>
    (await listAll<ArchiveEntry>('mp161-archives', '/archives', { domain: 'sessions' })).filter((entry) =>
      caseIds().includes(entry.entityId)
    )
  const pinsFor = async (ids: string[]) => {
    const response = await dataRequest<Pin[]>('mp161-pins', 'GET', '/pins', { entityType: 'session' })
    expect(response.status).toBe(200)
    return (response.data ?? []).filter((pin) => ids.includes(pin.entityId))
  }
  const historyOf = async (sessionId: string) =>
    dataRequest<{ items: AgentSessionMessageEntity[] }>(
      'mp161-history',
      'GET',
      `/agent-sessions/${sessionId}/messages`,
      {
        limit: 200
      }
    )
  const snapshot = (items: AgentSessionMessageEntity[]) =>
    items.map((message) => ({
      id: message.id,
      role: message.role,
      status: message.status,
      text: message.searchableText
    }))

  const view = page.locator('[data-ui~="agent.view"]:visible').first()
  const list = () => page.getByTestId('resource-list-session').filter({ visible: true }).last()
  const scroller = () => list().getByRole('listbox')
  const row = (name: string) => list().getByTestId('agent-session-row').filter({ hasText: name })
  const header = (name: string) =>
    list()
      .locator('div[class~="group/resource-list-group"]')
      .filter({ has: page.getByRole('button', { name, exact: true }) })
      .filter({ has: page.getByRole('button', { name: 'New task', exact: true, includeHidden: true }) })
      .first()
  const menuItem = (name: string) => page.getByRole('menuitem', { name, exact: true })
  const confirmDialog = () => page.getByRole('dialog').filter({ hasText: `${TRIGGER} of` })
  const toast = (text: string) => page.getByRole('status').filter({ hasText: text })
  // The group header only owns its own row; rows and the empty label are siblings in the virtual
  // list, so what sits around a header is read from geometry rather than DOM nesting.
  const layoutAroundHeader = (target: Locator) =>
    target.evaluate((element) => {
      const headerBox = element.getBoundingClientRect()
      const root = element.closest('[data-testid="resource-list-session"]') ?? document
      const nextHeaderTop = [...root.querySelectorAll('div[class~="group/resource-list-group"]')]
        .map((node) => node.getBoundingClientRect().top)
        .filter((top) => top > headerBox.top + 1)
        .sort((a, b) => a - b)[0]
      const rows = [...root.querySelectorAll('[data-testid="agent-session-row"]')]
        .map((node) => ({ text: (node.textContent ?? '').trim(), top: node.getBoundingClientRect().top }))
        .sort((a, b) => a.top - b.top)
      const below = rows.filter(
        (item) => item.top >= headerBox.bottom - 1 && (nextHeaderTop === undefined || item.top < nextHeaderTop - 1)
      )
      const emptyLabel = [...root.querySelectorAll('div')].some((node) => {
        if (node.children.length !== 0 || (node.textContent ?? '').trim() !== 'No tasks') return false
        const box = node.getBoundingClientRect()
        return Math.abs(box.top - headerBox.bottom) < 24 && Math.abs(box.left - headerBox.left) < 64
      })
      return {
        rows: below.map((item) => item.text),
        rowsAbove: rows.filter((item) => item.top < headerBox.top - 1).map((item) => item.text),
        emptyLabel
      }
    })
  const revealHeaderAndRows = async (name: string, lastRow: string) => {
    await revealVirtualized(page, scroller(), row(lastRow))
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if ((await header(name).count()) > 0 && (await header(name).isVisible()) && (await row(lastRow).isVisible()))
        return
      await scroller().evaluate((element) => {
        element.scrollTop -= 120
      })
      await page.waitForTimeout(200)
    }
    await expect(header(name)).toBeVisible()
    await expect(row(lastRow)).toBeVisible()
  }
  const openGroupMenu = async (name: string) => {
    const target = header(name)
    await revealVirtualized(page, scroller(), target)
    await expect(target).toHaveCount(1)
    await target.hover()
    await target.getByRole('button', { name: 'More', exact: true }).click()
    await expect(menuItem(TRIGGER)).toBeVisible()
  }
  // A fresh profile folds every Agent group (the expansion cache stays empty until a user opens one),
  // and a folded group renders no rows. The chevron is the one control that unfolds without
  // switching the selected conversation, so it is how the case opens its group.
  const expandGroup = async (name: string) => {
    const target = header(name)
    await revealVirtualized(page, scroller(), target)
    await expect(target).toHaveCount(1)
    await target.hover()
    const expand = target.getByRole('button', { name: 'Expand', exact: true })
    if (await expand.isVisible()) await expand.click()
    await expect(target.getByRole('button', { name: /^(Expand|Collapse)$/ })).toHaveAttribute('aria-expanded', 'true')
  }

  try {
    preferences = await readPreferences().catch(() => undefined)
    const assistant = await builtinAssistantAgent(page)
    assistantId = assistant.id
    const model = createUniqueModelId(providerId, server.modelId)
    const resources = await page.evaluate(
      async ({ providerId, baseUrl, modelId, model, agentName, workspacePath, workspaceName }) => {
        const request = (id: string, method: HttpMethod, path: string, body?: unknown) =>
          window.api.dataApi.request({ id, method, path, body })
        const provider = await request('mp161-provider', 'POST', '/providers', {
          providerId,
          name: 'MP161 mock',
          defaultChatEndpoint: 'openai-chat-completions',
          endpointConfigs: { 'openai-chat-completions': { baseUrl } },
          apiKeys: [{ id: 'mp161-key', key: 'mp161-api-key', isEnabled: true }]
        })
        const enabled = await request('mp161-provider-enable', 'PATCH', `/providers/${providerId}`, {
          isEnabled: true
        })
        const modelCreated = await request('mp161-model', 'POST', '/models', [
          { providerId, modelId, endpointTypes: ['openai-chat-completions'] }
        ])
        const agent = (await window.api.ipcApi.request('ai.agent.create', {
          name: agentName,
          model,
          type: 'pi-durable',
          configuration: { permission_mode: 'bypassPermissions' }
        })) as IpcResult<unknown>
        if (!agent.ok) throw new Error(`ai.agent.create failed: ${JSON.stringify(agent.error)}`)
        const workspace = (await window.api.ipcApi.request('ai.agent.workspace.register', {
          path: workspacePath,
          name: workspaceName
        })) as IpcResult<unknown>
        return {
          statuses: [provider.status, enabled.status, modelCreated.status],
          agent: agent.data,
          workspaceOk: workspace.ok
        }
      },
      {
        providerId,
        baseUrl: server.baseUrl,
        modelId: server.modelId,
        model,
        agentName,
        workspacePath: app.paths.workspace,
        workspaceName: app.workspaceName
      }
    )
    expect(resources.statuses, 'provider, model and agent seeding').toEqual([201, 200, 201])
    expect(resources.workspaceOk).toBe(true)
    agentId = AgentEntitySchema.parse(resources.agent).id
    const targets: Array<[string, string]> = [
      [names.content, agentId],
      [names.pinned, agentId],
      [names.plain, agentId],
      [names.builtin, assistantId]
    ]
    for (const [sessionName, ownerId] of targets) {
      const response = await dataRequest<AgentSessionEntity>('mp161-session', 'POST', '/agent-sessions', undefined, {
        agentId: ownerId,
        name: sessionName,
        workspace: { type: 'system' }
      })
      expect(response.status, `POST /agent-sessions ${sessionName}`).toBe(201)
      const bucket = ownerId === assistantId ? builtin : ours
      bucket.push(response.data!)
    }
    const pinnedSession = ours.find((session) => session.name === names.pinned)!
    const pin = await dataRequest<Pin>('mp161-pin', 'POST', '/pins', undefined, {
      entityType: 'session',
      entityId: pinnedSession.id
    })
    expect(pin.status, 'POST /pins').toBe(201)
    expect(ours.map((session) => session.name)).toEqual([names.content, names.pinned, names.plain])
    const contentSession = ours.find((session) => session.name === names.content)!
    await page.evaluate(
      () =>
        void window.api.preference.setMultiple({
          'agent.session.display_mode': 'agent',
          'agent.session.position': 'left',
          'menu.presentation_mode': 'cherry'
        })
    )
    await page.reload()
    await selectSidebarApp(page, 'Work')
    await expect(view).toHaveCount(1, { timeout: 30_000 })
    const showSidebar = view.getByRole('button', { name: 'Show Sidebar', exact: true })
    if (await showSidebar.isVisible()) await showSidebar.click()
    await expandGroup(agentName)

    // Precondition: one session holds a real Pi reply so the restore check has content to compare.
    await revealVirtualized(page, scroller(), row(names.content))
    await expect(row(names.content)).toHaveCount(1)
    await row(names.content).click()
    await selectAgentWorkspace(app, page)
    const composer = view.locator('[data-ui~="chat.composer"]:visible [contenteditable="true"]').first()
    await expect(composer).toBeVisible()
    await composer.fill(prompt)
    await view.getByRole('button', { name: 'Send', exact: true }).click()
    const request = await server.nextRequest(120_000)
    expect(JSON.stringify(request.body.messages)).toContain(reply)
    request.complete(reply)
    let assistantReply: AgentSessionMessageEntity | undefined
    await expect
      .poll(
        async () => {
          const response = await historyOf(contentSession.id)
          expect(response.status).toBe(200)
          assistantReply = response.data?.items.find(
            (message) =>
              message.role === 'assistant' && message.status === 'success' && (message.data.parts?.length ?? 0) > 0
          )
          return assistantReply?.status
        },
        { timeout: 120_000 }
      )
      .toBe('success')
    expect(assistantReply!.searchableText).toContain(reply)
    await expect(view.getByRole('button', { name: 'Pause', exact: true })).toBeHidden()
    await expect(view.getByRole('button', { name: 'Send', exact: true })).toBeVisible()
    const historyBefore = (await historyOf(contentSession.id)).data!.items
    expect(historyBefore.length).toBeGreaterThanOrEqual(2)
    expect(await pinsFor(caseIds())).toEqual([expect.objectContaining({ entityId: pinnedSession.id })])

    // Step 1: a normal Agent group offers both "Archive" and "Archive all conversations".
    await openGroupMenu(agentName)
    await expect(menuItem(TRIGGER)).toBeVisible()
    await expect(menuItem('Archive')).toBeVisible()
    await screenshot('MP-161 normal agent group menu')

    // Step 2: the confirm dialog names the Agent and the real session count, pinned included.
    await menuItem(TRIGGER).click()
    await expect(confirmDialog()).toBeVisible()
    await expect(confirmDialog().getByRole('heading', { name: TRIGGER })).toBeVisible()
    await expect(confirmDialog()).toContainText(confirmWithCount(agentName, 3))
    await expect(confirmDialog().getByRole('button', { name: 'Cancel' })).toBeVisible()
    await expect(confirmDialog().getByRole('button', { name: 'Archive' })).toBeVisible()
    await screenshot('MP-161 archive all sessions confirm dialog')

    // Step 3: cancel changes nothing.
    await confirmDialog().getByRole('button', { name: 'Cancel' }).click()
    await expect(confirmDialog()).toBeHidden()
    expect(await activeSessionIdsOf(agentId)).toEqual(sorted(ours.map((session) => session.id)))
    expect(await trashedCaseSessionIds()).toEqual([])
    expect(await archivedCaseSessions()).toEqual([])
    expect((await pinsFor(caseIds())).map((pin) => pin.entityId)).toEqual([pinnedSession.id])
    await revealHeaderAndRows(agentName, names.plain)
    // A pinned task keeps its place in the Pinned section above the Agent groups, so "unchanged" means
    // the two other tasks are still listed under the Agent and the pinned one is still up there.
    const layout = await layoutAroundHeader(header(agentName))
    expect(layout.rows).toHaveLength(2)
    for (const name of [names.content, names.plain]) expect(layout.rows.some((text) => text.includes(name))).toBe(true)
    expect(layout.rowsAbove.some((text) => text.includes(names.pinned))).toBe(true)
    await row(names.pinned).hover()
    await expect(row(names.pinned).getByRole('button', { name: 'Unpin task' })).toBeVisible()
    await screenshot('MP-161 after cancel')

    // Step 4: confirm archives every session, keeps the Agent and clears the pin.
    await openGroupMenu(agentName)
    await menuItem(TRIGGER).click()
    await expect(confirmDialog()).toContainText(confirmWithCount(agentName, 3))
    await confirmDialog().getByRole('button', { name: 'Archive' }).click()
    await expect(confirmDialog()).toBeHidden()
    await expect(toast('Moved to Archive: 3')).toBeVisible()
    const archivedIds = sorted(ours.map((session) => session.id))
    expect(await activeSessionIdsOf(agentId)).toEqual([])
    expect(await trashedCaseSessionIds()).toEqual(archivedIds)
    const archived = await archivedCaseSessions()
    expect(archived.map((entry) => entry.entityId).sort()).toEqual(archivedIds)
    expect(new Set(archived.map((entry) => entry.parentName))).toEqual(new Set([agentName]))
    expect(await pinsFor(caseIds())).toEqual([])
    const agentResponse = await dataRequest('mp161-agent', 'GET', `/agents/${agentId}`)
    expect(agentResponse.status).toBe(200)
    expect(agentResponse.data).not.toHaveProperty('deletedAt')
    expect((await historyOf(contentSession.id)).status).toBe(404)
    expect(await activeSessionIdsOf(assistantId)).toContain(builtin[0].id)
    await revealVirtualized(page, scroller(), header(agentName))
    await expect(header(agentName)).toBeVisible()
    expect((await layoutAroundHeader(header(agentName))).emptyLabel).toBe(true)
    for (const name of [names.content, names.pinned, names.plain]) await expect(row(name)).toHaveCount(0)
    await screenshot('MP-161 after archive all')
    await attach('MP-161 archive evidence', {
      dialogCount: 3,
      archivedSessionIds: archived.map((entry) => entry.entityId).sort(),
      trashedSessionIds: await trashedCaseSessionIds(),
      remainingPins: await pinsFor(caseIds()),
      agentStillActive: agentResponse.status === 200
    })

    // Step 5: restore from Settings → Archive; content survives, the pin does not come back.
    await openSettingsSection(page, 'Archive')
    const settingsContent = page.locator('[data-ui~="settings.content"]:visible')
    const filters = settingsContent.getByRole('group', { name: 'Filter by type', exact: true })
    await expect(filters).toBeVisible()
    await filters.getByRole('radio', { name: 'Tasks', exact: true }).click()
    const region = settingsContent.getByRole('region', { name: 'Tasks', exact: true })
    await expect(region).toBeVisible()
    const archiveRow = (name: string) =>
      region
        .getByRole('listitem')
        .filter({ hasText: name })
        .filter({ hasText: `from ${agentName}` })
    const revealArchiveRow = async (name: string) => {
      for (let attempt = 0; attempt < 10 && (await archiveRow(name).count()) === 0; attempt += 1) {
        const loadMore = region.getByRole('button', { name: 'Load more', exact: true })
        if (!(await loadMore.isVisible())) break
        await loadMore.click()
      }
      await expect(archiveRow(name)).toHaveCount(1)
      return archiveRow(name)
    }
    for (const name of [names.content, names.pinned, names.plain]) await revealArchiveRow(name)
    await screenshot('MP-161 settings archive before restore')
    let restored = 0
    for (const name of [names.content, names.pinned, names.plain]) {
      const item = archiveRow(name)
      await item.getByRole('button', { name: 'Restore' }).click()
      await expect(item).toBeHidden()
      restored += 1
      await expect(toast('Restored').first()).toBeVisible()
    }
    expect(restored).toBe(3)
    expect(await activeSessionIdsOf(agentId)).toEqual(archivedIds)
    expect(await trashedCaseSessionIds()).toEqual([])
    expect(await archivedCaseSessions()).toEqual([])
    expect(await pinsFor(caseIds())).toEqual([])
    await expect(region.getByRole('listitem').filter({ hasText: agentName })).toHaveCount(0)
    await screenshot('MP-161 settings archive after restore')
    const historyAfter = await historyOf(contentSession.id)
    expect(historyAfter.status).toBe(200)
    expect(snapshot(historyAfter.data!.items)).toEqual(snapshot(historyBefore))
    await closeSettings(page)
    await selectSidebarApp(page, 'Work')
    await expect(view).toHaveCount(1, { timeout: 30_000 })
    for (const name of [names.content, names.pinned, names.plain]) {
      await revealVirtualized(page, scroller(), row(name))
      await expect(row(name)).toHaveCount(1)
    }
    await row(names.pinned).hover()
    await expect(row(names.pinned).getByRole('button', { name: 'Pin task' })).toBeVisible()
    await row(names.content).click()
    const messages = view.locator('[data-ui~="chat.message"]:visible')
    await expect(messages.filter({ hasText: prompt })).toHaveCount(1)
    const replyMessage = messages.filter({ hasText: reply }).filter({ hasNotText: prompt })
    await expect(replyMessage).toHaveCount(1)
    await screenshot('MP-161 restored session content')

    // Step 6: a built-in Agent group offers only "Archive all conversations", with its own count.
    const builtinCount = (await activeSessionIdsOf(assistantId)).length
    expect(builtinCount).toBeGreaterThanOrEqual(1)
    await openGroupMenu(assistant.name)
    await expect(menuItem(TRIGGER)).toBeVisible()
    await expect(page.getByRole('menuitem', { name: 'Archive', exact: true, includeHidden: true })).toHaveCount(0)
    await screenshot('MP-161 builtin agent group menu')
    await menuItem(TRIGGER).click()
    await expect(confirmDialog()).toContainText(confirmWithCount(assistant.name, builtinCount))
    await screenshot('MP-161 builtin archive all confirm dialog')
    await confirmDialog().getByRole('button', { name: 'Cancel' }).click()
    await expect(confirmDialog()).toBeHidden()
    expect(await activeSessionIdsOf(assistantId)).toContain(builtin[0].id)
    expect(await trashedCaseSessionIds()).toEqual([])
    await attach('MP-161 count evidence', { normalAgentDialogCount: 3, builtinDialogCount: builtinCount })
  } finally {
    try {
      if (await view.isVisible().catch(() => false)) {
        const pause = view.getByRole('button', { name: 'Pause', exact: true })
        if (await pause.isVisible().catch(() => false)) await pause.click().catch(() => undefined)
      }
      const ids = caseIds()
      if (ids.length > 0) {
        // Restore first so the active-only permanent delete can remove rows left in the Archive, and
        // unpin before it: that delete rejects the whole batch while an active target is still pinned.
        await page.evaluate(async (ids) => {
          for (const sessionId of ids) {
            await window.api.ipcApi.request('ai.agent.session.restore', { sessionId }).catch(() => undefined)
          }
        }, ids)
        for (const pin of await pinsFor(ids)) {
          const removed = await page.evaluate(
            (id) => window.api.dataApi.request({ id: 'mp161-unpin', method: 'DELETE', path: `/pins/${id}` }),
            pin.id
          )
          expect.soft(removed.status, 'cleanup removes case pins').toBe(204)
        }
        const purged = (await page.evaluate(
          (sessionIds) => window.api.ipcApi.request('ai.agent.session.delete_permanently', { sessionIds }),
          ids
        )) as IpcResult<{ deletedIds: string[] }>
        expect
          .soft(
            purged.ok && ids.every((id) => purged.data.deletedIds.includes(id)),
            `cleanup removes case sessions: ${JSON.stringify(purged)}`
          )
          .toBe(true)
      }
      if (agentId) {
        const deleted = (await page.evaluate(
          (agentId) => window.api.ipcApi.request('ai.agent.delete_permanently', { agentId, deleteSessions: true }),
          agentId
        )) as IpcResult<{ deleted: boolean }>
        expect.soft(deleted, 'cleanup removes the case Agent').toMatchObject({ ok: true, data: { deleted: true } })
      }
      await page.evaluate(
        (providerId) =>
          window.api.dataApi.request({
            id: 'mp161-delete-provider',
            method: 'DELETE',
            path: `/providers/${providerId}`
          }),
        providerId
      )
      if (preferences) {
        await page
          .evaluate(
            (preferences) =>
              void window.api.preference.setMultiple({
                'agent.session.display_mode': preferences.mode,
                'agent.session.position': preferences.position,
                'menu.presentation_mode': preferences.menuMode
              }),
            preferences
          )
          .catch(() => undefined)
      }
    } finally {
      await server.close()
    }
  }
}
