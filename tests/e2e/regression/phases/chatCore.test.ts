import { writeFile } from 'node:fs/promises'
import { join, parse } from 'node:path'

import type { Page } from '@playwright/test'

import { AgentSessionMessageEntitySchema } from '@shared/data/api/schemas/agentSessionMessages'
import { createUniqueModelId } from '@shared/data/types/model'

import { caseDefinition } from '../../../../scripts/e2e/regression/cases'
import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { chooseNativeFile } from '../../../../scripts/e2e/regression/systemAutomation'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { test, expect } from '../fixture'
import {
  CHAT_MODE_DISABLED_TOOLS,
  createRegressionAgent,
  createRegressionSession,
  deleteRegressionAgentPermanently,
  openAttachmentPicker,
  openRegressionSessionInSidebar,
  readSessionMessages,
  sendChatMarker,
  submitChatMarker
} from '../helpers/chat'
import { closeSettings, openSettingsSection, openWebSearchProviderConfiguration } from '../helpers/settings'
import { chatEfficiency } from '../scenarios/chatEfficiency'
import { chatImageGeneration } from '../scenarios/chatImageGeneration'
import { codeBlockToolbar } from '../scenarios/codeBlockToolbar'
import { documentAttachments } from '../scenarios/documentAttachments'
import { dragDropPasteAttachments } from '../scenarios/dragDropPasteAttachments'
import { imageAttachments } from '../scenarios/imageAttachments'
import { manageChatContext } from '../scenarios/manageChatContext'
import { mcpPromptsAndResources } from '../scenarios/mcpPromptsAndResources'
import { messageOperations } from '../scenarios/messageOperations'
import { messageTokenDetails } from '../scenarios/messageTokenDetails'
import { polishPrompt } from '../scenarios/polishPrompt'
import { searchAndFetch } from '../scenarios/searchAndFetch'
import { searchChatMessages } from '../scenarios/searchChatMessages'

test(...caseDefinition('MP-09'), async ({ app, mainWindow: page }, testInfo) => {
  test.setTimeout(6 * 60_000)
  const providerId = `mp09-${Date.now()}`
  const assistantName = app.resourceName('Attachment input')
  const topicName = app.resourceName('Attachment conversation')
  const imageText = 'ORCHID 314159265'
  const documentText = `The project is named IRIS. Its launch date is 17 November. Its budget is 731 dollars.`
  const imageName = 'mp09-readable.png'
  const textName = 'mp09-summary.txt'
  const imagePath = join(app.paths.fixtures, imageName)
  const textPath = join(app.paths.fixtures, textName)
  const unsupportedPath = join(app.paths.fixtures, 'mp09-unsupported.lrmx')
  const previous = await page.evaluate(async () => ({
    naming: await window.api.preference.get('topic.naming.enabled'),
    menu: await window.api.preference.get('menu.presentation_mode'),
    screenshot: await window.api.preference.get('feature.screenshot.enabled')
  }))
  let assistantId: string | undefined
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }

  try {
    await page.evaluate(() =>
      window.api.preference.setMultiple({
        'topic.naming.enabled': false,
        'menu.presentation_mode': 'cherry',
        'feature.screenshot.enabled': true
      })
    )
    // Use fixture model decisions to verify image and document transport through the real application.
    const config = app.config.customProvider
    const created = await page.evaluate(
      async ({ providerId, config }) => {
        const provider = await window.api.dataApi.request({
          id: 'mp09-provider',
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'MP-09 real provider',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl: config.baseUrl } },
            apiKeys: [{ id: 'mp09-key', key: config.apiKey, isEnabled: true }]
          }
        })
        const enabled = await window.api.dataApi.request({
          id: 'mp09-enable',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        })
        const model = await window.api.dataApi.request({
          id: 'mp09-model',
          method: 'POST',
          path: '/models',
          body: [
            {
              providerId,
              modelId: config.chatModel,
              endpointTypes: ['openai-chat-completions'],
              inputModalities: ['text', 'image'],
              outputModalities: ['text']
            }
          ]
        })
        return [provider.status, enabled.status, model.status]
      },
      { providerId, config }
    )
    expect(created).toEqual([201, 200, 201])
    const uniqueModelId = createUniqueModelId(providerId, config.chatModel)
    const agent = await createRegressionAgent(page, { name: assistantName, model: uniqueModelId })
    assistantId = agent.id
    const session = await createRegressionSession(page, {
      agentId: assistantId,
      name: topicName,
      model: uniqueModelId
    })
    const topicId = session.id
    const image = await page.evaluate((text) => {
      const canvas = document.createElement('canvas')
      canvas.width = 900
      canvas.height = 220
      const context = canvas.getContext('2d')!
      context.fillStyle = 'white'
      context.fillRect(0, 0, canvas.width, canvas.height)
      context.fillStyle = 'black'
      context.font = 'bold 48px sans-serif'
      context.fillText(text, 30, 125)
      return canvas.toDataURL('image/png').split(',')[1]
    }, imageText)
    await writeFile(imagePath, Buffer.from(image, 'base64'))
    await writeFile(textPath, documentText)
    await writeFile(unsupportedPath, Buffer.from([0, 255, 0, 255]))

    await page.reload()
    const { view: chat } = await openRegressionSessionInSidebar(page, {
      agentName: assistantName,
      sessionId: topicId,
      sessionName: topicName
    })
    // Since #27155 the compact composer trigger shows only the model name; the full
    // "model | provider" label lives in the trigger's title attribute.
    await expect(chat.getByRole('button', { name: 'Selected models', exact: true })).toHaveAttribute(
      'title',
      /MP-09 real provider/
    )
    const composer = chat.locator('[data-ui~="chat.composer"]')
    const editor = composer.locator('[contenteditable="true"]').first()
    const fileToken = (name: string) => composer.locator('[data-composer-token-kind="file"]').filter({ hasText: name })
    const upload = async (path: string) => {
      await openAttachmentPicker(page, composer)
      chooseNativeFile(app.record.platform, app.paths, path)
    }
    const readMessages = () => readSessionMessages(page, topicId)

    await editor.fill('图里写了什么')
    await upload(imagePath)
    await expect(fileToken(imageName)).toBeVisible()
    await fileToken(imageName).hover()
    await expect(page.locator('[data-file-token-image-preview] img')).toBeVisible()
    expect(
      await page.locator('[data-file-token-image-preview] img').evaluate((img: HTMLImageElement) => img.naturalWidth)
    ).toBeGreaterThan(0)
    await screenshot('MP-09 image uploaded')
    await submitChatMarker(page, imageText, false)
    await expect(fileToken(imageName)).toHaveCount(0)
    await screenshot('MP-09 real model reads image text')

    await editor.fill('总结这个文件，请保留项目的英文名称、日期和预算数字。')
    await upload(textPath)
    await expect(fileToken(textName)).toBeVisible()
    await submitChatMarker(page, 'IRIS', false)
    const answer = chat
      .locator('[data-ui~="chat.message"]')
      .filter({ has: page.locator('.message-assistant') })
      .last()
    await expect(answer).toContainText('731')
    await expect(answer).toContainText('17')
    await expect(answer).toContainText(/November|11\s*月|十一\s*月/i)
    await screenshot('MP-09 document summary')

    for (const [path, name] of [
      [imagePath, imageName],
      [textPath, textName]
    ]) {
      await upload(path)
      await expect(fileToken(name)).toBeVisible()
      if (name === imageName) {
        await fileToken(name).click()
        const preview = page.getByRole('dialog', { name: 'Preview', exact: true })
        await expect(preview).toBeVisible()
        await expect(preview.locator('img').first()).toBeVisible()
        await preview.getByRole('button', { name: 'Close Preview', exact: true }).click()
        await expect(preview).toBeHidden()
      } else {
        await chat.getByRole('button', { name: parse(name).name, exact: true }).click()
        const preview = page.getByRole('dialog')
        await expect(preview).toBeVisible()
        await expect(preview.getByText(documentText, { exact: true })).toBeVisible()
        await preview.getByRole('button', { name: 'Close', exact: true }).click()
        await expect(preview).toBeHidden()
      }
      await fileToken(name).hover()
      await fileToken(name).getByRole('button', { name: 'Delete', exact: true }).click()
      await expect(fileToken(name)).toHaveCount(0)
    }
    await sendChatMarker(page, '这是一条不带附件的新消息。请只回复 MP09_NO_ATTACHMENT。', 'MP09_NO_ATTACHMENT')
    const latestUser = (await readMessages()).filter(({ role }) => role === 'user').at(-1)!
    expect((latestUser.data.parts ?? []).some(({ type }) => type === 'file')).toBe(false)
    await screenshot('MP-09 deleted attachments absent from sent message')

    await upload(unsupportedPath)
    await expect(page.getByText(/not supported|unsupported|failed|不支持|失败/i).last()).toBeVisible()
    await expect(fileToken('mp09-unsupported.lrmx')).toHaveCount(0)
    await screenshot('MP-09 unsupported file readable feedback')

    await composer.getByRole('button', { name: 'Input Quick Panel', exact: true }).click()
    await page.getByText('Take Screenshot', { exact: true }).last().click()
    const capture = await app.window('/windows/screenshot/')
    await expect(capture.locator('canvas').first()).toBeVisible({ timeout: 20_000 })
    await capture.mouse.move(100, 100)
    await capture.mouse.down()
    await capture.mouse.move(600, 350, { steps: 10 })
    await capture.mouse.up()
    await capture.getByRole('button', { name: 'Add to chat', exact: true }).click()
    await capture.getByRole('dialog').getByRole('button', { name: 'Add to chat', exact: true }).click()
    await expect(composer.locator('[data-file-token-variant="image"]')).toHaveCount(1)
    await composer.locator('[data-file-token-variant="image"]').hover()
    await expect(page.locator('[data-file-token-image-preview] img')).toBeVisible()
    expect((await readMessages()).filter(({ role }) => role === 'user')).toHaveLength(3)
    await expect(editor).toBeEditable()
    await screenshot('MP-09 screenshot added to current conversation draft')
  } finally {
    if (assistantId) await deleteRegressionAgentPermanently(page, assistantId)
    await page.evaluate(
      async ({ providerId, previous }) => {
        await window.api.preference.setMultiple({
          'topic.naming.enabled': previous.naming,
          'menu.presentation_mode': previous.menu,
          'feature.screenshot.enabled': previous.screenshot
        })
        await window.api.dataApi.request({ id: 'mp09-cleanup', method: 'DELETE', path: `/providers/${providerId}` })
      },
      { providerId, previous }
    )
  }
})

test(...caseDefinition('MP-10'), async ({ app, mainWindow }, testInfo) => {
  let page = mainWindow
  const preferences = await page.evaluate(async () => ({
    search: await window.api.preference.get('chat.web_search.default_search_keywords_provider'),
    fetch: await window.api.preference.get('chat.web_search.default_fetch_urls_provider'),
    overrides: await window.api.preference.get('chat.web_search.provider_overrides'),
    preferred: await window.api.preference.get('chat.web_search.model_tools_preferred'),
    naming: await window.api.preference.get('topic.naming.enabled')
  }))
  await testInfo.attach('Original provider selections', {
    body: JSON.stringify({ search: preferences.search, fetch: preferences.fetch }),
    contentType: 'application/json'
  })
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const selectProvider = async (section: 'search' | 'fetch', name: string) => {
    const region = await openWebSearchProviderConfiguration(page, section)
    await region.getByRole('combobox').click()
    await page.getByRole('option', { name, exact: true }).click()
    await expect(region.getByRole('combobox')).toHaveText(name)
  }
  const expectProvider = async (section: 'search' | 'fetch', name: string) => {
    const region = await openWebSearchProviderConfiguration(page, section)
    await expect(region.getByRole('combobox')).toHaveText(name)
  }
  const providerId = `regression-mp10-${Date.now()}`
  let assistantId: string | undefined
  try {
    await openSettingsSection(page, 'Web Search')
    const searchSection = await openWebSearchProviderConfiguration(page, 'search')
    await searchSection.getByRole('combobox').click()
    const options = page.getByRole('option')
    const actualProviders = await options.allTextContents()
    await screenshot('MP-10 actual search provider list')
    const required = [
      'DuckDuckGo',
      'DeepSeek',
      'Querit',
      'Jina',
      'Exa',
      'Tavily',
      'Zhipu',
      'Searxng',
      'Tencent Yuanbao',
      'Bocha'
    ]
    for (const name of required) {
      const option = page.getByRole('option', { name, exact: true })
      if (await option.count()) {
        await option.scrollIntoViewIfNeeded()
        await expect(option).toBeVisible()
      } else {
        testInfo.annotations.push({ type: 'provider-unavailable-in-version', description: name })
      }
    }
    expect(actualProviders.some((name) => /Firecrawl|Serply|Parallel/.test(name))).toBe(true)
    await testInfo.attach('Actual search providers and version omissions', {
      body: JSON.stringify({ actualProviders, absent: required.filter((name) => !actualProviders.includes(name)) }),
      contentType: 'application/json'
    })
    await screenshot('MP-10 scrolled search provider list')
    await page.getByRole('option', { name: 'DuckDuckGo', exact: true }).click()
    await searchSection.getByRole('img', { name: /No API key required/i }).hover()
    await expect(page.getByRole('tooltip')).toContainText('No API key required')
    expect(await page.evaluate(() => window.api.preference.get('chat.web_search.default_fetch_urls_provider'))).toBe(
      preferences.fetch
    )
    await expect(searchSection.getByPlaceholder('API Key', { exact: true })).toHaveCount(0)
    await expect(searchSection.getByRole('button', { name: 'Check', exact: true })).toHaveCount(0)
    await screenshot('MP-10 key-free DuckDuckGo settings')

    await selectProvider('fetch', 'fetch')
    await expectProvider('search', 'DuckDuckGo')
    await selectProvider('search', 'Tavily')
    await expectProvider('fetch', 'fetch')
    await openWebSearchProviderConfiguration(page, 'search')
    await page.evaluate(async () => {
      const overrides = await window.api.preference.get('chat.web_search.provider_overrides')
      await window.api.preference.set('chat.web_search.provider_overrides', {
        ...overrides,
        tavily: { ...overrides.tavily, apiKeys: [] }
      })
    })
    await expect(searchSection.getByPlaceholder('API Key', { exact: true })).toHaveValue('')
    await searchSection.getByRole('button', { name: 'Check', exact: true }).click()
    await expect(page.getByText(/Verification failed:.*API key/i).last()).toBeVisible({ timeout: 60_000 })
    await screenshot('MP-10 readable missing API key error')
    await selectProvider('search', 'DuckDuckGo')
    await page.reload()
    await openSettingsSection(page, 'Web Search')
    await expectProvider('search', 'DuckDuckGo')
    await expectProvider('fetch', 'fetch')
    await screenshot('MP-10 independently saved providers')
    await closeSettings(page)

    // The configured model drives the live DuckDuckGo lookup through the client tool.
    const config = app.config.customProvider
    const created = await page.evaluate(
      async ({ providerId, config }) => {
        await window.api.preference.setMultiple({
          'chat.web_search.model_tools_preferred': false,
          'topic.naming.enabled': false
        })
        const provider = await window.api.dataApi.request({
          id: 'mp10-provider',
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'MP-10 live chat',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl: config.baseUrl } },
            apiKeys: [{ id: 'mp10-key', key: config.apiKey, isEnabled: true }]
          }
        })
        const enabled = await window.api.dataApi.request({
          id: 'mp10-enable',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        })
        const models = await window.api.dataApi.request({
          id: 'mp10-model',
          method: 'POST',
          path: '/models',
          body: [
            {
              providerId,
              modelId: config.chatModel,
              endpointTypes: ['openai-chat-completions'],
              capabilities: ['function-call']
            }
          ]
        })
        return [provider.status, enabled.status, models.status]
      },
      { providerId, config }
    )
    expect(created).toEqual([201, 200, 201])
    const assistantName = app.resourceName('Live web search')
    const uniqueModelId = createUniqueModelId(providerId, config.chatModel)
    const searchEnabledTools = CHAT_MODE_DISABLED_TOOLS.filter((tool) => tool !== 'mcp__cherry-tools__web_search')
    const agent = await createRegressionAgent(page, {
      name: assistantName,
      model: uniqueModelId,
      disabledTools: searchEnabledTools
    })
    assistantId = agent.id
    const topicName = app.resourceName('Search comparison')
    const session = await createRegressionSession(page, {
      agentId: assistantId,
      name: topicName,
      model: uniqueModelId
    })
    const sessionId = session.id
    await page.reload()
    const { view: chat } = await openRegressionSessionInSidebar(page, {
      agentName: assistantName,
      sessionId,
      sessionName: topicName
    })
    const enabledMessageId = await sendChatMarker(
      page,
      `Use web search to find the latest Cherry Studio release as of ${new Date().toISOString().slice(0, 10)}. Cite at least one retrieved source. End with SEARCH_ON_DONE.`,
      'SEARCH_ON_DONE',
      false,
      sessionId
    )
    const enabledMessage = chat.locator(`[data-message-id="${enabledMessageId}"]`)
    const readParts = async (id: string) => {
      const response = await page.evaluate(
        ({ sessionId, id }) =>
          window.api.dataApi.request({
            id: 'mp10-read-message',
            method: 'GET',
            path: `/agent-sessions/${sessionId}/messages/${id}`
          }),
        { sessionId, id }
      )
      expect(response.status).toBe(200)
      return AgentSessionMessageEntitySchema.parse(response.data).data?.parts ?? []
    }
    const isWebSearchPart = (part: { type: string; toolName?: unknown }) =>
      part.type === 'tool-web_search' ||
      part.type.endsWith('_web_search') ||
      (part.type === 'dynamic-tool' && typeof part.toolName === 'string' && /(?:^|__)web_search$/.test(part.toolName))
    const searchResults = (await readParts(enabledMessageId)).flatMap((part) =>
      isWebSearchPart(part as { type: string; toolName?: unknown }) && 'output' in part && Array.isArray(part.output)
        ? (part.output as { url: string }[])
        : []
    )
    expect(searchResults.length, 'The live search must return sources, not just a model-authored URL').toBeGreaterThan(
      0
    )
    const sources = enabledMessage.locator('a[href^="http"]').filter({ has: page.locator('sup[data-citation]') })
    await expect(sources.first(), 'Search-enabled answer must expose a clickable source').toBeVisible()
    expect(new URL((await sources.first().getAttribute('href'))!).protocol).toMatch(/^https?:$/)
    const linkedUrls = await sources.evaluateAll((links) => links.map((link) => link.getAttribute('href')))
    expect(
      searchResults.some(({ url }) => linkedUrls.includes(url)),
      'At least one clickable citation must match a retrieved search result'
    ).toBe(true)
    await screenshot('MP-10 live search answer with source')
    const disabledPatch = await page.evaluate(
      ({ assistantId, disabledTools }) =>
        window.api.dataApi.request({
          id: 'mp10-disable-search',
          method: 'PATCH',
          path: `/agents/${assistantId}`,
          body: { disabledTools }
        }),
      { assistantId: assistantId!, disabledTools: CHAT_MODE_DISABLED_TOOLS }
    )
    expect(disabledPatch.status).toBe(200)
    const disabledMessageId = await sendChatMarker(
      page,
      'Without using web search or citing earlier sources, what is the latest Cherry Studio release today? State if you cannot verify it. End with SEARCH_OFF_DONE.',
      'SEARCH_OFF_DONE',
      false,
      sessionId
    )
    const disabledMessage = chat.locator(`[data-message-id="${disabledMessageId}"]`)
    await expect(disabledMessage.locator('a[href^="http"]')).toHaveCount(0)
    await expect(disabledMessage.getByRole('button', { name: /^\d+ citations$/ })).toHaveCount(0)
    expect(
      (await readParts(disabledMessageId)).filter((part) =>
        isWebSearchPart(part as { type: string; toolName?: unknown })
      )
    ).toEqual([])
    await expect(disabledMessage.locator('[data-ui~="chat.message-web-search-tool"]')).toHaveCount(0)
    await screenshot('MP-10 search disabled comparison')

    page = await app.restart()
    await openSettingsSection(page, 'Web Search')
    await expectProvider('search', 'DuckDuckGo')
    await expectProvider('fetch', 'fetch')
    expect(
      await page.evaluate(async () => [
        await window.api.preference.get('chat.web_search.default_search_keywords_provider'),
        await window.api.preference.get('chat.web_search.default_fetch_urls_provider')
      ])
    ).toEqual(['duckduckgo', 'fetch'])
    await screenshot('MP-10 providers persisted after restart')
  } finally {
    if (page.isClosed()) page = await app.mainWindow()
    if (assistantId) await deleteRegressionAgentPermanently(page, assistantId)
    await page.evaluate(
      async ({ preferences, providerId }) => {
        await window.api.preference.setMultiple({
          'chat.web_search.default_search_keywords_provider': preferences.search,
          'chat.web_search.default_fetch_urls_provider': preferences.fetch,
          'chat.web_search.provider_overrides': preferences.overrides,
          'chat.web_search.model_tools_preferred': preferences.preferred,
          'topic.naming.enabled': preferences.naming
        })
        await window.api.dataApi.request({ id: 'mp10-cleanup', method: 'DELETE', path: `/providers/${providerId}` })
      },
      { preferences, providerId }
    )
  }
})

test(...caseDefinition('MP-16'), async ({ app, mainWindow }, testInfo) => {
  await polishPrompt(app, mainWindow, testInfo)
})

test(...caseDefinition('MP-18'), async ({ app, mainWindow }, testInfo) => {
  await chatEfficiency(app, mainWindow, testInfo)
})

test(...caseDefinition('MP-27'), async ({ app, mainWindow }, testInfo) => {
  let page = mainWindow
  const errors: string[] = []
  const watchErrors = (target: Page) => {
    target.on('pageerror', (error) => errors.push(error.message))
    target.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text())
    })
  }
  watchErrors(page)
  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const preferences = await page.evaluate(async () => ({
    namingEnabled: await window.api.preference.get('topic.naming.enabled'),
    menuMode: await window.api.preference.get('menu.presentation_mode'),
    sendShortcut: await window.api.preference.get('chat.input.send_message_shortcut')
  }))
  const server = await startMockChatServer()
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback mock chat replies; real Electron UI, IPC and persisted data. Does not validate external model quality.'
  })
  const providerId = `regression-mp27-${Date.now()}`
  const topicName = app.resourceName('Input interactions')
  const assistantName = app.resourceName('Input interactions assistant')
  let assistantId: string | undefined

  try {
    await page.evaluate(() =>
      window.api.preference.setMultiple({
        'topic.naming.enabled': false,
        'menu.presentation_mode': 'cherry',
        'chat.input.send_message_shortcut': ['Enter']
      })
    )
    const provider = await page.evaluate(
      ({ providerId, baseUrl }) =>
        window.api.dataApi.request({
          id: `${providerId}-create`,
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'Clear messages mock',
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
    const uniqueModelId = createUniqueModelId(providerId, server.modelId)
    const agent = await createRegressionAgent(page, { name: assistantName, model: uniqueModelId })
    assistantId = agent.id
    const session = await createRegressionSession(page, {
      agentId: assistantId,
      name: topicName,
      model: uniqueModelId
    })

    const referenceName = app.resourceName('Referenced topic')
    await createRegressionSession(page, {
      agentId: assistantId,
      name: referenceName,
      model: uniqueModelId
    })

    await page.reload()
    const { view: chat } = await openRegressionSessionInSidebar(page, {
      agentName: assistantName,
      sessionId: session.id,
      sessionName: topicName
    })
    await expect(page.getByRole('button', { name: 'Selected models', exact: true })).toContainText(server.modelId)
    const composer = () => page.locator('[data-ui~="chat.composer"]:visible')
    const editor = () => composer().locator('[contenteditable="true"]').first()
    const messages = chat.locator('[data-ui~="chat.message"][data-message-id]:visible')
    await expect
      .poll(() => page.evaluate(() => window.api.preference.get('chat.input.send_message_shortcut')))
      .toEqual(['Enter'])

    await test.step('Shift+Enter inserts a newline; Enter sends both lines through the configured model', async () => {
      await editor().fill('MP27 first line')
      await editor().press('Shift+Enter')
      await editor().pressSequentially('MP27 second line')
      await expect(editor()).toHaveText(/MP27 first line\s*MP27 second line/)
      await expect(messages).toHaveCount(0)
      await attachScreenshot('MP-27 two-line draft before Enter')
      await editor().press('Enter')
      const request = await server.nextRequest()
      expect(request.body.model).toBe(server.modelId)
      expect(request.body.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ role: 'user', content: 'MP27 first line\nMP27 second line' })
        ])
      )
      request.complete('MP27 multiline received')
      await expect(messages).toHaveCount(2)
      await expect(chat.getByText('MP27 multiline received', { exact: true })).toBeVisible()
      await expect(editor()).toHaveText('')
    })

    await test.step('@ lists another topic and inserts a reference chip', async () => {
      await editor().pressSequentially('@')
      const panel = page.getByTestId('quick-panel')
      await expect(panel).toBeVisible()
      const referenceRow = panel.getByRole('button').filter({ hasText: referenceName })
      await expect(referenceRow).toBeVisible()
      await attachScreenshot('MP-27 topic reference panel')
      await referenceRow.click()
      await expect(panel).toBeHidden()
      await expect(composer().locator('[data-composer-token-kind="reference"]')).toContainText(referenceName)
      await attachScreenshot('MP-27 inserted reference chip')
      await editor().fill('')
    })

    await test.step('Dragged input height can be restored and resets after an Electron restart', async () => {
      const handle = composer().getByRole('separator', { name: 'Resize input height', exact: true })
      await expect(handle).toBeVisible()
      const frame = () => composer().locator('[data-composer-editor-frame]')
      const originalHeight = (await frame().boundingBox())!.height
      const resize = async () => {
        const box = (await handle.boundingBox())!
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
        await page.mouse.down()
        await page.mouse.move(box.x + box.width / 2, box.y - 140, { steps: 14 })
        await page.mouse.up()
        await expect.poll(async () => (await frame().boundingBox())!.height).toBeGreaterThan(originalHeight + 100)
      }
      await resize()
      const restore = composer().getByRole('button', { name: 'Restore', exact: true })
      await restore.focus()
      await restore.click()
      await expect.poll(async () => (await frame().boundingBox())!.height).toBeCloseTo(originalHeight, 0)
      await resize()
      await attachScreenshot('MP-27 resized input before restart')
      page = await app.restart()
      watchErrors(page)
      await openRegressionSessionInSidebar(page, {
        agentName: assistantName,
        sessionId: session.id,
        sessionName: topicName
      })
      await expect(editor()).toBeEditable()
      await attachScreenshot('MP-27 input height after restart')
      await expect
        .poll(async () => (await frame().boundingBox())!.height, {
          message: 'Temporary input height must reset to the default after restart',
          timeout: 5000
        })
        .toBeCloseTo(originalHeight, 0)
    })
  } finally {
    expect
      .soft(errors, 'Input interactions must not produce renderer console errors or uncaught exceptions')
      .toEqual([])
    await server.close()
    if (assistantId) await deleteRegressionAgentPermanently(page, assistantId)
    await page.evaluate(
      async ({ providerId, preferences }) => {
        await window.api.preference.setMultiple({
          'topic.naming.enabled': preferences.namingEnabled,
          'menu.presentation_mode': preferences.menuMode,
          'chat.input.send_message_shortcut': preferences.sendShortcut
        })
        await window.api.dataApi.request({
          id: `${providerId}-delete`,
          method: 'DELETE',
          path: `/providers/${providerId}`
        })
      },
      { providerId, preferences }
    )
  }
})

test(...caseDefinition('MP-28'), async ({ app, mainWindow }, testInfo) => {
  await messageOperations(app, mainWindow, testInfo)
})

test(...caseDefinition('MP-30'), async ({ app, mainWindow }, testInfo) => {
  test.setTimeout(180_000)
  await manageChatContext(app, mainWindow, testInfo)
})

test(...caseDefinition('MP-31'), async ({ app, mainWindow }, testInfo) => {
  test.setTimeout(6 * 60_000)
  await documentAttachments(app, mainWindow, testInfo)
})

test(...caseDefinition('MP-32'), async ({ app, mainWindow }, testInfo) => {
  await imageAttachments(app, mainWindow, testInfo)
})

test(...caseDefinition('MP-33'), async ({ app, mainWindow }, testInfo) => {
  test.setTimeout(3 * 60_000)
  await dragDropPasteAttachments(app, mainWindow, testInfo)
})

test(...caseDefinition('MP-35'), async ({ app, mainWindow }, testInfo) => {
  test.setTimeout(420_000)
  await searchAndFetch(app, mainWindow, testInfo)
})

test(...caseDefinition('MP-36'), async ({ app, mainWindow }, testInfo) => {
  test.setTimeout(5 * 60_000)
  await mcpPromptsAndResources(app, mainWindow, testInfo)
})

test(...caseDefinition('MP-37'), async ({ app, mainWindow }, testInfo) => {
  await chatImageGeneration(app, mainWindow, testInfo)
})

test(...caseDefinition('MP-38'), async ({ app, mainWindow }, testInfo) => {
  test.setTimeout(180_000)
  await searchChatMessages(app, mainWindow, testInfo)
})

test(...caseDefinition('MP-39'), async ({ app, mainWindow }, testInfo) => {
  await messageTokenDetails(app, mainWindow, testInfo)
})

test(...caseDefinition('MP-40'), async ({ app, mainWindow }, testInfo) => {
  await codeBlockToolbar(app, mainWindow, testInfo)
})
