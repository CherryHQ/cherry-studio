import { writeFile } from 'node:fs/promises'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { AssistantSchema } from '@shared/data/types/assistant'
import { createUniqueModelId } from '@shared/data/types/model'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { sendChatMarker } from '../helpers/chat'
import { readActiveRoute, selectSidebarApp, showConversationSidebar } from '../helpers/navigation'
import { closeSettings } from '../helpers/settings'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'

/** en-US labels of `ROUTE_LABELS` in NavigateTool.tsx; setup.ts pins the scenario language to en-US. */
const GENERAL_ICON = '⚙️'
const GENERAL_LABEL = `${GENERAL_ICON} General`
const AGENTS_LABEL = '💻 Agents'
const AUTHORED_TEXT = 'Open General QA'
/** A self-address whose query value differs from the destination keeps its text instead of the page name. */
const DISTINCT_LABEL = '/settings/general?from=other'
const REPLY_MARKER = 'MP188_ENCODED_LINKS_READY'
const GENERAL_ROUTE = { pathname: '/settings/general', params: { from: 'QA audit' } }
const AGENTS_ROUTE = { pathname: '/app/local-agents', params: { id: '中(a)', q: 'why?' } }

/**
 * MP-188: chat links labeled with their own address show the localized page name for equivalent encodings.
 *
 * The loopback mock model answers with markdown links to known app routes. Their labels are the destination
 * address written with a percent-encoded space, a plus, a repeated key and a percent-encoded path segment; the
 * destination query is percent-encoded, and one address carries a question mark and a non-ASCII value in its
 * query. Each link must render as a button named after the page, never the raw address, while an authored label
 * and a label with a different query value keep their text. Clicking lands on the route with the query decoded.
 */
export async function encodedRouteLinks(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push(
    {
      type: 'data-source',
      description:
        'Loopback mock chat server scripts the model reply (markdown links whose labels encode their own ' +
        'address). Real Electron UI, renderer markdown and link rendering, tab routing, the General settings ' +
        'page and the Local Agents page, and the persisted tab cache the active route is read from.'
    },
    {
      type: 'uncovered',
      description:
        'Only the en-US page names (General, Agents) are asserted: the scenario language is pinned to en-US, so ' +
        'the zh-CN page names stay covered by the renderer unit tests. An encoded slash inside a path segment ' +
        '(a%2Fb must not split the segment) needs a plugin or skill id with that encoding and is also unit ' +
        'coverage only. A live `navigate` tool call is not exercised; MP-180 replays its card shape.'
    }
  )
  const server = await startMockChatServer()
  const providerId = `mp188-${Date.now()}`
  const assistantName = app.resourceName('Encoded links assistant')
  const topicName = app.resourceName('Encoded links')
  const preferences = await page.evaluate(async () => ({
    namingEnabled: await window.api.preference.get('topic.naming.enabled'),
    menuMode: await window.api.preference.get('menu.presentation_mode')
  }))
  let assistantId: string | undefined
  const chat = page.locator('[data-ui~="chat.view"]:visible')
  const strip = page.getByTestId('app-shell-tab-strip')
  const tabIds = () =>
    strip
      .locator('[data-tab-id]')
      .evaluateAll((elements) => elements.map((element) => element.getAttribute('data-tab-id') ?? ''))
  const tabOf = (id: string) => strip.locator(`[data-tab-id="${id}"]`)
  const message = (id: string) => chat.locator(`[data-message-id="${id}"]`)
  // Earlier cases may leave tabs open; only tabs this case opens are asserted and closed.
  const initialTabs: string[] = []
  const openedTabs = new Set<string>()
  const trackOpenedTabs = async () => {
    for (const id of await tabIds()) if (!initialTabs.includes(id)) openedTabs.add(id)
  }

  const openTopic = async (): Promise<void> => {
    await selectSidebarApp(page, 'Chat')
    await expect(chat).toBeVisible({ timeout: 30_000 })
    await showConversationSidebar(chat)
    const group = chat.locator('[data-ui~="chat.group-header"]').filter({ hasText: assistantName }).first()
    // The topic list is virtualized: the group row only exists once scrolled into the window.
    await revealVirtualized(page, chat.locator('[data-virtual-scrolling]').first(), group)
    await expect(group).toBeVisible()
    await group.hover()
    const expand = group.getByRole('button', { name: 'Expand', exact: true })
    if (await expand.isVisible().catch(() => false)) await expand.click()
    await chat.getByTestId('topic-list-row').filter({ hasText: topicName }).click()
    await expect(chat.locator('[data-ui~="chat.composer"]')).toBeVisible()
  }

  try {
    await page.evaluate(() =>
      window.api.preference.setMultiple({ 'topic.naming.enabled': false, 'menu.presentation_mode': 'cherry' })
    )
    const seeded = await page.evaluate(
      async ({ providerId, baseUrl, modelId }) => {
        const provider = await window.api.dataApi.request({
          id: 'mp188-provider',
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'MP188 mock',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
          }
        })
        const enabled = await window.api.dataApi.request({
          id: 'mp188-enable',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        })
        const model = await window.api.dataApi.request({
          id: 'mp188-model',
          method: 'POST',
          path: '/models',
          body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
        })
        return [provider.status, enabled.status, model.status]
      },
      { providerId, baseUrl: server.baseUrl, modelId: server.modelId }
    )
    expect(seeded).toEqual([201, 200, 201])
    const assistant = await page.evaluate(
      ({ name, modelId }) =>
        window.api.dataApi.request({
          id: 'mp188-assistant',
          method: 'POST',
          path: '/assistants',
          body: { name, modelId }
        }),
      { name: assistantName, modelId: createUniqueModelId(providerId, server.modelId) }
    )
    expect(assistant.status).toBe(201)
    assistantId = AssistantSchema.parse(assistant.data).id
    const topic = await page.evaluate(
      ({ name, assistantId }) =>
        window.api.dataApi.request({
          id: 'mp188-topic',
          method: 'POST',
          path: '/topics',
          body: { name, assistantId }
        }),
      { name: topicName, assistantId }
    )
    expect(topic.status).toBe(201)

    // Rows written through DataApi reach SQLite without a change broadcast, and the renderer only loads
    // assistants, providers and topics into memory on startup, so the seeded rows need a reload to show up.
    await page.reload()
    await openTopic()
    const chatTabId = await strip.locator('[data-tab-id][data-active]').first().getAttribute('data-tab-id')
    if (!chatTabId) throw new Error('The conversation tab has no tab id')
    initialTabs.push(...(await tabIds()))

    // Step 1: the model labels each link with its own address in a different encoding than the destination.
    const prompt = 'Give me the links to the general settings page and the local agents page.'
    const reply = [
      REPLY_MARKER,
      '',
      '[/settings/general?from=QA%20audit](/settings/general?from=QA%20audit)',
      '',
      '[/settings/general?from=QA+audit](/settings/general?from=QA+audit)',
      '',
      '[/settings/general?from=old&from=QA%20audit](/settings/general?from=old&from=QA%20audit)',
      '',
      '[/settings/%67eneral?from=QA%20audit](/settings/general?from=QA%20audit)',
      '',
      '[](/settings/general?from=QA%20audit)',
      '',
      `[${AUTHORED_TEXT}](/settings/general?from=QA%20audit)`,
      '',
      `[${DISTINCT_LABEL}](/settings/general?from=QA%20audit)`,
      '',
      '[/app/local-agents?id=%E4%B8%AD%28a%29&q=why?](/app/local-agents?id=%E4%B8%AD%28a%29&q=why?)'
    ].join('\n')
    const [replyId] = await Promise.all([
      sendChatMarker(page, prompt, REPLY_MARKER),
      (async () => {
        const request = await server.nextRequest()
        expect(request.body.model).toBe(server.modelId)
        expect(JSON.stringify(request.body.messages)).toContain(prompt)
        request.complete(reply)
      })()
    ])
    const replyMessage = message(replyId)
    // DOM order follows the reply: percent-encoded, plus-encoded, repeated key, encoded path segment, empty.
    const generalButtons = replyMessage.getByRole('button', { name: GENERAL_LABEL, exact: true })
    await expect(generalButtons).toHaveCount(5)
    await expect(
      replyMessage.getByRole('button', { name: `${GENERAL_ICON} ${AUTHORED_TEXT}`, exact: true })
    ).toBeVisible()
    await expect(
      replyMessage.getByRole('button', { name: `${GENERAL_ICON} ${DISTINCT_LABEL}`, exact: true })
    ).toBeVisible()
    const agentsButton = replyMessage.getByRole('button', { name: AGENTS_LABEL, exact: true })
    await expect(agentsButton).toBeVisible()

    // Step 2: every internal link is a button; no anchor survives for an external-link handler to open, and no
    // encoded address leaks into the visible text.
    await expect(replyMessage.locator('a[href*="/settings/general"], a[href*="/app/local-agents"]')).toHaveCount(0)
    await expect(replyMessage).not.toContainText('QA%20audit')
    await expect(replyMessage).not.toContainText('QA+audit')
    await expect(replyMessage).not.toContainText('%E4%B8%AD')
    await expect(replyMessage).not.toContainText('%67eneral')
    await attachScreenshot('MP-188 encoded self-links show the localized page names')

    // Step 3: each click lands on the General settings page with the query decoded; '+' decodes to a space too.
    const expectGeneralSettings = async () => {
      await expect.poll(() => readActiveRoute(page)).toEqual(GENERAL_ROUTE)
      const settings = page.locator('[data-ui~="settings.view"]:visible')
      await expect(settings).toHaveCount(1)
      await expect(settings.getByRole('heading', { name: 'General', exact: true })).toBeVisible()
      // Settings is a focused tab: the bar shows only that tab (as Back) and drops the conversation tab from
      // the strip instead of leaving it inactive there.
      await expect(strip.locator('[data-ui~="app.focused-tab-button"]')).toBeVisible()
      await expect(tabOf(chatTabId)).toHaveCount(0)
      await trackOpenedTabs()
    }
    const returnToChat = async () => {
      await tabOf(chatTabId).click()
      await expect(chat).toBeVisible()
      await expect(tabOf(chatTabId)).toHaveAttribute('data-active', 'true')
    }

    await generalButtons.nth(0).click()
    await expectGeneralSettings()
    await attachScreenshot('MP-188 percent-encoded self-link opens General settings with the decoded query')
    await closeSettings(page)
    await returnToChat()

    await generalButtons.nth(1).click()
    await expectGeneralSettings()
    await attachScreenshot('MP-188 plus-encoded self-link opens General settings with the decoded query')
    await closeSettings(page)
    await returnToChat()

    // Step 4: a question mark and a non-ASCII value inside the query survive the split and arrive decoded.
    await agentsButton.click()
    await expect.poll(() => readActiveRoute(page)).toEqual(AGENTS_ROUTE)
    await expect(page.locator('[data-ui~="code.view"]:visible')).toBeVisible()
    await expect(tabOf(chatTabId)).not.toHaveAttribute('data-active', 'true')
    await trackOpenedTabs()
    await attachScreenshot('MP-188 link with a question mark in its query opens Local Agents')
    await returnToChat()
  } finally {
    // Tabs opened by this case are closed through the same tab menu users have.
    for (const id of openedTabs) {
      const tab = tabOf(id)
      if (!(await tab.isVisible().catch(() => false))) continue
      await tab.click({ button: 'right', timeout: 5_000 }).catch(() => undefined)
      await page
        .getByRole('menuitem', { name: 'Close Tab', exact: true })
        .click({ timeout: 5_000 })
        .catch(() => undefined)
    }
    await selectSidebarApp(page, 'Chat').catch(() => undefined)
    await server.close()
    const cleanupErrors: string[] = []
    try {
      cleanupErrors.push(
        ...(await page.evaluate(
          async ({ assistantId, providerId, preferences }) => {
            const errors: string[] = []
            await window.api.preference.setMultiple({
              'topic.naming.enabled': preferences.namingEnabled,
              'menu.presentation_mode': preferences.menuMode
            })
            if (assistantId) {
              const trashed = (await window.api.ipcApi.request('trash.assistant.delete_permanently', {
                assistantId,
                deleteTopics: true
              })) as IpcResult<{ deleted: boolean }>
              if (!trashed.ok || !trashed.data.deleted) errors.push('Cannot delete case assistant')
            }
            const provider = await window.api.dataApi.request({
              id: 'mp188-delete-provider',
              method: 'DELETE',
              path: `/providers/${providerId}`
            })
            if (provider.status !== 204 && provider.status !== 404)
              errors.push(`Cannot delete case provider (${provider.status})`)
            return errors
          },
          { assistantId, providerId, preferences }
        ))
      )
    } catch (error) {
      cleanupErrors.push(`Cleanup failed: ${String(error)}`)
    }
    expect(cleanupErrors, 'cleanup must leave no case resource behind').toEqual([])
  }
}
