import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

import { createProfileEnvironment } from '../../../scripts/e2e/regression/lifecycle'
import { getRunPaths } from '../../../scripts/e2e/regression/paths'
import en from '../../../src/renderer/i18n/locales/en-us.json'
import type { TreeResponse } from '../../../src/shared/data/types/message'
import { createUniqueModelId } from '../../../src/shared/data/types/model'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { expect, test as base } from './fixtures/electron.fixture'
import { uiLocator } from './utils/uiLocator'

// Keep the replay profile with its artifacts, with a short socket path for macOS.
const test = base.extend({
  isolatedEnvironment: async ({}, use, info) => {
    const previous = process.env
    const env = createProfileEnvironment(getRunPaths(info.outputPath('runtime')), 'authenticated')
    process.env = {
      ...env,
      CS_DEV_PROFILE_ROOT: info.outputPath('profile'),
      MAC_CHROMIUM_TMPDIR: previous.MAC_CHROMIUM_TMPDIR ?? tmpdir()
    }
    try {
      await use()
    } finally {
      process.env = previous
    }
  }
})

test.use({ trace: 'off', video: 'off', screenshot: 'off' })
const model = 'gpt-6.3-astra'
const filename = 'recording.wav'
const original = 'Transcribe this recording.'
const suffix = ' Include timestamps.'
const draft = original + suffix
const warning = en['chat.input.unsupported_audio_file']

function wav(size: number) {
  const bytes = Buffer.alloc(size)
  bytes.write('RIFF')
  bytes.writeUInt32LE(size - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(16000, 24)
  bytes.writeUInt32LE(32000, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(size - 44, 40)
  return bytes
}

for (const { size, blocked, snapshot } of [
  { size: 40_320_044, blocked: true, snapshot: false },
  { size: 40_320_044, blocked: true, snapshot: true },
  { size: 1024, blocked: false, snapshot: false }
]) {
  test(`Astra ${blocked ? 'blocks' : 'resends'} a retained ${size} byte WAV ${snapshot ? 'with' : 'without'} a size snapshot`, async ({
    mainWindow: page
  }, info) => {
    const path = info.outputPath(filename)
    await writeFile(path, wav(size))
    const requests: string[] = []
    const inputs: { model: string; audio: boolean; edited: boolean }[] = []
    const server = createServer(async (req, res) => {
      requests.push(`${req.method} ${req.url}`)
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString())
      const input = JSON.stringify(body.input)
      inputs.push({ model: body.model, audio: input.includes('"input_audio"'), edited: input.includes(draft) })
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const response = {
        id: 'resp_test',
        created_at: 1,
        model,
        status: 'completed',
        output: [],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
      }
      const item = { type: 'message', id: 'msg_test', role: 'assistant', content: [] }
      for (const event of [
        { type: 'response.created', response: { ...response, status: 'in_progress' } },
        { type: 'response.output_item.added', output_index: 0, item },
        {
          type: 'response.output_text.delta',
          item_id: item.id,
          output_index: 0,
          content_index: 0,
          delta: 'No speech detected.'
        },
        { type: 'response.output_item.done', output_index: 0, item: { ...item, status: 'completed' } },
        { type: 'response.completed', response }
      ])
        res.write(`data: ${JSON.stringify(event)}\n\n`)
      res.end()
    })
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('No loopback port')
      const providerId = 'astra-smoke'
      const topicId = await page.evaluate(
        async ({ policy, baseUrl, providerId, model, modelId, original, url, filename, snapshot, size }) => {
          await window.api.preference.setMultiple({
            'app.language': 'en-US',
            'app.privacy.policy_version': policy,
            'app.onboarding.provider_setup.status': 'skipped',
            'topic.naming.enabled': false
          })
          async function seed(path: string, body: unknown, method: 'POST' | 'PATCH' = 'POST') {
            const result = await window.api.dataApi.request({ id: crypto.randomUUID(), method, path, body })
            if (result.error) throw new Error(path + ' ' + JSON.stringify(result.error))
            return result.data as { id: string }
          }
          const endpoint = 'openai-responses'
          await seed('/providers', {
            providerId,
            presetProviderId: 'aihubmix',
            name: 'AiHubMix',
            defaultChatEndpoint: endpoint,
            endpointConfigs: { [endpoint]: { baseUrl } },
            apiKeys: [{ id: 'local', key: 'local', isEnabled: true }]
          })
          await seed('/providers/' + providerId, { isEnabled: true }, 'PATCH')
          await seed('/models', [
            { providerId, modelId: model, inputModalities: ['text', 'audio'], endpointTypes: [endpoint] }
          ])
          const assistant = await seed('/assistants', { name: 'Audio review', modelId })
          const topic = await seed('/topics', { name: 'Astra recording', assistantId: assistant.id })
          const messages = '/topics/' + topic.id + '/messages'
          const token = {
            id: 'file:recording',
            kind: 'file',
            label: filename,
            index: 0,
            textOffset: 0,
            payload: { ext: '.wav', size }
          }
          const providerMetadata = snapshot ? { cherry: { composer: { version: 1, tokens: [token] } } } : undefined
          const user = await seed(messages, {
            role: 'user',
            status: 'success',
            data: {
              parts: [
                { type: 'text', text: original, providerMetadata },
                { type: 'file', filename, url, mediaType: 'audio/wav' }
              ]
            }
          })
          await seed(messages, {
            role: 'assistant',
            parentId: user.id,
            modelId,
            status: 'success',
            data: { parts: [{ type: 'text', text: 'The recording contains silence.' }] }
          })
          return topic.id
        },
        {
          policy: LATEST_PRIVACY_POLICY_VERSION,
          snapshot,
          size,
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          providerId,
          model,
          modelId: createUniqueModelId(providerId, model),
          original,
          url: pathToFileURL(path).href,
          filename
        }
      )
      await page.reload()
      await expect(uiLocator(page, 'app.shell').first()).toBeVisible()
      await page.evaluate(
        (id) => window.api.ipcApi.request('navigation.open_route_in_main', { path: '/app/chat?topicId=' + id }),
        topicId
      )
      await page.bringToFront()
      const tree = () =>
        page.evaluate(async (id) => {
          const result = await window.api.dataApi.request({
            id: crypto.randomUUID(),
            method: 'GET',
            path: '/topics/' + id + '/tree'
          })
          if (result.error) throw new Error(result.error.message)
          return result.data as TreeResponse
        }, topicId)
      const message = uiLocator(page, 'chat.message').filter({ hasText: original }).filter({ hasNotText: draft })
      await expect(message.getByRole('button', { name: filename, exact: true })).toBeVisible()
      await message.hover()
      await message.getByRole('button', { name: 'Edit', exact: true }).click()
      const composer = uiLocator(page, 'chat.composer').filter({ visible: true })
      const editor = composer.locator('[contenteditable="true"]').first()
      const editing = page.getByRole('button', { name: 'Cancel editing', exact: true })
      await expect(editing).toBeVisible()
      await expect(editor).toContainText(filename)
      await expect(editor).toContainText(original)
      // Replacing the entire contenteditable would also remove the inline WAV.
      await editor.press('End')
      await page.keyboard.insertText(suffix)
      await expect(editor).toContainText(suffix.trim())
      await expect(editor).toContainText(filename)
      const before = await tree()
      expect(requests).toHaveLength(0)
      await editor.press('Enter')
      const toast = page.locator('[aria-label="notifications"]').getByText(warning)
      const sent = uiLocator(page, 'chat.message').filter({ hasText: draft })
      await expect(toast.or(sent).first()).toBeVisible()
      if (await toast.isVisible()) await toast.hover()
      else {
        await expect(sent).toContainText(filename)
        await expect
          .poll(async () => {
            const t = await tree()
            return t.nodes.find(
              (n) => n.id === t.activeNodeId && n.role === 'assistant' && n.id !== before.activeNodeId
            )?.status
          })
          .toMatch(/^(success|error)$/)
      }

      const after = await tree()
      const screenshot = (await toast.isVisible()) ? 'after-29110-blocked.png' : 'before-29110-unblocked.png'
      if (blocked && !snapshot) {
        const output = info.outputPath(screenshot)
        await page.screenshot({ path: output, animations: 'disabled', scale: 'css' })
        await info.attach(screenshot, { path: output, contentType: 'image/png' })
      }
      const observation = {
        size,
        snapshot,
        inputs,
        before,
        after,
        requests,
        editing: await editing.isVisible(),
        editor: await editor.innerText(),
        ui: await page.locator('body').innerText()
      }
      const record = info.outputPath('observation.json')
      await writeFile(record, JSON.stringify(observation, null, 2))
      await info.attach('observation.json', { path: record, contentType: 'application/json' })
      if (blocked) {
        await expect(toast).toBeVisible()
        await expect(editing).toBeVisible()
        await expect(editor).toContainText(original)
        await expect(editor).toContainText(suffix.trim())
        await expect(editor).toContainText(filename)
        await expect(message).toBeVisible()
        expect(await tree()).toEqual(before)
        expect(requests).toHaveLength(0)
      } else {
        expect(requests).toEqual(['POST /v1/responses'])
        expect(inputs).toEqual([{ model, audio: true, edited: true }])
        await expect(editing).toBeHidden()
        await expect(sent).toContainText(filename)
        expect(after.siblingsGroups[0].nodes.map((node) => node.preview)).toEqual([original, draft])
        await expect(page.getByText('No speech detected.', { exact: true }).first()).toBeVisible()
        expect(after.activeNodeId).not.toBe(before.activeNodeId)
        await expect(toast).toBeHidden()
      }
    } finally {
      server.close()
      server.closeAllConnections()
    }
  })
}
