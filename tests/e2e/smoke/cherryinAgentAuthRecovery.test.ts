import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'

import type { TestInfo } from '@playwright/test'

import en from '../../../src/renderer/i18n/locales/en-us.json'
import { AgentEntitySchema } from '../../../src/shared/data/api/schemas/agents'
import type { DataRequest } from '../../../src/shared/data/api/types'
import { createUniqueModelId, type Model } from '../../../src/shared/data/types/model'
import type { ApiKeyEntry, Provider } from '../../../src/shared/data/types/provider'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { selectChatModel, sendChatMarker } from '../regression/helpers/chat'
import { selectSidebarApp } from '../regression/helpers/navigation'
import { type ElectronFixtures, expect, test } from './fixtures/electron.fixture'
import { uiLocator } from './utils/uiLocator'

const providerId = 'cherryin'
const modelId = 'agent/deepseek-v4-flash'
const endpoint = 'anthropic-messages'
const managedKey = 'managed-oauth-key'
const freshKey = 'fresh-oauth-key'
const unauthorizedBody =
  '{"error":{"code":"","message":"invalid token (request id: <redacted>)","type":"new_api_error"},"type":"error"}'

test.use({ trace: 'off' })

test('Work offers CherryIN re-authorization when the managed key receives a 401', async ({
  electronApp,
  mainWindow
}, testInfo) => {
  await verifyCherryInRecovery('Work', { electronApp, mainWindow }, testInfo)
})

test('Chat offers CherryIN re-authorization when the managed key receives a 401', async ({
  electronApp,
  mainWindow
}, testInfo) => {
  await verifyCherryInRecovery('Chat', { electronApp, mainWindow }, testInfo)
})

async function verifyCherryInRecovery(
  mode: 'Chat' | 'Work',
  { electronApp, mainWindow: page }: ElectronFixtures,
  testInfo: TestInfo
) {
  testInfo.setTimeout(120_000)
  expect(process.env.CS_DEV_PROFILE_ROOT, 'Run with an isolated CS_DEV_PROFILE_ROOT').toBeTruthy()

  const requests: {
    method?: string
    url?: string
    body: string
    usedManagedKey: boolean
    usedFreshKey: boolean
    status: number
  }[] = []
  let recoveredTurns = 0
  const suffix = randomUUID()
  const gateway = createServer((request, response) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => {
      body += chunk
    })
    request.on('end', () => {
      const usedFreshKey = request.headers['x-api-key'] === freshKey
      const recovered = request.method === 'POST' && request.url?.split('?')[0] === '/v1/messages' && usedFreshKey
      requests.push({
        method: request.method,
        url: request.url,
        body,
        usedManagedKey: request.headers['x-api-key'] === managedKey,
        usedFreshKey,
        status: recovered ? 200 : 401
      })
      if (!recovered) {
        response.writeHead(401, { 'Content-Type': 'application/json' }).end(unauthorizedBody)
        return
      }

      recoveredTurns++
      const payload = JSON.parse(body) as { model: string; stream?: boolean }
      const replyText = `Recovered CherryIN reply ${recoveredTurns} (${suffix})`
      const message = {
        id: `msg_${randomUUID()}`,
        type: 'message',
        role: 'assistant',
        model: payload.model,
        content: [{ type: 'text', text: replyText }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 10 }
      }
      if (!payload.stream) {
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(message))
        return
      }

      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const event = (type: string, data: object) =>
        response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
      event('message_start', { message: { ...message, content: [], stop_reason: null } })
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: replyText } })
      event('content_block_stop', { index: 0 })
      event('message_delta', {
        delta: { stop_reason: message.stop_reason, stop_sequence: null },
        usage: { output_tokens: 10 }
      })
      event('message_stop', {})
      response.end()
    })
  })
  const request = (input: Omit<DataRequest<unknown>, 'id'>) =>
    page.evaluate((payload) => window.api.dataApi.request(payload), { id: randomUUID(), ...input })
  const cleanups: (() => Promise<void>)[] = []
  const providerPath = `/providers/${providerId}`
  const keysPath = `${providerPath}/api-keys`
  const uniqueModelId = createUniqueModelId(providerId, modelId)
  const modelPath = `/models/${uniqueModelId}`
  const agentName = `CherryIN auth agent ${suffix}`
  const sessionName = `CherryIN auth session ${suffix}`
  const prompt = `Reply briefly to this CherryIN auth smoke message ${suffix}.`

  try {
    await electronApp.evaluate(
      ({ shell, net }, { staleKey, nextKey }) => {
        const originalOpenExternal = shell.openExternal.bind(shell)
        const originalNetFetch = net.fetch.bind(net)
        const host = globalThis as Record<string, unknown>
        host.__cherryInAuthSmokeRestore = () => {
          shell.openExternal = originalOpenExternal
          net.fetch = originalNetFetch
        }
        shell.openExternal = async (url, options) => {
          if (url.startsWith('https://open.cherryin.ai/oauth2/auth')) {
            const auth = new URL(url)
            const redirectUri = auth.searchParams.get('redirect_uri')
            const state = auth.searchParams.get('state')
            if (!redirectUri || !state) throw new Error(`Missing OAuth callback parameters: ${url}`)
            const callback = new URL(redirectUri)
            callback.searchParams.set('code', 'smoke-oauth-code')
            callback.searchParams.set('state', state)
            const callbackResponse = await fetch(callback.toString())
            if (!callbackResponse.ok) throw new Error(`OAuth loopback callback failed: ${callbackResponse.status}`)
            return
          }
          return originalOpenExternal(url, options)
        }
        net.fetch = async (input, init) => {
          const target = typeof input === 'string' ? input : input.url
          if (target === 'https://open.cherryin.ai/oauth2/token') {
            return new Response(
              JSON.stringify({ access_token: 'smoke-oauth-access-token', token_type: 'Bearer', expires_in: 3600 }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            )
          }
          if (target === 'https://open.cherryin.ai/api/v1/oauth/tokens') {
            return new Response(JSON.stringify({ success: true, data: [{ key: staleKey }, { key: nextKey }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            })
          }
          if (target === 'https://open.cherryin.ai/oauth2/revoke') {
            return new Response(null, { status: 200 })
          }
          return originalNetFetch(input, init)
        }
      },
      { staleKey: managedKey, nextKey: freshKey }
    )
    cleanups.push(async () => {
      await electronApp.evaluate(() => {
        const host = globalThis as Record<string, unknown>
        const restore = host.__cherryInAuthSmokeRestore as (() => void) | undefined
        restore?.()
        delete host.__cherryInAuthSmokeRestore
      })
    })

    gateway.listen(0, '127.0.0.1')
    await once(gateway, 'listening')
    const address = gateway.address()
    if (!address || typeof address === 'string')
      throw new Error('Expected a TCP listener for the fake CherryIN gateway')

    const previousPreferences = await page.evaluate(async () => ({
      language: await window.api.preference.get('app.language'),
      onboarding: await window.api.preference.get('app.onboarding.provider_setup.status'),
      privacyPolicy: await window.api.preference.get('app.privacy.policy_version'),
      naming: await window.api.preference.get('topic.naming.enabled'),
      suggestions: await window.api.preference.get('agent.input.suggestions.enabled')
    }))
    cleanups.push(async () => {
      await page.evaluate(async ({ language, onboarding, privacyPolicy, naming, suggestions }) => {
        await window.api.preference.set('topic.naming.enabled', naming)
        await window.api.preference.set('agent.input.suggestions.enabled', suggestions)
        await window.api.preference.set('app.onboarding.provider_setup.status', onboarding)
        await window.api.preference.set('app.privacy.policy_version', privacyPolicy)
        await window.api.preference.set('app.language', language)
      }, previousPreferences)
    })
    await page.evaluate(async (policyVersion) => {
      await window.api.preference.set('app.language', 'en-US')
      await window.api.preference.set('app.privacy.policy_version', policyVersion)
      await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
      await window.api.preference.set('topic.naming.enabled', false)
      await window.api.preference.set('agent.input.suggestions.enabled', false)
    }, LATEST_PRIVACY_POLICY_VERSION)

    const apiKeys = [{ id: 'oauth-managed', key: managedKey, label: 'OAuth', isEnabled: true }]
    const endpointOverrides = {
      defaultChatEndpoint: endpoint,
      endpointConfigs: { [endpoint]: { baseUrl: `http://127.0.0.1:${address.port}` } }
    }
    const existingProvider = await request({ method: 'GET', path: providerPath })
    if (existingProvider.status === 404) {
      const created = await request({
        method: 'POST',
        path: '/providers',
        body: { providerId, name: 'CherryIN', ...endpointOverrides, apiKeys }
      })
      expect(created.status, 'Create the CherryIN provider').toBe(201)
      cleanups.push(async () => {
        expect((await request({ method: 'DELETE', path: providerPath })).status).toBe(204)
      })
    } else {
      expect(existingProvider.status, 'Read the seeded CherryIN provider').toBe(200)
      const { defaultChatEndpoint, endpointConfigs, isEnabled } = existingProvider.data as Provider
      const savedKeys = await request({ method: 'GET', path: keysPath })
      expect(savedKeys.status, 'Read the existing CherryIN key entries').toBe(200)
      cleanups.push(async () => {
        expect(
          (
            await request({
              method: 'PATCH',
              path: providerPath,
              body: { defaultChatEndpoint, endpointConfigs, isEnabled }
            })
          ).status
        ).toBe(200)
      })
      cleanups.push(async () => {
        const { keys } = savedKeys.data as { keys: ApiKeyEntry[] }
        expect((await request({ method: 'PUT', path: keysPath, body: { keys } })).status).toBe(200)
      })
      const replacedKeys = await request({ method: 'PUT', path: keysPath, body: { keys: apiKeys } })
      expect(replacedKeys.status, 'Install the managed OAuth key on the seeded provider').toBe(200)
    }
    const enabled = await request({
      method: 'PATCH',
      path: providerPath,
      body: { ...endpointOverrides, isEnabled: true }
    })
    expect(enabled.status, 'Enable CherryIN against the local gateway').toBe(200)

    const existingModel = await request({ method: 'GET', path: modelPath })
    if (existingModel.status === 404) {
      const created = await request({
        method: 'POST',
        path: '/models',
        body: [{ providerId, modelId, endpointTypes: [endpoint] }]
      })
      expect(created.status, 'Register the CherryIN agent model').toBe(201)
      cleanups.push(async () => {
        expect((await request({ method: 'DELETE', path: modelPath })).status).toBe(204)
      })
    } else {
      expect(existingModel.status, 'Read the CherryIN agent model').toBe(200)
      const { endpointTypes, isEnabled } = existingModel.data as Model
      cleanups.push(async () => {
        expect((await request({ method: 'PATCH', path: modelPath, body: { endpointTypes, isEnabled } })).status).toBe(
          200
        )
      })
      const updated = await request({
        method: 'PATCH',
        path: modelPath,
        body: { endpointTypes: [endpoint], isEnabled: true }
      })
      expect(updated.status, 'Enable the existing CherryIN agent model for Anthropic Messages').toBe(200)
    }

    const workMode = mode === 'Work'
    let view = page.locator('body')
    if (workMode) {
      const createdAgent = await page.evaluate(
        ({ name, model }) =>
          window.api.ipcApi.request('ai.agent.create', {
            type: 'pi-durable',
            name,
            model,
            instructions: 'Reply briefly without using tools.'
          }),
        { name: agentName, model: uniqueModelId }
      )
      expect(createdAgent).toMatchObject({ ok: true })
      const { id: agentId } = AgentEntitySchema.parse((createdAgent as { data: unknown }).data)
      cleanups.push(async () => {
        const deleted = await page.evaluate(
          (id) => window.api.ipcApi.request('ai.agent.delete_permanently', { agentId: id, deleteSessions: true }),
          agentId
        )
        expect(deleted).toMatchObject({ ok: true, data: { deleted: true } })
      })
      const session = await request({
        method: 'POST',
        path: '/agent-sessions',
        body: { agentId, name: sessionName, workspace: { type: 'system' } }
      })
      expect(session.status, 'Create a Work session for the seeded agent').toBe(201)

      await page.reload()
      await selectSidebarApp(page, 'Chat')
      await selectSidebarApp(page, 'Work')
      view = uiLocator(page, 'agent.view').filter({ visible: true }).first()
      const header = view.getByRole('button', { name: agentName, exact: true }).first()
      await header.click()
      const conversation = view.getByText(sessionName, { exact: true }).first()
      if (!(await conversation.isVisible())) {
        await header.hover()
        await header.locator('..').getByRole('button', { name: en['common.expand'], exact: true }).click()
      }
      await conversation.click()
    } else {
      await page.reload()
      await selectChatModel(page, modelId, providerId)
    }
    const composer = uiLocator(view, 'chat.composer').filter({ visible: true })
    await expect(composer).toHaveCount(1)
    await composer.locator('[data-ui~="part:composer-input"] [contenteditable="true"]').first().fill(prompt)
    await composer.getByRole('button', { name: 'Send', exact: true }).click()

    await expect
      .poll(
        () =>
          requests.some(({ method, url, body, usedManagedKey, status }) => {
            if (method !== 'POST' || url?.split('?')[0] !== '/v1/messages' || !usedManagedKey || status !== 401)
              return false
            const payload = JSON.parse(body) as { model?: string; messages?: { role: string; content: unknown }[] }
            return (
              payload.model === modelId &&
              payload.messages?.some(({ role, content }) => role === 'user' && JSON.stringify(content).includes(prompt))
            )
          }),
        {
          timeout: 30_000,
          message: `The ${mode} prompt must reach the loopback Anthropic endpoint with the managed key`
        }
      )
      .toBe(true)
    console.log(`Fake CherryIN gateway HTTP 401 body: ${unauthorizedBody}`)
    await testInfo.attach('cherryin-agent-auth-401-body.json', {
      body: unauthorizedBody,
      contentType: 'application/json'
    })

    const errorText = en['error.chat.cherryin_auth_failed']
    const reply = uiLocator(view, 'chat.message').filter({ has: page.getByText(errorText, { exact: true }) })
    await expect(reply.getByText(errorText, { exact: true })).toBeVisible({ timeout: 30_000 })
    const reauthorizeButton = reply.getByRole('button', { name: en['error.chat.cherryin_reauthorize'], exact: true })
    await expect(reauthorizeButton).toHaveCount(1)
    await expect(reauthorizeButton).toBeVisible()
    await expect(view.getByText(en['error.diagnosis.unknown'], { exact: true })).toHaveCount(0)

    await reply.scrollIntoViewIfNeeded()
    const clip = await reply.boundingBox()
    if (!clip) throw new Error(`The failing ${mode} reply has no screenshot bounds`)
    const path = testInfo.outputPath('cherryin-agent-auth-401.png')
    await page.screenshot({
      path,
      clip,
      animations: 'disabled',
      mask: [page.getByText(managedKey), page.locator('input, textarea, [contenteditable="true"]')]
    })
    await testInfo.attach('cherryin-agent-auth-401', { path, contentType: 'image/png' })

    const rejectedBeforeRecovery = requests.filter((entry) => entry.status === 401).length
    cleanups.push(async () => {
      await page.evaluate(() => window.api.ipcApi.request('cherryin.logout', { apiHost: 'https://open.cherryin.ai' }))
    })
    await reauthorizeButton.click()
    await expect(reauthorizeButton).toHaveCount(0, { timeout: 30_000 })

    const updatedKeys = await request({ method: 'GET', path: keysPath })
    expect(updatedKeys.status, 'Read persisted CherryIN keys after re-authorization').toBe(200)
    expect((updatedKeys.data as { keys: ApiKeyEntry[] }).keys).toEqual([
      expect.objectContaining({ key: freshKey, label: 'OAuth', isEnabled: true })
    ])

    const editor = composer.locator('[data-ui~="part:composer-input"] [contenteditable="true"]').first()
    const sendButton = composer.getByRole('button', { name: 'Send', exact: true })
    for (const turn of [1, 2] as const) {
      const followUp = `Follow-up ${turn} after CherryIN re-authorization ${suffix}.`
      const marker = `Recovered CherryIN reply ${turn} (${suffix})`
      if (workMode) {
        await expect(editor).toBeEditable({ timeout: 30_000 })
        await editor.fill(followUp)
        await sendButton.click()
        await expect(view.getByText(marker, { exact: true })).toBeVisible({ timeout: 30_000 })
      } else {
        await sendChatMarker(page, followUp, marker)
      }
    }

    const succeededRequests = requests.filter(
      ({ method, url, status }) => method === 'POST' && url?.split('?')[0] === '/v1/messages' && status === 200
    )
    expect(succeededRequests).toHaveLength(2)
    expect(succeededRequests.every(({ usedFreshKey, usedManagedKey }) => usedFreshKey && !usedManagedKey)).toBe(true)
    expect(requests.filter((entry) => entry.status === 401)).toHaveLength(rejectedBeforeRecovery)
    await expect(view.getByText(errorText, { exact: true })).toHaveCount(1)

    const recoveredReply = uiLocator(view, 'chat.message').filter({
      has: page.getByText(`Recovered CherryIN reply 2 (${suffix})`, { exact: true })
    })
    const recoveredPath = testInfo.outputPath('cherryin-agent-auth-recovered.png')
    await recoveredReply.screenshot({
      path: recoveredPath,
      animations: 'disabled',
      mask: [page.getByText(managedKey), page.getByText(freshKey)]
    })
    await testInfo.attach('cherryin-agent-auth-recovered', { path: recoveredPath, contentType: 'image/png' })
  } finally {
    const errors: unknown[] = []
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup()
      } catch (error) {
        errors.push(error)
      }
    }
    if (gateway.listening) {
      await new Promise<void>((resolve, reject) => {
        gateway.close((error) => (error ? reject(error) : resolve()))
        gateway.closeAllConnections()
      })
    }
    expect.soft(errors, 'Restore the smoke test state').toEqual([])
  }
}
