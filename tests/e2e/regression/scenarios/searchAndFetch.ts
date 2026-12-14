import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { webSearchOutputSchema } from '@shared/ai/builtinTools'
import { AgentSessionMessageEntitySchema } from '@shared/data/api/schemas/agentSessionMessages'
import { createUniqueModelId } from '@shared/data/types/model'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import {
  CHAT_MODE_DISABLED_TOOLS,
  createRegressionAgent,
  createRegressionSession,
  deleteRegressionAgentPermanently,
  openRegressionSessionInSidebar,
  readSessionMessages
} from '../helpers/chat'
import type { RegressionApp } from '../RegressionApp'

export async function searchAndFetch(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const preferences = await page.evaluate(async () => ({
    namingEnabled: await window.api.preference.get('topic.naming.enabled'),
    menuMode: await window.api.preference.get('menu.presentation_mode'),
    search: await window.api.preference.get('chat.web_search.default_search_keywords_provider'),
    fetch: await window.api.preference.get('chat.web_search.default_fetch_urls_provider'),
    native: await window.api.preference.get('chat.web_search.model_tools_preferred'),
    overrides: await window.api.preference.get('chat.web_search.provider_overrides')
  }))
  const config = app.config.customProvider
  const providerId = `regression-mp35-${Date.now()}`
  const topicName = app.resourceName('Search and fetch')
  const assistantName = app.resourceName('Search and fetch assistant')
  const today = new Date().toISOString().slice(0, 10)
  const bulletin = {
    title: 'Cedar Harbor opens the east pier',
    url: 'https://example.com/cedar-harbor-bulletin',
    content: `Published ${today}. The east pier has reopened to pedestrians.`
  }
  const searchServer = createServer((request, response) => {
    if (request.method !== 'POST' || request.url !== '/search') {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(
      JSON.stringify({
        query: 'latest Cedar Harbor bulletin',
        request_id: 'mp35',
        response_time: 0,
        results: [bulletin]
      })
    )
  })
  await once(searchServer.listen(0, '127.0.0.1'), 'listening')
  const address = searchServer.address()
  if (!address || typeof address === 'string') throw new Error('Search fixture server has no TCP port')
  testInfo.annotations.push({
    type: 'data-source',
    description: 'The Tavily adapter queries a dated loopback bulletin; the fetch adapter retrieves example.com.'
  })
  let assistantId: string | undefined

  try {
    await page.evaluate(
      ({ url, overrides }) =>
        window.api.preference.setMultiple({
          'topic.naming.enabled': false,
          'menu.presentation_mode': 'cherry',
          'chat.web_search.default_search_keywords_provider': 'tavily',
          'chat.web_search.default_fetch_urls_provider': 'fetch',
          'chat.web_search.model_tools_preferred': false,
          'chat.web_search.provider_overrides': {
            ...overrides,
            tavily: { apiKeys: ['mp35-key'], capabilities: { searchKeywords: { apiHost: url } } }
          }
        }),
      { url: `http://127.0.0.1:${address.port}`, overrides: preferences.overrides }
    )
    const provider = await page.evaluate(
      ({ providerId, baseUrl, apiKey }) =>
        window.api.dataApi.request({
          id: `${providerId}-create`,
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'MP35 search and fetch provider',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mp35-key', key: apiKey, isEnabled: true }]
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
    const uniqueModelId = createUniqueModelId(providerId, config.chatModel)
    const searchAndFetchEnabledTools = CHAT_MODE_DISABLED_TOOLS.filter(
      (tool) => tool !== 'mcp__cherry-tools__web_search' && tool !== 'mcp__cherry-tools__web_fetch'
    )
    const agent = await createRegressionAgent(page, {
      name: assistantName,
      model: uniqueModelId,
      disabledTools: searchAndFetchEnabledTools
    })
    assistantId = agent.id
    const session = await createRegressionSession(page, {
      agentId: assistantId,
      name: topicName,
      model: uniqueModelId
    })
    const createdTopic = session
    expect(createdTopic.name).toBe(topicName)

    await page.reload()
    const { view: chat } = await openRegressionSessionInSidebar(page, {
      agentName: assistantName,
      sessionId: createdTopic.id,
      sessionName: topicName
    })
    const messages = chat.locator('[data-ui~="chat.message"][data-message-id]')
    const setWebSearchToolsEnabled = async (enabled: boolean) => {
      const response = await page.evaluate(
        ({ assistantId, disabledTools }) =>
          window.api.dataApi.request({
            id: `mp35-tools-${Date.now()}`,
            method: 'PATCH',
            path: `/agents/${assistantId}`,
            body: { disabledTools }
          }),
        {
          assistantId: assistantId!,
          disabledTools: enabled ? searchAndFetchEnabledTools : CHAT_MODE_DISABLED_TOOLS
        }
      )
      expect(response.status).toBe(200)
    }
    const readMessage = async (id: string) => {
      const response = await page.evaluate(
        ({ sessionId, id }) =>
          window.api.dataApi.request({
            id: 'mp35-read',
            method: 'GET',
            path: `/agent-sessions/${sessionId}/messages/${id}`
          }),
        { sessionId: createdTopic.id, id }
      )
      expect(response.status).toBe(200)
      return AgentSessionMessageEntitySchema.parse(response.data)
    }
    const send = async (prompt: string) => {
      const previous = (await readSessionMessages(page, createdTopic.id)).length
      await chat.locator('[data-ui~="chat.composer"] [contenteditable="true"]').first().fill(prompt)
      await page.getByRole('button', { name: 'Send', exact: true }).click()
      await expect.poll(async () => (await readSessionMessages(page, createdTopic.id)).length).toBe(previous + 2)
      const latest = (await readSessionMessages(page, createdTopic.id)).at(-1)!
      expect(latest.role).toBe('assistant')
      const id = latest.id
      const response = messages.and(page.locator(`[data-message-id="${id}"]`))
      await expect.poll(async () => (await readMessage(id)).status, { timeout: 120_000 }).toMatch(/^(success|error)$/)
      await expect(response).toBeVisible()
      return { response, message: await readMessage(id) }
    }
    const isNamedToolPart = (part: { type: string; toolName?: unknown }, tool: 'web_search' | 'web_fetch') =>
      part.type === `tool-${tool}` ||
      part.type.endsWith(`_${tool}`) ||
      (part.type === 'dynamic-tool' &&
        typeof part.toolName === 'string' &&
        new RegExp(`(?:^|__)${tool}$`).test(part.toolName))
    const outputs = (message: Awaited<ReturnType<typeof readMessage>>, tool: 'web_search' | 'web_fetch') =>
      (message.data.parts ?? [])
        .filter((part) => isNamedToolPart(part as { type: string; toolName?: unknown }, tool))
        .flatMap((part) => {
          const parsed = webSearchOutputSchema.safeParse((part as { output?: unknown }).output)
          return parsed.success ? parsed.data : []
        })

    await setWebSearchToolsEnabled(true)
    await attachScreenshot('MP-35 web search enabled')
    const question =
      'Use web_search to find the latest Cedar Harbor bulletin. Summarize the headline with its publication date in YYYY-MM-DD format and cite the search result using [cite:id].'
    const searched = await send(question)
    await attachScreenshot('MP-35 real search result and citations')
    expect.soft(searched.message.status).toBe('success')
    const results = outputs(searched.message, 'web_search')
    expect.soft(results).toEqual([expect.objectContaining(bulletin)])
    expect.soft(searched.message.searchableText).toContain(bulletin.title)
    expect.soft(searched.message.searchableText).toContain(today)
    const citations = searched.response.locator('a[href^="http"]').filter({ has: page.locator('sup[data-citation]') })
    await expect
      .soft(citations.first(), 'Search answer must contain a clickable citation')
      .toBeVisible({ timeout: 5000 })
    // The model may open a search hit before citing it; every citation must match a real lookup result.
    const sources = [...results, ...outputs(searched.message, 'web_fetch')]
    for (const citation of await citations.all()) {
      expect.soft(sources.map((result) => result.url)).toContain(await citation.getAttribute('href'))
    }

    await setWebSearchToolsEnabled(false)
    const offline = await send(
      'Web search is now disabled. Without looking anything up, summarize the sources already in this conversation and explain that you have not verified newer information.'
    )
    expect.soft(offline.message.status).toBe('success')
    expect
      .soft(
        (offline.message.data.parts ?? []).filter(
          (part) =>
            isNamedToolPart(part as { type: string; toolName?: unknown }, 'web_search') ||
            isNamedToolPart(part as { type: string; toolName?: unknown }, 'web_fetch')
        )
      )
      .toEqual([])
    for (const citation of await offline.response
      .locator('a[href^="http"]')
      .filter({ has: page.locator('sup[data-citation]') })
      .all()) {
      expect.soft(sources.map((result) => result.url)).toContain(await citation.getAttribute('href'))
    }
    await attachScreenshot('MP-35 search disabled response')

    await setWebSearchToolsEnabled(true)
    const fetched = await send(
      'Web search has now been re-enabled for this turn. Discover web_fetch with tool_search if necessary and use it to read https://example.com/ . Report the actual page title and summarize its body. Cite the fetched source. Do not answer from memory.'
    )
    expect.soft(fetched.message.status).toBe('success')
    const pages = outputs(fetched.message, 'web_fetch')
    expect.soft(pages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: expect.stringMatching(/Example Domain/i),
          url: expect.stringMatching(/^https:\/\/example\.com\/?$/),
          content: expect.stringMatching(/documentation examples/i)
        })
      ])
    )
    expect.soft(fetched.message.searchableText).toMatch(/Example Domain/i)
    expect.soft(fetched.message.searchableText).toMatch(/documentation|illustrative|example/i)
    await expect
      .soft(
        fetched.response.locator('a[href="https://example.com/"]').filter({ has: page.locator('sup[data-citation]') })
      )
      .toBeVisible()
    await attachScreenshot('MP-35 public URL title and summary')
  } finally {
    await new Promise<void>((resolve, reject) => searchServer.close((error) => (error ? reject(error) : resolve())))
    await page.evaluate(
      async ({ providerId, preferences }) => {
        await window.api.preference.setMultiple({
          'topic.naming.enabled': preferences.namingEnabled,
          'menu.presentation_mode': preferences.menuMode,
          'chat.web_search.default_search_keywords_provider': preferences.search,
          'chat.web_search.default_fetch_urls_provider': preferences.fetch,
          'chat.web_search.model_tools_preferred': preferences.native,
          'chat.web_search.provider_overrides': preferences.overrides
        })
        await window.api.dataApi.request({ id: 'mp35-delete', method: 'DELETE', path: `/providers/${providerId}` })
      },
      { providerId, preferences }
    )
    if (assistantId) await deleteRegressionAgentPermanently(page, assistantId)
  }
}
