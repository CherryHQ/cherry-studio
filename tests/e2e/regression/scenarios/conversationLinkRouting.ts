import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'

import { expect, type Locator, type Page, type TestInfo, test } from '@playwright/test'
import type { WebviewTag } from 'electron'

import { webSearchOutputSchema } from '@shared/ai/builtinTools'
import { AssistantSchema } from '@shared/data/types/assistant'
import { MessageSchema } from '@shared/data/types/message'
import { createUniqueModelId } from '@shared/data/types/model'
import { TopicSchema } from '@shared/data/types/topic'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { evaluateCdpExpression } from '../../../../scripts/e2e/regression/cdpClient'
import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { MP124_ARTIFACT_HTML } from '../../../../scripts/e2e/regression/modelFixtures'
import { MAIN_INSPECTOR_PORT } from '../../../../scripts/e2e/regression/process'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { readTopicMessages } from '../helpers/chat'
import { selectSidebarApp } from '../helpers/navigation'
import type { RegressionApp } from '../RegressionApp'

type ShellMember = 'openExternal' | 'openPath'
interface ScrollSnapshot {
  scrollTop: number
  anchor: Awaited<ReturnType<Locator['boundingBox']>>
}

/**
 * MP-124: links that a web-search answer carries into the conversation open in the built-in
 * browser (tab strip + address bar), returning to the conversation keeps the reading position,
 * and external opening hands the exact link URL to the system browser.
 */
export async function conversationLinkRouting(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  // Observe the OS dispatch boundary only; link parsing, routing and the temp-file write stay real.
  const inspectorArg = app.record.args.find((arg) => /^--inspect(?:-brk)?=/.test(arg))
  const inspectorPort = inspectorArg?.split('=').at(-1)?.split(':').at(-1) ?? String(MAIN_INSPECTOR_PORT)
  const targets = (await (await fetch(`http://127.0.0.1:${inspectorPort}/json/list`)).json()) as Array<{
    type: string
    webSocketDebuggerUrl: string
  }>
  const inspectorUrl = targets.find((target) => target.type === 'node')?.webSocketDebuggerUrl
  if (!inspectorUrl) throw new Error('Owned main-process inspector is unavailable for shell dispatch capture')
  const shellCalls = (member: ShellMember) =>
    evaluateCdpExpression<string[]>(inspectorUrl, `globalThis.__mp124?.${member} ?? []`)
  let shellPatchAttempted = false
  const patchShell = (member: ShellMember) => {
    // The inspector can lose its reply after applying the patch.
    shellPatchAttempted = true
    return evaluateCdpExpression(
      inspectorUrl,
      `(() => {
        const { shell } = process.mainModule.require('electron')
        const record = (globalThis.__mp124 = globalThis.__mp124 ?? { originals: {} })
        record.originals['${member}'] ??= shell['${member}']
        record['${member}'] = []
        shell['${member}'] = async (target) => { record['${member}'].push(target); return '' }
      })()`
    )
  }
  const restoreShell = () =>
    evaluateCdpExpression(
      inspectorUrl,
      `(() => {
        const record = globalThis.__mp124
        if (!record) return
        const { shell } = process.mainModule.require('electron')
        const errors = []
        for (const [member, original] of Object.entries(record.originals)) {
          try {
            shell[member] = original
            if (shell[member] !== original) throw new Error('shell.' + member + ' still differs from the original')
          } catch (error) {
            errors.push(String(error))
          }
        }
        if (errors.length) throw new Error(errors.join(', '))
        delete globalThis.__mp124
      })()`
    )
  const preferences = await page.evaluate(async () => ({
    namingEnabled: await window.api.preference.get('topic.naming.enabled'),
    menuMode: await window.api.preference.get('menu.presentation_mode'),
    search: await window.api.preference.get('chat.web_search.default_search_keywords_provider'),
    native: await window.api.preference.get('chat.web_search.model_tools_preferred'),
    overrides: await window.api.preference.get('chat.web_search.provider_overrides'),
    openLinksInBrowser: await window.api.preference.get('app.browser.open_links_in_browser')
  }))
  const config = app.config.customProvider
  const providerId = `regression-mp124-${Date.now()}`
  const topicName = app.resourceName('Link routing')
  const assistantName = app.resourceName('Link routing assistant')
  const pages = [
    { path: '/pier', title: 'Cedar Harbor pier notice', heading: 'MP-124 pier notice' },
    { path: '/status', title: 'Cedar Harbor status board', heading: 'MP-124 harbor status' }
  ]
  const pageRequests: string[] = []
  // Search hits and citation targets are served from loopback so the run needs no network.
  const pageServer = createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    pageRequests.push(pathname)
    const entry = pages.find((candidate) => candidate.path === pathname)
    if (!entry) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    response.end(
      `<!doctype html><html><head><title>${entry.title}</title></head><body><h1>${entry.heading}</h1></body></html>`
    )
  })
  const searchServer = createServer()
  let assistantId: string | undefined
  const openedTabs: string[] = []
  const strip = page.getByTestId('app-shell-tab-strip')
  const tabs = strip.locator('[data-tab-id]')
  const tabIds = () =>
    tabs.evaluateAll((elements) => elements.map((element) => element.getAttribute('data-tab-id') ?? ''))
  // Earlier browser cases may leave tabs open; only tabs this case opens are asserted and closed.
  let initialTabs: string[] = []

  const failures: unknown[] = []
  try {
    await once(pageServer.listen(0, '127.0.0.1'), 'listening')
    const pageAddress = pageServer.address()
    if (!pageAddress || typeof pageAddress === 'string') throw new Error('Page fixture server has no TCP port')
    const origin = `http://127.0.0.1:${pageAddress.port}`
    const [pierPage, statusPage] = pages.map((entry) => ({ ...entry, url: `${origin}${entry.path}` }))
    const today = new Date().toISOString().slice(0, 10)
    const notices = Array.from(
      { length: 24 },
      (_, index) =>
        `Bulletin note ${index + 1}: the east pier walkway, the lower landing and the ${
          index % 2 ? 'north' : 'south'
        } rail stay open to pedestrians until the harbor office closes.`
    )
    const notice = {
      title: 'Cedar Harbor opens the east pier',
      url: `${origin}${pierPage.path}`,
      content: [`Published ${today}. The east pier has reopened to pedestrians.`, ...notices].join('\n\n')
    }
    const statusHit = {
      title: 'Cedar Harbor status board',
      url: `${origin}${statusPage.path}`,
      content: 'Ferry departures run on schedule all day.'
    }
    searchServer.on('request', (request, response) => {
      if (request.method !== 'POST' || request.url !== '/search') {
        response.writeHead(404).end()
        return
      }
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          query: 'latest Cedar Harbor bulletin',
          request_id: 'mp124',
          response_time: 0,
          results: [notice, statusHit]
        })
      )
    })
    await once(searchServer.listen(0, '127.0.0.1'), 'listening')
    const searchAddress = searchServer.address()
    if (!searchAddress || typeof searchAddress === 'string') throw new Error('Search fixture server has no TCP port')
    testInfo.annotations.push({
      type: 'data-source',
      description:
        'The Tavily adapter queries a loopback search fixture whose hits and the cited answer point at a loopback page server; replies come from the shared aimock web-search fixture.'
    })
    testInfo.annotations.push({
      type: 'uncovered',
      description:
        'The system browser window itself is not inspected on CI: `shell.openExternal` and `shell.openPath` are captured at the main-process dispatch boundary, so the host default browser and its address bar are not exercised.'
    })
    await page.evaluate(
      ({ url, overrides }) =>
        window.api.preference.setMultiple({
          'topic.naming.enabled': false,
          'menu.presentation_mode': 'cherry',
          'app.browser.open_links_in_browser': true,
          'chat.web_search.default_search_keywords_provider': 'tavily',
          'chat.web_search.model_tools_preferred': false,
          'chat.web_search.provider_overrides': {
            ...overrides,
            tavily: { apiKeys: ['mp124-key'], capabilities: { searchKeywords: { apiHost: url } } }
          }
        }),
      { url: `http://127.0.0.1:${searchAddress.port}`, overrides: preferences.overrides }
    )
    const provider = await page.evaluate(
      ({ providerId, baseUrl, apiKey }) =>
        window.api.dataApi.request({
          id: `${providerId}-create`,
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'MP124 link routing provider',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mp124-key', key: apiKey, isEnabled: true }]
          }
        }),
      { providerId, baseUrl: config.baseUrl, apiKey: config.apiKey }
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
          body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'], capabilities: ['function-call'] }]
        }),
      { providerId, modelId: config.chatModel }
    )
    expect(models.status).toBe(201)
    const assistant = await page.evaluate(
      ({ name, modelId }) =>
        window.api.dataApi.request({
          id: 'mp124-assistant',
          method: 'POST',
          path: '/assistants',
          body: { name, modelId }
        }),
      { name: assistantName, modelId: createUniqueModelId(providerId, config.chatModel) }
    )
    expect(assistant.status).toBe(201)
    assistantId = AssistantSchema.parse(assistant.data).id
    const topic = await page.evaluate(
      ({ name, assistantId }) =>
        window.api.dataApi.request({ id: 'mp124-topic', method: 'POST', path: '/topics', body: { name, assistantId } }),
      { name: topicName, assistantId }
    )
    expect(topic.status).toBe(201)
    const createdTopic = TopicSchema.parse(topic.data)
    // One search answer fits the CI viewport, so earlier turns give the list a scroll range
    // above the answer; the shared model mock has no filler prompt, so they are seeded directly.
    const earlierTurns: Array<{ role: 'user' | 'assistant'; text: string }> = Array.from(
      { length: 3 },
      (_, turn): Array<{ role: 'user' | 'assistant'; text: string }> => [
        { role: 'user', text: `Summarize harbor log ${turn + 1} for the pier office.` },
        {
          role: 'assistant',
          text: Array.from(
            { length: 8 },
            (_, index) =>
              `MP-124 earlier turn ${turn + 1}, entry ${index + 1}: the ferry dock, the east pier walkway and the lower landing stay open while this paragraph keeps the conversation scrolling.`
          ).join('\n\n')
        }
      ]
    ).flat()
    const seeded = await page.evaluate(
      async ({ topicId, turns }) => {
        const statuses: number[] = []
        for (const [index, { role, text }] of turns.entries()) {
          const response = await window.api.dataApi.request({
            id: `mp124-history-${index}`,
            method: 'POST',
            path: `/topics/${topicId}/messages`,
            body: { role, status: 'success', data: { parts: [{ type: 'text', text, state: 'done' }] } }
          })
          statuses.push(response.status)
        }
        return statuses
      },
      { topicId: createdTopic.id, turns: earlierTurns }
    )
    expect(seeded).toEqual(earlierTurns.map(() => 201))

    await page.reload()
    await selectSidebarApp(page, 'Chat')
    const chat = page.locator('[data-ui~="chat.view"]:visible')
    const row = chat.locator('[data-ui~="chat.group-header"]').filter({ hasText: assistantName }).first()
    await expect(row).toBeVisible({ timeout: 30_000 })
    await row.hover()
    const expand = row.getByRole('button', { name: 'Expand', exact: true })
    if (await expand.isVisible().catch(() => false)) await expand.click()
    await chat.getByTestId('topic-list-row').filter({ hasText: topicName }).click()
    const toggle = chat.getByRole('button', { name: 'Web Search', exact: true })
    const messages = chat.locator('[data-ui~="chat.message"][data-message-id]')
    const readMessage = async (id: string) => {
      const response = await page.evaluate(
        (id) => window.api.dataApi.request({ id: 'mp124-read', method: 'GET', path: `/messages/${id}` }),
        id
      )
      expect(response.status).toBe(200)
      return MessageSchema.parse(response.data)
    }
    const send = async (prompt: string) => {
      const previous = (await readTopicMessages(page, createdTopic.id)).length
      await chat.locator('[data-ui~="chat.composer"] [contenteditable="true"]').first().fill(prompt)
      await page.getByRole('button', { name: 'Send', exact: true }).click()
      await expect.poll(async () => (await readTopicMessages(page, createdTopic.id)).length).toBe(previous + 2)
      const latest = (await readTopicMessages(page, createdTopic.id)).at(-1)!
      expect(latest.role).toBe('assistant')
      const id = latest.id
      const response = messages.and(page.locator(`[data-message-id="${id}"]`))
      await expect.poll(async () => (await readMessage(id)).status, { timeout: 120_000 }).toBe('success')
      await expect(response).toBeVisible()
      return { response, message: await readMessage(id) }
    }
    const outputs = (message: Awaited<ReturnType<typeof readMessage>>, tool: string) =>
      (message.data.parts ?? [])
        .filter((part) => part.type === `tool-${tool}`)
        .flatMap((part) => {
          const parsed = webSearchOutputSchema.safeParse((part as { output?: unknown }).output)
          return parsed.success ? parsed.data : []
        })

    const tabOf = (id: string) => strip.locator(`[data-tab-id="${id}"]`)
    const chatTabId = await strip.locator('[data-tab-id][data-active]').first().getAttribute('data-tab-id')
    expect(chatTabId).toBeTruthy()
    initialTabs = await tabIds()
    expect(initialTabs).toContain(chatTabId)
    const content = page.locator('[data-ui~="app.content"]')
    const guest = () => content.getByTestId('webview-browser-guest').filter({ visible: true })
    const readGuest = () =>
      guest().evaluate(async (element) => {
        const webview = element as WebviewTag
        return {
          url: webview.getURL(),
          title: webview.getTitle(),
          text: await webview.executeJavaScript('document.body.innerText')
        }
      })
    const address = () => content.getByRole('combobox', { name: 'Web address', exact: true }).filter({ visible: true })
    const scroller = () => chat.locator('[data-message-virtual-list-scroller]').filter({ visible: true }).first()
    const settle = () =>
      page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      )
    // Resolves once the list offset and the anchor position stopped changing (the virtualizer
    // debounce that settles a scroll lasts 150 ms).
    const waitReadingPositionIdle = (anchor: Locator) =>
      anchor.evaluate(
        (element, quietMs) =>
          new Promise<void>((resolve) => {
            const list = element.closest<HTMLElement>('[data-message-virtual-list-scroller]')
            if (!list) throw new Error('Message list scroller was not found')
            const startedAt = performance.now()
            let last = ''
            let changedAt = startedAt
            const tick = () => {
              const state = `${list.scrollTop}:${element.getBoundingClientRect().top}`
              const now = performance.now()
              if (state !== last) {
                last = state
                changedAt = now
              }
              if (now - changedAt >= quietMs || now - startedAt >= 10_000) resolve()
              else requestAnimationFrame(tick)
            }
            tick()
          }),
        350
      )
    // The runtime snaps programmatic offsets back to the bottom or the frozen anchor, so real wheel
    // input lands in the left padding: the right edge hosts the anchor rail's own scroll strip.
    const wheelList = async (deltaY: number, anchor?: Locator) => {
      const box = anchor
        ? await anchor.evaluate((element) => {
            const list = element.closest<HTMLElement>('[data-message-virtual-list-scroller]')
            if (!list) throw new Error('Message list scroller was not found')
            const rect = list.getBoundingClientRect()
            return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
          })
        : await scroller().boundingBox()
      if (!box || box.width === 0 || box.height === 0) throw new Error('Message list scroller is not laid out')
      await page.mouse.move(box.x + 12, box.y + box.height / 2)
      await page.mouse.wheel(0, deltaY)
    }
    // Wheel delta that parks the anchor 24 px below the viewport top, unless the content below
    // it cannot keep 80 px under the fold; then it parks as high as that margin allows.
    const wheelDeltaToPark = (anchor: Locator) =>
      anchor.evaluate(
        (element, { parkTop, margin }) => {
          const list = element.closest<HTMLElement>('[data-message-virtual-list-scroller]')
          if (!list) throw new Error('Message list scroller was not found')
          const anchorTop = element.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop
          const anchorHeight = element.getBoundingClientRect().height
          const park = Math.min(
            Math.max(parkTop, list.clientHeight - (list.scrollHeight - anchorTop) + margin),
            list.clientHeight - anchorHeight - 4
          )
          return Math.round(anchorTop - park - list.scrollTop)
        },
        { parkTop: 24, margin: 80 }
      )
    // Park the anchor so the reading position is neither the top nor the bottom of the list.
    const revealAnchor = async (anchor: Locator): Promise<ScrollSnapshot> => {
      await waitReadingPositionIdle(anchor)
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const delta = await wheelDeltaToPark(anchor)
        if (Math.abs(delta) <= 1) break
        await wheelList(delta, anchor)
        await waitReadingPositionIdle(anchor)
      }
      await expect(anchor).toBeInViewport()
      const scrollTop = await scroller().evaluate((element) => element.scrollTop)
      const remaining = await scroller().evaluate(
        (element) => element.scrollHeight - element.clientHeight - element.scrollTop
      )
      expect(scrollTop, 'reading position must be below the first message').toBeGreaterThan(0)
      expect(remaining, 'reading position must keep later content below the fold').toBeGreaterThan(40)
      return { scrollTop, anchor: await anchor.boundingBox() }
    }
    const expectSamePosition = (before: ScrollSnapshot, after: ScrollSnapshot) => {
      expect(Math.abs(after.scrollTop - before.scrollTop)).toBeLessThanOrEqual(1)
      expect(before.anchor).not.toBeNull()
      expect(after.anchor).not.toBeNull()
      for (const key of ['x', 'y', 'width', 'height'] as const) {
        expect(Math.abs(after.anchor![key] - before.anchor![key]), key).toBeLessThanOrEqual(1)
      }
    }
    const openInBuiltInBrowser = async (link: Locator, expected: { url: string; title: string; heading: string }) => {
      const before = await tabIds()
      await link.click()
      await expect.poll(async () => (await tabIds()).filter((id) => !before.includes(id)).length).toBe(1)
      const browserTab = (await tabIds()).find((id) => !before.includes(id))!
      openedTabs.push(browserTab)
      const tab = tabOf(browserTab)
      await expect(tab).toHaveAttribute('data-active', 'true')
      await expect(tab).toHaveAttribute('aria-label', expected.title)
      await expect(address()).toBeVisible()
      await expect(address()).toBeEnabled()
      await expect(address()).toHaveAttribute('title', expected.url)
      await expect
        .poll(readGuest)
        .toMatchObject({ url: expected.url, title: expected.title, text: expect.stringContaining(expected.heading) })
      await expect(chat).toBeHidden()
      return browserTab
    }
    const returnToConversation = async (browserTab: string, anchor: Locator, before: ScrollSnapshot) => {
      await tabOf(chatTabId!).click()
      await expect(chat).toBeVisible()
      await expect(tabOf(browserTab)).toBeVisible()
      await expect(tabOf(browserTab)).not.toHaveAttribute('data-active')
      await expect(guest()).toHaveCount(0)
      await settle()
      // Showing the conversation again remeasures the virtual rows; wait for the list to stop moving.
      await waitReadingPositionIdle(anchor)
      expectSamePosition(before, {
        scrollTop: await scroller().evaluate((e) => e.scrollTop),
        anchor: await anchor.boundingBox()
      })
    }

    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-pressed', 'true')
    let answer: Locator

    await test.step('A web search result link opens in the built-in browser and keeps the conversation position', async () => {
      const searched = await send(
        'Use web_search to find the latest Cedar Harbor bulletin. Summarize the headline and cite the search result using [cite:id].'
      )
      answer = searched.response
      expect(searched.message.status).toBe('success')
      const results = outputs(searched.message, 'web_search')
      expect(results).toEqual([
        expect.objectContaining({ url: notice.url, content: expect.stringContaining('east pier has reopened') }),
        expect.objectContaining({ url: statusHit.url })
      ])
      const history = answer.getByTestId('completed-process-trigger')
      if ((await history.count()) > 0 && (await history.getAttribute('aria-expanded')) === 'false')
        await history.click()
      const toolHistory = answer.getByTestId('tool-history-content')
      const scope = (await toolHistory.count()) > 0 ? toolHistory : answer
      const searchTrigger = scope.getByRole('button', { name: /search result\(s\)/ })
      await expect(searchTrigger).toHaveAttribute('aria-expanded', 'false')
      await searchTrigger.click()
      await expect(searchTrigger).toHaveAttribute('aria-expanded', 'true')
      const searchResults = answer.locator(`[id="${await searchTrigger.getAttribute('aria-controls')}"]`)
      await expect(searchResults.locator('a[href^="http"]')).toHaveCount(2)
      await expect(searchResults.locator(`a[href="${statusHit.url}"]`)).toBeVisible()
      await expect(searchResults.locator(`a[href="${notice.url}"]`)).toBeVisible()
      const statusLink = searchResults.locator(`a[href="${statusHit.url}"]`)
      const before = await revealAnchor(statusLink)
      await openInBuiltInBrowser(statusLink, statusPage)
      expect(pageRequests).toContain('/status')
      expect(pageRequests, 'only the clicked hit may be fetched').not.toContain('/pier')
      await attachScreenshot('MP-124 search result opened in the built-in browser')
      await returnToConversation(openedTabs.at(-1)!, statusLink, before)
    })

    await test.step('The answer citation opens a second browser tab and returning keeps the reading position', async () => {
      // The inline citation badge sits in the answer text; a sources footer is not what users click.
      const citation = answer
        .locator('a[href^="http"]')
        .filter({ has: page.locator('sup[data-citation]') })
        .first()
      await expect(citation).toHaveAttribute('href', notice.url)
      const before = await revealAnchor(citation)
      await openInBuiltInBrowser(citation, pierPage)
      expect(openedTabs).toHaveLength(2)
      expect(pageRequests).toContain('/pier')
      await attachScreenshot('MP-124 citation opened in a second browser tab')
      await returnToConversation(openedTabs.at(-1)!, citation, before)
    })

    await test.step('External opening passes the exact link URL to the system browser without leaving the conversation', async () => {
      await page.evaluate(() => window.api.preference.set('app.browser.open_links_in_browser', false))
      // The inline citation badge sits in the answer text; a sources footer is not what users click.
      const citation = answer
        .locator('a[href^="http"]')
        .filter({ has: page.locator('sup[data-citation]') })
        .first()
      const before = await revealAnchor(citation)
      const windowUrl = page.url()
      await patchShell('openExternal')
      await citation.click()
      await expect.poll(() => shellCalls('openExternal')).toEqual([notice.url])
      expect((await tabIds()).filter((id) => !initialTabs.includes(id)).sort()).toEqual([...openedTabs].sort())
      await expect(chat).toBeVisible()
      expect(page.url()).toBe(windowUrl)
      await expect(guest()).toHaveCount(0)
      await settle()
      await waitReadingPositionIdle(citation)
      expectSamePosition(before, {
        scrollTop: await scroller().evaluate((e) => e.scrollTop),
        anchor: await citation.boundingBox()
      })
      await attachScreenshot('MP-124 external opening left the conversation in place')
    })

    await test.step('The HTML artifact external-open button hands the artifact file to the OS', async () => {
      await page.evaluate(() => window.api.preference.set('app.browser.open_links_in_browser', true))
      // The link steps leave a user-owned reading position; the artifact step needs the live edge back.
      await wheelList(100_000)
      await expect
        .poll(() => scroller().evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop))
        .toBeLessThanOrEqual(2)
      const rendered = await send('MP124_HTML_ARTIFACT: show the pier notice as a complete HTML page.')
      expect(rendered.message.status).toBe('success')
      const artifact = rendered.response.getByTestId('html-artifact-view')
      await expect(artifact).toBeVisible()
      await artifact.getByTestId('html-artifact-surface').hover()
      const openExternal = artifact.getByRole('button', { name: 'Open in external browser', exact: true })
      await expect(openExternal).toBeEnabled()
      await patchShell('openPath')
      await openExternal.click()
      await expect.poll(() => shellCalls('openPath')).toHaveLength(1)
      const [path] = await shellCalls('openPath')
      expect(path).toMatch(/\.html$/)
      expect(await readFile(path, 'utf8')).toBe(MP124_ARTIFACT_HTML)
      await attachScreenshot('MP-124 artifact external open dispatched')
    })
  } catch (error) {
    failures.push(error)
  } finally {
    const cleanup = async (action: string, run: () => Promise<unknown>) => {
      try {
        await run()
      } catch (error) {
        failures.push(new Error(`MP-124 ${action} failed: ${String(error)}`, { cause: error }))
      }
    }

    if (shellPatchAttempted) await cleanup('restore shell methods', restoreShell)
    await Promise.all(
      (
        [
          ['page', pageServer],
          ['search', searchServer]
        ] as const
      ).map(([name, server]) =>
        cleanup(`close the ${name} server`, async () => {
          if (!server.listening) return
          await new Promise<void>((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()))
            server.closeAllConnections()
          })
        })
      )
    )

    const cleanupPage = () => {
      if (!page.isClosed()) return page
      const mainWindowUrl = page.url().split(/[?#]/, 1)[0]
      const replacement = page
        .context()
        .pages()
        .find((candidate) => !candidate.isClosed() && candidate.url().split(/[?#]/, 1)[0] === mainWindowUrl)
      if (!replacement) throw new Error('No live main window is available for cleanup')
      return replacement
    }
    await cleanup('restore profile preferences', () =>
      cleanupPage().evaluate(
        (preferences) =>
          window.api.preference.setMultiple({
            'topic.naming.enabled': preferences.namingEnabled,
            'menu.presentation_mode': preferences.menuMode,
            'app.browser.open_links_in_browser': preferences.openLinksInBrowser,
            'chat.web_search.default_search_keywords_provider': preferences.search,
            'chat.web_search.model_tools_preferred': preferences.native,
            'chat.web_search.provider_overrides': preferences.overrides
          }),
        preferences
      )
    )
    if (assistantId) {
      await cleanup('delete the case assistant', () =>
        cleanupPage().evaluate(async (assistantId) => {
          const result = (await window.api.ipcApi.request('trash.assistant.delete_permanently', {
            assistantId,
            deleteTopics: true
          })) as IpcResult<{ deleted: boolean }>
          if (!result.ok || !result.data.deleted) throw new Error('cleanup left the case assistant in the profile')
        }, assistantId)
      )
    }
    await cleanup('delete the case provider', async () => {
      const result = await cleanupPage().evaluate(
        (providerId) =>
          window.api.dataApi.request({ id: 'mp124-delete', method: 'DELETE', path: `/providers/${providerId}` }),
        providerId
      )
      if (result.status !== 204 && result.status !== 404) throw new Error(`DataApi returned ${result.status}`)
    })

    for (const id of openedTabs) {
      await cleanup(`close browser tab ${id}`, async () => {
        const currentPage = cleanupPage()
        const tab = currentPage.getByTestId('app-shell-tab-strip').locator(`[data-tab-id="${id}"]`)
        if (!(await tab.isVisible())) return
        await tab.click({ button: 'right', timeout: 5_000 })
        await currentPage.getByRole('menuitem', { name: 'Close Tab', exact: true }).click({ timeout: 5_000 })
      })
    }
    await cleanup('return to Chat', () => selectSidebarApp(cleanupPage(), 'Chat'))
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) {
    throw new AggregateError(failures, failures.map(String).join('\n'), { cause: failures[0] })
  }
}
