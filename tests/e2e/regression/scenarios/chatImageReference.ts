import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { AssistantSchema } from '@shared/data/types/assistant'
import { createUniqueModelId } from '@shared/data/types/model'
import { TopicSchema } from '@shared/data/types/topic'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { efficiencyImage } from '../fixtures/chatEfficiencyServer'
import { failResponse } from '../fixtures/responseError'
import { selectChatModel } from '../helpers/chat'
import { selectSidebarApp } from '../helpers/navigation'
import type { RegressionApp } from '../RegressionApp'

interface ContentPart {
  type: string
  text?: string
  image_url?: { url: string }
}

interface ChatRequest {
  model: string
  messages: Array<{ role: string; content: string | ContentPart[] | null }>
  tools?: Array<{ function: { name: string } }>
}

function lastUser(request: ChatRequest) {
  return request.messages.findLast(({ role }) => role === 'user')
}

function lastUserText(request: ChatRequest): string {
  const content = lastUser(request)?.content
  if (!content || typeof content === 'string') return content ?? ''
  return content.flatMap((part) => (typeof part.text === 'string' ? [part.text] : [])).join('\n')
}

/** Base64 payloads of the inline `image_url` parts on the last user turn: the references the provider received. */
function lastUserImagePayloads(request: ChatRequest): string[] {
  const content = lastUser(request)?.content
  if (!content || typeof content === 'string') return []
  return content.flatMap((part) => {
    const url = part.type === 'image_url' ? part.image_url?.url : undefined
    return url ? [url.slice(url.indexOf(',') + 1)] : []
  })
}

// HTTP fixtures replace only the external models; the composer reference entry, FileEntry persistence and request
// serialization stay production code.
export async function chatImageReference(app: RegressionApp, page: Page, testInfo: TestInfo) {
  const prompt = '一只橘猫在窗台上'
  const draft = 'MP181 draft stays in the composer'
  const followUp = 'MP181 edit with generated and local references'
  const withoutPaintingModel = 'MP181 reference without a painting model'
  const imageDone = 'MP181_IMAGE_DONE'
  const referenceDone = 'MP181_REFERENCE_DONE'
  const providerId = `mp181-${Date.now()}`
  const chatModelId = 'mp181-chat'
  const textModelId = 'mp181-text'
  const paintingModelId = 'dall-e-3'
  const paintingModel = createUniqueModelId(providerId, paintingModelId)
  const assistantName = app.resourceName('Image reference')
  const topicName = app.resourceName('Reference cat')
  const generatedImage = efficiencyImage.toString('base64')
  const chatRequests: ChatRequest[] = []
  const imageRequests: Record<string, unknown>[] = []
  let assistantId: string | undefined
  const server = createServer((req, res) => {
    const handle = async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString())
      if (req.url === '/v1/images/generations') {
        imageRequests.push(body)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ created: 1, data: [{ b64_json: generatedImage }] }))
        return
      }
      if (req.url !== '/v1/chat/completions') throw new Error(`Unexpected mock route: ${req.url}`)
      const request = body as ChatRequest
      chatRequests.push(request)
      const lastUserIndex = request.messages.findLastIndex(({ role }) => role === 'user')
      const toolAnswered = request.messages.slice(lastUserIndex + 1).some(({ role }) => role === 'tool')
      const tool = request.tools?.find((item) => /generate_image$/.test(item.function.name))
      // The first turn generates through the builtin tool; every later turn answers with a marker.
      const delta:
        | { content: string }
        | {
            tool_calls: Array<{
              index: number
              id: string
              type: 'function'
              function: { name: string; arguments: string }
            }>
          }
        | undefined = toolAnswered
        ? { content: imageDone }
        : imageRequests.length > 0
          ? { content: referenceDone }
          : tool
            ? {
                tool_calls: [
                  {
                    index: 0,
                    id: 'mp181-image',
                    type: 'function',
                    function: { name: tool.function.name, arguments: JSON.stringify({ prompt }) }
                  }
                ]
              }
            : undefined
      if (!delta) throw new Error('Generate image tool was not offered after enabling it')
      const chunk = (value: object, finish: string | null) => ({
        id: 'chatcmpl-mp181',
        object: 'chat.completion.chunk',
        created: 1,
        model: chatModelId,
        choices: [{ index: 0, delta: value, finish_reason: finish }]
      })
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify(chunk({ role: 'assistant', ...delta }, null))}\n\n`)
      res.end(`data: ${JSON.stringify(chunk({}, 'tool_calls' in delta ? 'tool_calls' : 'stop'))}\n\ndata: [DONE]\n\n`)
    }
    void handle().catch((error) => {
      if (!res.headersSent) res.setHeader('Content-Type', 'application/json')
      failResponse(res, JSON.stringify({ error: { message: String(error) } }))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('MP181 mock did not bind')
  const baseUrl = `http://127.0.0.1:${address.port}/v1`
  const preferences = await page.evaluate(async () => ({
    painting: await window.api.preference.get('feature.paintings.default_model_id'),
    naming: await window.api.preference.get('topic.naming.enabled'),
    pinned: await window.api.preference.get('chat.input.toolbar.pinned_tools')
  }))
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push(
    {
      type: 'data-source',
      description:
        'Loopback OpenAI chat/tool-call and image HTTP fixtures; real Electron composer, reference entry, FileEntry persistence and request serialization. Does not validate external model quality.'
    },
    {
      type: 'uncovered',
      description:
        'Over-limit branch: the chat composer has no reference-image cap (ChatComposer.tsx appends every reference to its files), and the "paintings.input_image_limit_exceeded" copy is raised only by the Paintings page (canonicalGenerate.ts). Repeat-add is asserted as a second attachment that reaches the provider.'
    }
  )
  try {
    const seeded = await page.evaluate(
      async ({ providerId, baseUrl, paintingModel }) => {
        const provider = await window.api.dataApi.request({
          id: 'mp181-provider',
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'MP181 HTTP fixture',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl }, 'openai-image-generation': { baseUrl } },
            apiKeys: [{ id: 'mock', key: 'mock', isEnabled: true }]
          }
        })
        const enabled = await window.api.dataApi.request({
          id: 'mp181-enable',
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        })
        const models = await window.api.dataApi.request({
          id: 'mp181-models',
          method: 'POST',
          path: '/models',
          body: [
            {
              providerId,
              modelId: 'mp181-chat',
              name: 'MP181 Vision',
              endpointTypes: ['openai-chat-completions'],
              capabilities: ['function-call'],
              inputModalities: ['text', 'image']
            },
            {
              providerId,
              modelId: 'mp181-text',
              name: 'MP181 Text Only',
              endpointTypes: ['openai-chat-completions'],
              capabilities: [],
              inputModalities: ['text']
            },
            {
              providerId,
              modelId: 'dall-e-3',
              endpointTypes: ['openai-image-generation'],
              capabilities: ['image-generation']
            }
          ]
        })
        await window.api.preference.setMultiple({
          'feature.paintings.default_model_id': paintingModel,
          'topic.naming.enabled': false,
          'chat.input.toolbar.pinned_tools': ['generate-image']
        })
        return [provider.status, enabled.status, models.status]
      },
      { providerId, baseUrl, paintingModel }
    )
    expect(seeded).toEqual([201, 200, 201])
    const assistant = await page.evaluate(
      ({ name, modelId }) =>
        window.api.dataApi.request({
          id: 'mp181-assistant',
          method: 'POST',
          path: '/assistants',
          body: { name, modelId }
        }),
      { name: assistantName, modelId: createUniqueModelId(providerId, chatModelId) }
    )
    expect(assistant.status).toBe(201)
    assistantId = AssistantSchema.parse(assistant.data).id
    const topic = await page.evaluate(
      ({ assistantId, name }) =>
        window.api.dataApi.request({
          id: 'mp181-topic',
          method: 'POST',
          path: '/topics',
          body: { assistantId, name }
        }),
      { assistantId, name: topicName }
    )
    expect(topic.status).toBe(201)
    TopicSchema.parse(topic.data)
    await page.reload()
    await selectSidebarApp(page, 'Chat')
    const chat = page.locator('[data-ui~="chat.view"]:visible')
    const group = chat.locator('[data-ui~="chat.group-header"]').filter({ hasText: assistantName }).first()
    await group.hover()
    const expand = group.getByRole('button', { name: 'Expand', exact: true })
    if (await expand.isVisible()) await expand.click()
    await chat.getByTestId('topic-list-row').filter({ hasText: topicName }).click()
    const selectedModels = page.getByRole('button', { name: 'Selected models', exact: true })
    await expect(selectedModels).toContainText('MP181 Vision')
    const composer = chat.locator('[data-ui~="chat.composer"]')
    const editor = composer.locator('[contenteditable="true"]').first()
    const tokens = composer.locator('[data-composer-token-kind="file"]')
    const messages = chat.locator('[data-ui~="chat.message"][data-message-id]:visible')
    const toggle = composer.getByRole('button', { name: 'Generate image', exact: true })
    await expect(toggle).toBeEnabled()
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-pressed', 'true')

    const send = async (text: string) => {
      const answered = messages.filter({ hasText: referenceDone })
      const before = await answered.count()
      await expect(editor).toBeEditable({ timeout: 5_000 })
      await editor.fill(text)
      await composer.getByRole('button', { name: 'Send', exact: true }).click()
      await expect(answered, 'A new assistant reply must arrive').toHaveCount(before + 1, { timeout: 60_000 })
      await expect(tokens, 'Sent references leave the composer').toHaveCount(0)
      const request = chatRequests.findLast(
        (candidate) => candidate.model === chatModelId && lastUserText(candidate).includes(text)
      )
      if (!request) throw new Error(`No ${chatModelId} request carried the composer text "${text}"`)
      expect(lastUserText(request)).toContain(text)
      return request
    }

    // 1. The model generates an image through the builtin tool.
    await editor.fill(prompt)
    await composer.getByRole('button', { name: 'Send', exact: true }).click()
    const generated = messages.filter({ hasText: imageDone })
    await expect(generated).toBeVisible({ timeout: 60_000 })
    expect(imageRequests).toHaveLength(1)
    expect(imageRequests[0]).toMatchObject({ model: paintingModelId, prompt })
    await expect(generated.getByText('Generated image', { exact: true })).toBeVisible()
    const image = generated.locator('img[src^="file:"]')
    await expect(image).toHaveCount(1)
    await expect
      .poll(() => image.evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth > 0))
      .toBe(true)
    const useAsReference = generated.getByRole('button', { name: 'Use as Reference', exact: true })
    await expect(useAsReference).toBeVisible()

    // 2. One click sends the generated image to the composer's reference area and keeps the typed draft.
    await editor.fill(draft)
    await image.hover()
    await useAsReference.click()
    await expect(tokens).toHaveCount(1)
    await expect(tokens.first()).toBeVisible()
    await expect(tokens.first()).toHaveText(/\.png$/)
    await expect(editor).toContainText(draft)
    await screenshot('MP-181 generated image added as a composer reference')

    // 3. A second click adds a second reference; the chat composer caps nothing. Both reach the provider.
    await useAsReference.click()
    await expect(tokens).toHaveCount(2)
    await expect(tokens).toHaveText([/\.png$/, /\.png$/])
    await expect(editor).toContainText(draft)
    const firstRequest = await send(draft)
    expect(firstRequest.model).toBe(chatModelId)
    expect(lastUserImagePayloads(firstRequest), 'Both reference attachments must reach the provider').toEqual([
      generatedImage,
      generatedImage
    ])
    await screenshot('MP-181 two generated references sent')

    // 4. A local image added next to the generated reference is carried by the same request.
    await expect(editor).toBeEditable({ timeout: 5_000 })
    await editor.fill(followUp)
    await useAsReference.click()
    await expect(tokens).toHaveCount(1)
    const png = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 900
      canvas.height = 500
      const context = canvas.getContext('2d')!
      context.fillStyle = 'white'
      context.fillRect(0, 0, 900, 500)
      context.fillStyle = 'red'
      context.fillRect(140, 220, 180, 180)
      return canvas.toDataURL('image/png').split(',')[1]
    })
    // Same synthetic paste transport as MP-32: real File objects through the production paste handler.
    await editor.evaluate((element, png) => {
      const bytes = Uint8Array.from(atob(png), (char) => char.charCodeAt(0))
      const clipboardData = new DataTransfer()
      clipboardData.items.add(new File([bytes], 'mp181-local.png', { type: 'image/png' }))
      element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
    }, png)
    await expect(tokens).toHaveCount(2)
    await expect(tokens).toHaveText([/\.png$/, 'mp181-local.png'])
    await screenshot('MP-181 generated and local references in the composer')
    const secondRequest = await send(followUp)
    expect(lastUserImagePayloads(secondRequest).sort(), 'Generated and local references must both be sent').toEqual(
      [generatedImage, png].sort()
    )

    // 5. Without a configured painting model the entry still works: the reference targets the chat model.
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-pressed', 'false')
    await page.evaluate(() => window.api.preference.set('feature.paintings.default_model_id', null))
    await expect(toggle).toBeDisabled()
    await expect(useAsReference).toBeVisible()
    await useAsReference.click()
    await expect(tokens).toHaveCount(1)
    await expect(tokens.first()).toHaveText(/\.png$/)
    await expect(editor).toBeEditable()
    await screenshot('MP-181 reference still added without a painting model')
    const thirdRequest = await send(withoutPaintingModel)
    expect(lastUserImagePayloads(thirdRequest), 'The reference still reaches the chat model').toEqual([generatedImage])
    await page.evaluate(
      (paintingModel) => window.api.preference.set('feature.paintings.default_model_id', paintingModel),
      paintingModel
    )
    await expect(toggle).toBeEnabled()

    // 6. A text-only model removes the entry while the generated image stays; switching back restores it.
    await selectChatModel(page, textModelId, providerId)
    await expect(selectedModels).toContainText('MP181 Text Only')
    await expect(generated.getByText('Generated image', { exact: true })).toBeVisible()
    await image.hover()
    await expect(useAsReference).toHaveCount(0)
    await screenshot('MP-181 reference entry hidden for a text-only model')
    await selectChatModel(page, chatModelId, providerId)
    await expect(selectedModels).toContainText('MP181 Vision')
    await expect(generated.getByText('Generated image', { exact: true })).toBeVisible()
    await expect(useAsReference).toBeVisible()
    expect(imageRequests, 'Reference handling must not trigger extra generations').toHaveLength(1)
    await testInfo.attach('MP-181 provider requests', {
      body: JSON.stringify(
        {
          imageRequests,
          chat: chatRequests.map((request) => ({
            model: request.model,
            lastUserText: lastUserText(request),
            lastUserImages: lastUserImagePayloads(request).length
          }))
        },
        null,
        2
      ),
      contentType: 'application/json'
    })
  } finally {
    await page.evaluate(
      async ({ preferences, assistantId, providerId }) => {
        await window.api.preference.setMultiple({
          'feature.paintings.default_model_id': preferences.painting,
          'topic.naming.enabled': preferences.naming,
          'chat.input.toolbar.pinned_tools': preferences.pinned
        })
        if (assistantId) {
          const permanentlyDeletedAssistant = (await window.api.ipcApi.request('trash.assistant.delete_permanently', {
            assistantId,
            deleteTopics: true
          })) as IpcResult<{ deleted: boolean }>
          if (!permanentlyDeletedAssistant.ok || !permanentlyDeletedAssistant.data.deleted)
            throw new Error('cleanup left the case assistant in the trash')
        }
        await window.api.dataApi.request({ id: 'mp181-delete', method: 'DELETE', path: `/providers/${providerId}` })
      },
      { preferences, assistantId, providerId }
    )
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
      server.closeAllConnections()
    })
  }
}
