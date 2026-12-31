import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'

import enUS from '../../../src/renderer/i18n/locales/en-us.json'
import type { AgentSessionMessageEntity } from '../../../src/shared/data/api/schemas/agentSessionMessages'
import type { UnifiedPreferenceType } from '../../../src/shared/data/preference/preferenceTypes'
import { createUniqueModelId } from '../../../src/shared/data/types/model'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { expect, test } from './fixtures/electron.fixture'

const lengthProbe = {
  marker: 'ISSUE_26400_LENGTH_PROBE',
  reply: 'Partial reply from the output limit probe. This text must survive.',
  finishReason: 'length',
  artifact: 'output-limit-chat'
} as const
const stopProbe = {
  marker: 'ISSUE_26400_STOP_PROBE',
  reply: 'Complete reply from the stop control.',
  finishReason: 'stop',
  artifact: 'output-limit-stop-control'
} as const

test.setTimeout(150_000)
test.use({ trace: 'off' })

test('chat retains partial output and reports a length limit while stop succeeds', async ({
  mainWindow: page
}, testInfo) => {
  const profile = process.env.CS_DEV_PROFILE_ROOT
  expect(profile, 'Run with an isolated CS_DEV_PROFILE_ROOT').toBeTruthy()
  expect(path.isAbsolute(profile!), 'The isolated profile root must be absolute').toBe(true)
  const evidenceDir = process.env.ISSUE_26400_EVIDENCE_DIR
  if (evidenceDir && !path.isAbsolute(evidenceDir)) {
    throw new Error('ISSUE_26400_EVIDENCE_DIR must be an absolute path')
  }

  const attach = async (filename: string, contentType: string) => {
    const output = testInfo.outputPath(filename)
    if (evidenceDir) {
      await mkdir(evidenceDir, { recursive: true })
      await copyFile(output, path.join(evidenceDir, filename))
    }
    await testInfo.attach(filename, { path: output, contentType })
  }
  const requests: string[] = []
  const server = createServer(async (request, response) => {
    let status = 200
    let body: unknown
    if (request.method === 'GET' && request.url === '/v1/models') {
      body = { object: 'list', data: [{ id: 'mock-chat', object: 'model', created: 0, owned_by: 'mock' }] }
    } else if (request.method === 'POST' && request.url === '/v1/chat/completions') {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))

      const input = JSON.parse(Buffer.concat(chunks).toString()) as {
        model: string
        stream?: boolean
        messages?: unknown[]
      }
      const probe = [lengthProbe, stopProbe].find(({ marker }) =>
        input.messages?.some((message) => JSON.stringify(message).includes(marker))
      )
      if (input.stream && input.model === 'mock-chat' && probe) {
        requests.push(probe.marker)
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        const chunk = {
          id: `chatcmpl-${probe.finishReason}`,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: input.model
        }
        const send = (delta: { role?: string; content?: string }, finish_reason: string | null = null) => {
          const choices = [{ index: 0, delta, finish_reason }]
          response.write(`data: ${JSON.stringify({ ...chunk, choices })}\n\n`)
        }
        send({ role: 'assistant', content: '' })
        send({ content: probe.reply })
        send({}, probe.finishReason)
        response.end('data: [DONE]\n\n')
        return
      }
      body = {
        id: 'background-completion',
        object: 'chat.completion',
        created: 0,
        model: 'mock-chat',
        choices: [
          { index: 0, message: { role: 'assistant', content: 'Background request complete' }, finish_reason: 'stop' }
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
      }
    } else {
      status = 404
      body = { error: { message: 'Unknown mock endpoint' } }
    }
    response.writeHead(status, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(body))
  })
  let previous:
    | {
        language: UnifiedPreferenceType['app.language']
        onboarding: UnifiedPreferenceType['app.onboarding.provider_setup.status']
        naming: boolean
        privacy: UnifiedPreferenceType['app.privacy.policy_version']
      }
    | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Mock server did not bind a TCP port')
    previous = await page.evaluate(async () => ({
      language: await window.api.preference.get('app.language'),
      onboarding: await window.api.preference.get('app.onboarding.provider_setup.status'),
      naming: await window.api.preference.get('topic.naming.enabled'),
      privacy: await window.api.preference.get('app.privacy.policy_version')
    }))
    await page.evaluate(async (privacyVersion) => {
      await window.api.preference.setMultiple({
        'app.language': 'en-US',
        'app.onboarding.provider_setup.status': 'skipped',
        'topic.naming.enabled': false,
        'app.privacy.policy_version': privacyVersion
      })
    }, LATEST_PRIVACY_POLICY_VERSION)
    await page.reload()
    const later = page
      .getByRole('button', { name: /set up later|稍后设置/i })
      .filter({ visible: true })
      .first()
    const privacy = page.getByRole('button', { name: /accept and continue|同意并继续/i })
    const chatView = page.locator('[data-ui~="agent.view"]:visible')
    let lastOnboardingControl = 'none observed'
    for (let step = 0; step < 6; step++) {
      if (await chatView.isVisible()) break
      if (await privacy.isVisible()) {
        lastOnboardingControl = (await privacy.innerText()).trim()
        await privacy.click({ timeout: 5_000 })
      } else if (await later.isVisible()) {
        lastOnboardingControl = (await later.innerText()).trim()
        await later.click({ timeout: 5_000 })
      }
      if (await chatView.isVisible()) break
      await page.waitForTimeout(2_000)
    }
    if (!(await chatView.isVisible())) {
      const visibleControls = await page
        .getByRole('button')
        .or(page.getByRole('combobox'))
        .filter({ visible: true })
        .allTextContents()
      throw new Error(
        `Onboarding did not reach chat.view; visible controls: ${visibleControls.join(', ')}; last visible onboarding control: ${lastOnboardingControl}`
      )
    }
    const ensureChatView = async () => {
      const view = page.locator('[data-ui~="agent.view"]:visible')
      const chat = page.getByRole('button', { name: 'Chat', exact: true }).first()
      await expect(chat.or(privacy).filter({ visible: true }).first()).toBeVisible()
      if (await privacy.isVisible()) {
        await privacy.click()
        await expect(privacy).toBeHidden()
      }
      await chat.click()
      await expect(view).toBeVisible()
      return view
    }
    await ensureChatView()
    const suffix = `${Date.now()}`
    const providerId = `output-limit-${suffix}`
    const name = `Output limit ${suffix}`
    const statuses = await page.evaluate(
      async ({ providerId, baseUrl }) => {
        const created = await window.api.dataApi.request({
          id: `${providerId}-create`,
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'Output limit mock',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-key', isEnabled: true }]
          }
        })
        const enabled = await window.api.dataApi.request({
          id: `${providerId}-enable`,
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        })
        const models = await window.api.dataApi.request({
          id: `${providerId}-model`,
          method: 'POST',
          path: '/models',
          body: [{ providerId, modelId: 'mock-chat', endpointTypes: ['openai-chat-completions'] }]
        })
        return [created.status, enabled.status, models.status]
      },
      { providerId, baseUrl: `http://127.0.0.1:${address.port}/v1` }
    )
    expect.soft(statuses).toEqual([201, 200, 201])
    const created = await page.evaluate(
      ({ name, model }) =>
        window.api.dataApi.request({
          id: name,
          method: 'POST',
          path: '/agents',
          body: { name, model }
        }),
      { name, model: createUniqueModelId(providerId, 'mock-chat') }
    )
    expect.soft(created.status).toBe(201)
    await page.reload()
    const view = await ensureChatView()
    const row = view.locator('[data-ui~="chat.group-header"]:visible').filter({ hasText: name }).first()
    await expect(row).toBeVisible()

    const runTurn = async ({ marker, reply, artifact }: typeof lengthProbe | typeof stopProbe) => {
      await row.hover()
      await row.getByRole('button', { name: 'New Chat', exact: true }).click()
      await expect(view.locator('[data-ui~="chat.message"]:visible')).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Selected models', exact: true })).toContainText('mock-chat')
      const composer = view.locator('[data-ui~="chat.composer"]:visible')
      await expect(composer).toHaveCount(1)
      const editor = composer.locator('[data-ui~="part:composer-input"] [contenteditable="true"]').first()
      await expect(editor).toBeEditable()
      await editor.fill(marker)
      const send = composer.getByRole('button', { name: 'Send', exact: true })
      await expect(send).toHaveAttribute('aria-disabled', 'false')
      await send.click()

      await expect.poll(() => requests.includes(marker), { timeout: 30_000 }).toBe(true)
      const messages = view.locator('[data-ui~="chat.message"]:visible')
      await messages.filter({ hasText: marker }).first().waitFor()
      // An error-only reply must still yield evidence when the partial text is lost.
      const message = messages
        .filter({ hasText: reply })
        .or(messages.filter({ has: page.locator('.border-l-error-border') }))
        .last()
      await message.waitFor({ timeout: 30_000 })
      const messageId = await message.getAttribute('data-message-id')
      if (!messageId) throw new Error(`Missing assistant message ID for ${marker}`)
      const readMessage = () =>
        page.evaluate(async (id) => {
          const response = await window.api.dataApi.request({
            id: `read-${id}`,
            method: 'GET',
            path: `/agent-session-messages/${id}`
          })
          return response.data as AgentSessionMessageEntity | undefined
        }, messageId)
      // Capture even a missing or still-pending row before checking the outcome.
      const deadline = Date.now() + 10_000
      let saved = await readMessage()
      while ((!saved?.status || saved.status === 'pending') && Date.now() < deadline) {
        await page.waitForTimeout(200)
        saved = await readMessage()
      }
      const parts = saved?.data?.parts ?? []
      const text = parts
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('')
      const block = message.locator('.border-l-error-border')
      if (saved?.status === 'error') {
        await block
          .first()
          .waitFor({ timeout: 5_000 })
          .catch((error) => {
            if (error.name !== 'TimeoutError') throw error
          })
      }
      const observation = {
        marker,
        messageId,
        status: saved?.status ?? null,
        savedError: parts.find((part) => part.type === 'data-error')?.data ?? null,
        text,
        textRetained: text.includes(reply),
        replyVisible: await message.getByText(reply).first().isVisible(),
        errorBlockCount: await block.count(),
        errorText: await block.allInnerTexts(),
        limitVisible: await block.getByText(enUS['error.output_token_limit_reached']).first().isVisible()
      }
      await page.screenshot({ path: testInfo.outputPath(`${artifact}.png`) })
      await attach(`${artifact}.png`, 'image/png')
      await writeFile(testInfo.outputPath(`${artifact}.json`), JSON.stringify(observation, null, 2))
      await attach(`${artifact}.json`, 'application/json')
      return observation
    }

    const truncated = await runTurn(lengthProbe)
    const control = await runTurn(stopProbe)
    expect.soft(truncated.status).toBe('error')
    expect.soft(truncated.savedError).toMatchObject({ i18nKey: 'output_token_limit_reached', finishReason: 'length' })
    expect.soft(truncated.textRetained).toBe(true)
    expect.soft(truncated.replyVisible).toBe(true)
    expect.soft(truncated.limitVisible).toBe(true)
    expect.soft(control.status).toBe('success')
    expect.soft(control.errorBlockCount).toBe(0)
  } finally {
    try {
      if (previous)
        await page.evaluate(async (values) => {
          await window.api.preference.set('app.language', values.language)
          await window.api.preference.set('app.onboarding.provider_setup.status', values.onboarding)
          await window.api.preference.set('topic.naming.enabled', values.naming)
          await window.api.preference.set('app.privacy.policy_version', values.privacy)
        }, previous)
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
        server.closeAllConnections()
      })
    }
  }
})
