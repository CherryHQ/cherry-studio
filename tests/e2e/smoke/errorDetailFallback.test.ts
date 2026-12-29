import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import enUS from '../../../src/renderer/i18n/locales/en-us.json'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { expect, test } from './fixtures/electron.fixture'

async function startProvider(providerId: string, modelId: string) {
  const requests: string[] = []
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`)
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({ object: 'list', data: [{ id: modelId, object: 'model', created: 0, owned_by: providerId }] })
      )
    } else {
      res.writeHead(req.method === 'HEAD' && req.url === '/v1' ? 200 : 404).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  return { server, requests, config: { providerId, modelId, baseUrl } }
}

test('Detail diagnoses only the fallback that rejected a tool call', async ({ mainWindow: page }, info) => {
  const primary = await startProvider('primary', 'original')
  const servers = [primary.server]
  try {
    const fallback = await startProvider('connectivity', 'wire-model')
    servers.push(fallback.server)
    // Replay the persisted end of the retry stream. Opening Detail still runs Doctor through IPC.
    const topicName = 'Fallback tool call'
    await page.evaluate(
      async ({ policy, providers, topicName }) => {
        await window.api.preference.setMultiple({
          'app.language': 'en-US',
          'app.privacy.policy_version': policy,
          'app.onboarding.provider_setup.status': 'skipped'
        })
        const seed = async (path: string, body: unknown, method: 'POST' | 'PATCH' = 'POST') => {
          const response = await window.api.dataApi.request({ id: crypto.randomUUID(), method, path, body })
          if (response.status !== (method === 'POST' ? 201 : 200))
            throw new Error(`Seed ${path}: ${JSON.stringify(response)}`)
          return response.data as { id: string }
        }
        for (const { providerId, modelId, baseUrl } of providers) {
          await seed('/providers', {
            providerId,
            name: providerId,
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: providerId, key: 'mock-key', isEnabled: true }]
          })
          await seed(`/providers/${providerId}`, { isEnabled: true }, 'PATCH')
          await seed('/models', [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }])
        }
        const topic = await seed('/topics', { name: topicName })
        const messages = `/topics/${topic.id}/messages`
        await seed(messages, {
          role: 'user',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'Read file' }] }
        })
        const error = {
          name: 'AI_APICallError',
          statusCode: 400,
          stack: null,
          message: '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set',
          providerId: 'connectivity',
          modelId: 'wire-model'
        }
        await seed(messages, {
          role: 'assistant',
          status: 'error',
          modelId: 'primary::original',
          data: { parts: [{ type: 'data-error', data: error }] }
        })
      },
      { policy: LATEST_PRIVACY_POLICY_VERSION, providers: [primary.config, fallback.config], topicName }
    )
    await page.reload()
    await page.getByRole('button', { name: 'Chat', exact: true }).first().click()
    await page.getByRole('button', { name: topicName }).first().click()
    const chat = page.locator('[data-ui~="chat.view"]:visible')
    await expect(chat.getByText(enUS['error.diagnosis.auto_tool_choice_unsupported'])).toBeVisible()
    await chat.getByText('Detail', { exact: true }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByText('Diagnostic result', { exact: true })).toBeVisible({ timeout: 30000 })
    await expect(dialog.getByRole('button', { name: /Selected model endpoint.*Passed/ })).toBeVisible()
    await expect(dialog.getByRole('button', { name: /Remote model availability.*Passed/ })).toBeVisible()
    const path = info.outputPath('diagnosis.png')
    await page.screenshot({ path, animations: 'disabled', scale: 'css' })
    await info.attach('diagnosis', { path, contentType: 'image/png' })
    const requests = info.outputPath('requests.json')
    await writeFile(
      requests,
      JSON.stringify(
        {
          primary: { baseUrl: primary.config.baseUrl, requests: primary.requests },
          fallback: { baseUrl: fallback.config.baseUrl, requests: fallback.requests },
          panel: await dialog.innerText()
        },
        null,
        2
      )
    )
    await info.attach('diagnostic requests', { path: requests, contentType: 'application/json' })
    await expect.soft(dialog.getByText('connectivity:wire-model', { exact: true })).toBeVisible()
    await expect.soft(dialog).not.toContainText('primary:original')
    expect.soft(primary.requests).toEqual([])
    expect(fallback.requests.sort()).toEqual(['GET /v1/models', 'HEAD /v1'])
  } finally {
    for (const server of servers) {
      server.close()
      server.closeAllConnections()
    }
  }
})
