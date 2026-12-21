import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { expect, test } from './fixtures/electron.fixture'

test('persisted backup-provider failure opens the failed provider settings', async ({ mainWindow: page }, testInfo) => {
  await page.evaluate(async (policyVersion) => {
    await window.api.preference.setMultiple({
      'app.language': 'en-US',
      'app.onboarding.provider_setup.status': 'skipped',
      'app.privacy.policy_version': policyVersion
    })
  }, LATEST_PRIVACY_POLICY_VERSION)
  await page.reload()
  await page.waitForSelector('#root')

  const seeded = await page.evaluate(async () => {
    const primary = 'probe-primary'
    const backup = 'probe-backup'
    const primaryModel = 'probe-primary-model'
    const backupModel = 'probe-backup-model'
    const request = async (method: string, path: string, body?: unknown) => {
      const response = await window.api.dataApi.request({
        id: crypto.randomUUID(),
        method: method as 'GET' | 'POST' | 'PATCH',
        path,
        ...(body === undefined ? {} : { body })
      })
      if (response.error) throw new Error(`${method} ${path}: ${response.error.message}`)
      return response.data
    }
    for (const [providerId, modelId] of [
      [primary, primaryModel],
      [backup, backupModel]
    ] as const) {
      await request('POST', '/providers', {
        providerId,
        name: providerId,
        defaultChatEndpoint: 'openai-chat-completions',
        endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://example.invalid/v1' } },
        apiKeys: [{ id: 'mock-key', key: 'mock-key', isEnabled: true }]
      })
      await request('PATCH', `/providers/${providerId}`, { isEnabled: true })
      await request('POST', '/models', [
        {
          providerId,
          modelId,
          name: modelId,
          capabilities: [],
          endpointTypes: ['openai-chat-completions']
        }
      ])
    }
    const assistant = (await request('POST', '/assistants', {
      name: 'Probe assistant',
      modelId: `${primary}::${primaryModel}`
    })) as { id: string }
    const topic = (await request('POST', '/topics', {
      name: 'Fallback provider failure route probe',
      assistantId: assistant.id
    })) as { id: string }
    await request('POST', `/topics/${topic.id}/messages`, {
      role: 'user',
      status: 'success',
      data: { parts: [{ type: 'text', text: 'Trigger a backup provider failure' }] }
    })
    const detail = '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set'
    await request('POST', `/topics/${topic.id}/messages`, {
      role: 'assistant',
      status: 'error',
      modelId: `${primary}::${primaryModel}`,
      messageSnapshot: {
        id: assistant.id,
        name: 'Probe assistant',
        model: { id: primaryModel, name: primaryModel, provider: primary }
      },
      data: {
        parts: [
          {
            type: 'data-error',
            data: {
              name: 'AI_APICallError',
              message: detail,
              statusCode: 400,
              responseBody: JSON.stringify({ error: { message: detail } }),
              providerId: backup,
              modelId: backupModel,
              executionFailure: { failure: { context: { providerId: backup, modelId: backupModel } } }
            }
          }
        ]
      }
    })
    return { backup, topicId: topic.id }
  })

  await page.reload()
  await page.waitForSelector('#root')
  await page.evaluate(
    (topicId) => window.api.ipcApi.request('navigation.open_route_in_main', { path: `/app/chat?topicId=${topicId}` }),
    seeded.topicId
  )
  const settings = page.getByRole('button', { name: 'Go to Settings' }).first()
  await expect(settings).toBeVisible({ timeout: 30000 })
  const errorCardScreenshot = testInfo.outputPath('fallback-provider-error-card.png')
  await page.screenshot({ path: errorCardScreenshot })
  await testInfo.attach('fallback-provider-error-card', { path: errorCardScreenshot, contentType: 'image/png' })

  const [route] = await Promise.all([
    page.evaluate(
      () =>
        new Promise<string>((resolve) => {
          window.addEventListener(
            'cherry:open-main-route',
            (event) => resolve((event as CustomEvent<{ path: string }>).detail.path),
            { once: true }
          )
        })
    ),
    settings.click()
  ])
  expect(route).toBe(`/settings/provider?id=${seeded.backup}`)
  await expect(page.getByRole('heading', { name: seeded.backup, exact: true })).toBeVisible({
    timeout: 15000
  })
  const settingsScreenshot = testInfo.outputPath('fallback-provider-settings.png')
  await page.screenshot({ path: settingsScreenshot })
  await testInfo.attach('fallback-provider-settings', { path: settingsScreenshot, contentType: 'image/png' })
})
