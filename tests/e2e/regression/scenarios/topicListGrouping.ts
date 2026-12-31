import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import { AgentEntitySchema } from '@shared/data/api/schemas/agents'
import { AgentSessionEntitySchema } from '@shared/data/api/schemas/agentSessions'
import { createUniqueModelId } from '@shared/data/types/model'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { sendChatMarker } from '../helpers/chat'
import {
  openConversationListOptions,
  selectConversationListOption,
  selectSidebarApp,
  showConversationSidebar
} from '../helpers/navigation'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'

const DATE_HEADINGS = ['Today', 'Yesterday', 'This week', 'Earlier']
const UNLINKED_HEADING = 'Unlinked Assistant'

type ListRow = { heading: string } | { topic: string }

/** Group headings in list order, plus the text of every conversation row below each heading. */
type TopicGroups = { headings: string[]; rows: Map<string, string[]> }

async function resetScroll(scroller: Locator): Promise<void> {
  await scroller.evaluate(async (element) => {
    element.scrollTop = 0
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  })
}

async function scrollDown(scroller: Locator): Promise<boolean> {
  return scroller.evaluate((element) => {
    const previous = element.scrollTop
    element.scrollTop = Math.min(previous + element.clientHeight * 0.8, element.scrollHeight - element.clientHeight)
    return element.scrollTop > previous
  })
}

/**
 * The conversation list renders only the rows near the viewport, so it is read top to bottom.
 * `data-index` is stable while the list is scrolled, which merges the overlapping windows.
 */
async function readListRows(page: Page, scroller: Locator): Promise<ListRow[]> {
  const rows = new Map<number, ListRow>()
  await resetScroll(scroller)
  for (let step = 0; step < 100; step += 1) {
    const rendered = await scroller.evaluate((element) =>
      Array.from(element.querySelectorAll('[data-index]')).map((row) => {
        const heading = row.querySelector('[data-ui~="chat.group-header"] button > span:not([aria-hidden="true"])')
        const topic = row.querySelector('[data-testid="topic-list-row"]')
        return {
          index: Number((row as HTMLElement).dataset.index),
          heading: heading?.textContent?.trim(),
          topic: topic?.textContent?.trim()
        }
      })
    )
    for (const row of rendered) {
      if (row.heading !== undefined) rows.set(row.index, { heading: row.heading })
      else if (row.topic !== undefined) rows.set(row.index, { topic: row.topic })
    }
    if (!(await scrollDown(scroller))) break
    await page.waitForTimeout(200)
  }
  await resetScroll(scroller)
  return [...rows].sort(([a], [b]) => a - b).map(([, row]) => row)
}

/** Rows stay under the most recent heading, including when a window starts without that heading. */
async function readTopicGroups(page: Page, scroller: Locator): Promise<TopicGroups> {
  const headings: string[] = []
  const rows = new Map<string, string[]>()
  let heading: string | undefined
  for (const row of await readListRows(page, scroller)) {
    if ('heading' in row) {
      heading = row.heading
      headings.push(heading)
      continue
    }
    if (heading === undefined) continue
    rows.set(heading, [...(rows.get(heading) ?? []), row.topic])
  }
  return { headings, rows }
}

/** Noon keeps a backdated topic away from the midnight boundary of its day. */
function daysAgoAtNoon(days: number): Date {
  const date = new Date()
  date.setDate(date.getDate() - days)
  date.setHours(12, 0, 0, 0)
  return date
}

export async function topicListGrouping(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const server = await startMockChatServer()
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback mock chat replies; real Electron UI, IPC and persisted data. Does not validate external model quality.'
  })
  const providerId = `regression-topic-grouping-${Date.now()}`
  const assistantName = app.resourceName('Topic grouping assistant')
  const turns = ['A', 'B', 'C'].map((label) => ({
    prompt: app.resourceName(`Today topic ${label}`),
    answer: `MP-45 reply ${label}`
  }))
  const unlinkedName = app.resourceName('Unlinked topic')
  const yesterdayName = app.resourceName('Yesterday topic')
  const earlierName = app.resourceName('Earlier topic')
  const ownedNames = [unlinkedName, yesterdayName, earlierName, ...turns.map(({ prompt }) => prompt)]
  const preferences = await page.evaluate(async () => ({
    namingEnabled: await window.api.preference.get('topic.naming.enabled'),
    menuMode: await window.api.preference.get('menu.presentation_mode'),
    displayMode: await window.api.preference.get('topic.tab.display_mode'),
    topicSort: await window.api.preference.get('chat.topics.sort')
  }))
  let assistantId: string | undefined
  let unlinkedTopicId: string | undefined
  let failed = false
  let failure: unknown
  const cleanupErrors: unknown[] = []

  const chat = () => page.locator('[data-ui~="agent.view"]:visible').first()
  const scroller = () => chat().locator('[data-ui~="chat.topic-list"]:visible [role="listbox"]').first()
  const groupHeader = (label: string) =>
    chat()
      .locator('[data-ui~="chat.group-header"]')
      .filter({ has: page.getByText(label, { exact: true }) })
      .first()
  const displayMode = () => page.evaluate(() => window.api.preference.get('topic.tab.display_mode'))
  const owned = (texts: string[] | undefined) =>
    (texts ?? []).flatMap((text) => ownedNames.filter((name) => text.includes(name)))
  const listed = (groups: TopicGroups) => owned([...groups.rows.values()].flat())
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const attachGroups = (name: string, groups: TopicGroups) =>
    testInfo.attach(name, {
      body: JSON.stringify({ headings: groups.headings, rows: Object.fromEntries(groups.rows) }, null, 2),
      contentType: 'application/json'
    })
  const openTopics = async () => {
    await selectSidebarApp(page, 'Chat')
    await showConversationSidebar(chat())
  }
  // Entity headers select the open conversation before they fold the group, so the chevron is
  // the one control that only expands. It is rendered while the header is hovered.
  const expandGroup = async (label: string) => {
    const header = groupHeader(label)
    await revealVirtualized(page, scroller(), header)
    await header.hover()
    const expand = header.getByRole('button', { name: 'Expand', exact: true })
    if (await expand.isVisible().catch(() => false)) await expand.click()
    await expect(header.getByRole('button', { name: /^(Expand|Collapse)$/ })).toHaveAttribute('aria-expanded', 'true')
  }
  const assertGroupBySelection = async (expected: 'Time' | 'Assistant') => {
    await openConversationListOptions(chat())
    await page.getByRole('menuitem', { name: /^Group by\b/ }).press('ArrowRight')
    const other = expected === 'Time' ? 'Assistant' : 'Time'
    await expect(page.getByRole('menuitemradio', { name: expected, exact: true })).toHaveAttribute(
      'aria-checked',
      'true'
    )
    await expect(page.getByRole('menuitemradio', { name: other, exact: true })).toHaveAttribute('aria-checked', 'false')
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await expect(chat().getByRole('button', { name: 'List options', exact: true })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
  }

  try {
    await page.evaluate(() =>
      window.api.preference.setMultiple({
        'topic.naming.enabled': false,
        'menu.presentation_mode': 'cherry',
        'topic.tab.display_mode': 'assistant',
        'chat.topics.sort': { by: 'lastActivityAt', direction: 'desc' }
      })
    )
    await expect.poll(displayMode).toBe('assistant')
    const provider = await page.evaluate(
      ({ providerId, baseUrl }) =>
        window.api.dataApi.request({
          id: `${providerId}-create`,
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'Topic grouping mock',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
          }
        }),
      { providerId, baseUrl: server.baseUrl }
    )
    expect(provider.status).toBe(201)
    const enabled = await page.evaluate(
      (providerId) =>
        window.api.dataApi.request({
          id: `${providerId}-enable`,
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        }),
      providerId
    )
    expect(enabled.status).toBe(200)
    const models = await page.evaluate(
      ({ providerId, modelId }) =>
        window.api.dataApi.request({
          id: `${providerId}-model`,
          method: 'POST',
          path: '/models',
          body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
        }),
      { providerId, modelId: server.modelId }
    )
    expect(models.status).toBe(201)
    const assistant = await page.evaluate(
      ({ name, model }) =>
        window.api.dataApi.request({
          id: 'mp45-assistant',
          method: 'POST',
          path: '/agents',
          body: { name, model }
        }),
      { name: assistantName, model: createUniqueModelId(providerId, server.modelId) }
    )
    expect(assistant.status).toBe(201)
    assistantId = AgentEntitySchema.parse(assistant.data).id

    // Seed history outside today's chats, plus an unlinked session for agent grouping.
    const seeds = [
      { name: unlinkedName, agentId: undefined, at: new Date() },
      { name: yesterdayName, agentId: assistantId, at: daysAgoAtNoon(1) },
      { name: earlierName, agentId: assistantId, at: daysAgoAtNoon(30) }
    ]
    for (const seed of seeds) {
      const response = await page.evaluate(
        ({ name, agentId, at }) =>
          window.api.dataApi.request({
            id: 'mp45-seed',
            method: 'POST',
            path: '/agent-sessions',
            body: { name, agentId, createdAt: at, lastActivityAt: at }
          }),
        { name: seed.name, agentId: seed.agentId, at: seed.at.toISOString() }
      )
      expect(response.status, `${seed.name} must be created`).toBe(201)
      const session = AgentSessionEntitySchema.parse(response.data)
      expect(session.agentId, `${seed.name} keeps its agent link`).toBe(seed.agentId ?? null)
      expect(session.lastActivityAt, `${seed.name} keeps its activity date`).toBe(seed.at.toISOString())
      if (seed.name === unlinkedName) unlinkedTopicId = session.id
    }

    await page.reload()
    await openTopics()
    await selectConversationListOption(chat(), 'Group by', 'Assistant')
    await expect.poll(displayMode).toBe('assistant')
    await expandGroup(assistantName)
    const latestTopic = async () => {
      const response = await page.evaluate(
        (agentId) =>
          window.api.dataApi.request({
            id: 'mp45-latest',
            method: 'GET',
            path: '/agent-sessions/latest',
            params: { agentId }
          }),
        assistantId
      )
      expect(response.status).toBe(200)
      const session = (response.data as { session?: unknown } | undefined)?.session
      return session ? AgentSessionEntitySchema.parse(session) : undefined
    }
    for (const turn of turns) {
      const previous = await latestTopic()
      const header = groupHeader(assistantName)
      await revealVirtualized(page, scroller(), header)
      await header.hover()
      await header.getByRole('button', { name: 'New Chat', exact: true }).click()
      // Wait for the new conversation to be the assistant's latest before typing into it.
      await expect
        .poll(async () => {
          const latest = await latestTopic()
          return latest?.id !== previous?.id && latest?.name === ''
        })
        .toBe(true)
      const active = await latestTopic()
      expect(active).toBeDefined()
      await expect(
        chat().locator(`[id="resource-list-option-${encodeURIComponent(active?.id ?? '')}"]`)
      ).toHaveAttribute('data-selected', 'true')
      await expect(page.getByRole('button', { name: 'Selected models', exact: true })).toContainText(server.modelId)
      await Promise.all([
        sendChatMarker(page, turn.prompt, turn.answer),
        (async () => {
          const request = await server.nextRequest()
          expect(request.body.model).toBe(server.modelId)
          // Every reply starts a conversation: the request carries no earlier turns.
          const messages = request.body.messages as { role: string; content: unknown }[]
          expect(messages.filter((message) => message.role !== 'system')).toEqual([
            { role: 'user', content: turn.prompt }
          ])
          request.complete(turn.answer)
        })()
      ])
      const row = chat().getByTestId('topic-list-row').filter({ hasText: turn.prompt })
      await revealVirtualized(page, scroller(), row)
      await expect(row).toBeVisible()
    }
    const sent = await page.evaluate(
      (query) =>
        window.api.dataApi.request({ id: 'mp45-sent', method: 'GET', path: '/agent-sessions', params: { q: query } }),
      app.caseId
    )
    expect(sent.status).toBe(200)
    const storedByChat = (sent.data as { items: unknown[] }).items.map((item) => AgentSessionEntitySchema.parse(item))
    for (const turn of turns) {
      expect(storedByChat.find(({ name }) => name === turn.prompt)?.agentId, turn.prompt).toBe(assistantId)
    }
    const caseTopics = ownedNames.map((name) => {
      const topic = storedByChat.find((topic) => topic.name === name)
      expect(topic, `${name} has a stored activity timestamp`).toBeDefined()
      return { name, lastActivityAt: topic!.lastActivityAt }
    })
    const expectedTimeGroups = () =>
      page.evaluate(
        ({ topics, headings }) => {
          const today = new Date()
          today.setHours(0, 0, 0, 0)
          const rows: Record<string, string[]> = Object.fromEntries(headings.map((heading) => [heading, []]))
          const buckets: Record<string, string> = {}
          for (const topic of [...topics].sort((a, b) => Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt))) {
            const date = new Date(topic.lastActivityAt)
            date.setHours(0, 0, 0, 0)
            // Rounding calendar-day distance also handles the 23/25-hour days around DST.
            const days = Math.round((today.getTime() - date.getTime()) / 86_400_000)
            const bucket =
              days === 0 ? 'Today' : days === 1 ? 'Yesterday' : days <= today.getDay() ? 'This week' : 'Earlier'
            rows[bucket].push(topic.name)
            buckets[topic.name] = bucket
          }
          return { dayStart: today.getTime(), rows, buckets }
        },
        { topics: caseTopics, headings: DATE_HEADINGS }
      )
    const timeMembership = (groups: TopicGroups) =>
      Object.fromEntries(DATE_HEADINGS.map((heading) => [heading, owned(groups.rows.get(heading))]))
    const assertTimeGroups = async (groups: TopicGroups) => {
      const expected = await expectedTimeGroups()
      expect(groups.headings.filter((heading) => DATE_HEADINGS.includes(heading))).toEqual(
        DATE_HEADINGS.filter((heading) => groups.headings.includes(heading))
      )
      expect(timeMembership(groups)).toEqual(expected.rows)
      expect([...listed(groups)].sort()).toEqual([...ownedNames].sort())
      return expected
    }

    // Date grouping: every heading is listed in order and every conversation sits under its date.
    await selectConversationListOption(chat(), 'Group by', 'Time')
    await expect.poll(displayMode).toBe('time')
    await assertGroupBySelection('Time')
    await revealVirtualized(page, scroller(), groupHeader('Earlier'))
    await expect(groupHeader('Earlier')).toBeVisible()
    const timeGroups = await readTopicGroups(page, scroller())
    await attachGroups('MP-45 conversations grouped by time', timeGroups)
    const expectedTime = await assertTimeGroups(timeGroups)
    await screenshot('MP-45 conversations grouped by time')

    const currentHeading = expectedTime.buckets[turns[2].prompt]
    const currentGroup = groupHeader(currentHeading)
    const currentToggle = currentGroup.getByRole('button', { name: currentHeading, exact: true })
    const siblingHeadings = timeGroups.headings.filter(
      (heading) => DATE_HEADINGS.includes(heading) && heading !== currentHeading
    )
    await revealVirtualized(page, scroller(), currentGroup)
    await expect(currentToggle).toHaveAttribute('aria-expanded', 'true')
    await currentToggle.click()
    await expect(currentToggle).toHaveAttribute('aria-expanded', 'false')
    await expect(currentGroup).toBeVisible()
    const collapsed = await readTopicGroups(page, scroller())
    await attachGroups(`MP-45 ${currentHeading} group collapsed`, collapsed)
    expect(collapsed.headings).toContain(currentHeading)
    expect(collapsed.rows.get(currentHeading) ?? [], 'No conversation row stays under a collapsed heading').toEqual([])
    for (const heading of siblingHeadings) {
      expect(collapsed.headings).toContain(heading)
      expect(owned(collapsed.rows.get(heading)), `${heading} survives sibling collapse`).toEqual(
        owned(timeGroups.rows.get(heading))
      )
    }
    await screenshot(`MP-45 ${currentHeading} group collapsed`)
    await revealVirtualized(page, scroller(), currentGroup)
    await currentToggle.click()
    await expect(currentToggle).toHaveAttribute('aria-expanded', 'true')
    const expanded = await readTopicGroups(page, scroller())
    for (const heading of [currentHeading, ...siblingHeadings]) {
      expect(expanded.headings).toContain(heading)
      expect(owned(expanded.rows.get(heading)), `${heading} survives re-expansion`).toEqual(
        owned(timeGroups.rows.get(heading))
      )
    }

    // Assistant grouping: the same conversations move under their assistant and the unlinked one
    // under the product's own heading for conversations without an assistant.
    await selectConversationListOption(chat(), 'Group by', 'Assistant')
    await expect.poll(displayMode).toBe('assistant')
    await assertGroupBySelection('Assistant')
    await expandGroup(assistantName)
    await expandGroup(UNLINKED_HEADING)
    const assistantGroups = await readTopicGroups(page, scroller())
    await attachGroups('MP-45 conversations grouped by assistant', assistantGroups)
    expect(assistantGroups.headings).toContain(assistantName)
    expect(assistantGroups.headings).toContain(UNLINKED_HEADING)
    expect(owned(assistantGroups.rows.get(assistantName))).toEqual([
      turns[2].prompt,
      turns[1].prompt,
      turns[0].prompt,
      yesterdayName,
      earlierName
    ])
    expect(owned(assistantGroups.rows.get(UNLINKED_HEADING))).toEqual([unlinkedName])
    expect([...listed(assistantGroups)].sort()).toEqual([...ownedNames].sort())
    await screenshot('MP-45 conversations grouped by assistant')

    await selectConversationListOption(chat(), 'Group by', 'Time')
    await expect.poll(displayMode).toBe('time')
    await assertGroupBySelection('Time')
    const beforeRestart = await readTopicGroups(page, scroller())
    const expectedBeforeRestart = await assertTimeGroups(beforeRestart)
    await attachGroups('MP-45 time grouping before restart', beforeRestart)
    try {
      page = await app.restart()
    } catch (error) {
      try {
        page = await app.mainWindow()
      } catch (recoveryError) {
        cleanupErrors.push(recoveryError)
        try {
          page = await app.window('/windows/')
        } catch (apiPageError) {
          cleanupErrors.push(apiPageError)
        }
      }
      throw error
    }
    await openTopics()
    expect(await displayMode()).toBe('time')
    await assertGroupBySelection('Time')
    const restoredGroups = await readTopicGroups(page, scroller())
    const expectedRestored = await assertTimeGroups(restoredGroups)
    await attachGroups('MP-45 time grouping after restart', restoredGroups)
    // A restart spanning midnight legitimately moves rows; otherwise membership must be identical.
    expect(timeMembership(restoredGroups)).toEqual(
      expectedRestored.dayStart === expectedBeforeRestart.dayStart
        ? timeMembership(beforeRestart)
        : expectedRestored.rows
    )
    await screenshot('MP-45 time grouping after restart')
  } catch (error) {
    failed = true
    failure = error
    throw error
  } finally {
    const cleanup = (cleanupPage: Page) =>
      cleanupPage.evaluate(
        async ({ assistantId, unlinkedTopicId, providerId, preferences }) => {
          await window.api.preference.setMultiple({
            'topic.naming.enabled': preferences.namingEnabled,
            'menu.presentation_mode': preferences.menuMode,
            'topic.tab.display_mode': preferences.displayMode,
            'chat.topics.sort': preferences.topicSort
          })
          if (unlinkedTopicId) {
            const deleted = (await window.api.ipcApi.request('trash.agent_session.delete_permanently', {
              sessionIds: [unlinkedTopicId]
            })) as IpcResult<{ deletedCount: number }>
            if (!deleted.ok) {
              const purge = await window.api.dataApi.request({
                id: 'mp45-unlinked-purge',
                method: 'DELETE',
                path: `/agent-sessions/${unlinkedTopicId}`,
                params: { permanent: true }
              })
              if (purge.status !== 204 && purge.status !== 404) throw new Error('cleanup left the unlinked session')
            }
          }
          if (assistantId) {
            const removed = (await window.api.ipcApi.request('trash.agent.delete_permanently', {
              agentId: assistantId,
              deleteSessions: true
            })) as IpcResult<{ deleted: boolean }>
            if (!removed.ok || !removed.data.deleted) throw new Error('cleanup left the case agent in the trash')
          }
          await window.api.dataApi.request({
            id: `${providerId}-delete`,
            method: 'DELETE',
            path: `/providers/${providerId}`
          })
        },
        { assistantId, unlinkedTopicId, providerId, preferences }
      )
    const results = await Promise.allSettled([
      server.close(),
      (async () => {
        for (const candidate of new Set([page, ...page.context().pages()])) {
          const reachable = await candidate.evaluate(() => Boolean(window.api?.preference)).catch(() => false)
          if (reachable) return cleanup(candidate)
        }
        throw new Error('MP-45 cleanup could not reach an API page')
      })()
    ])
    for (const result of results) {
      if (result.status === 'rejected') cleanupErrors.push(result.reason)
    }
    if (cleanupErrors.length > 0) {
      const cleanupFailure = new AggregateError(cleanupErrors, 'MP-45 recovery or cleanup failed')
      if (!failed) throw cleanupFailure
      if (failure instanceof Error) {
        failure.cause =
          failure.cause === undefined
            ? cleanupFailure
            : new AggregateError([failure.cause, cleanupFailure], 'MP-45 failure details')
      } else {
        testInfo.annotations.push({ type: 'cleanup-error', description: String(cleanupFailure) })
      }
    }
  }
}
