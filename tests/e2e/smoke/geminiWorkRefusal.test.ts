import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { release } from 'node:os'
import { join } from 'node:path'

import { AgentEntitySchema } from '../../../src/shared/data/api/schemas/agents'
import { AgentSessionMessageEntitySchema } from '../../../src/shared/data/api/schemas/agentSessionMessages'
import { AgentSessionEntitySchema } from '../../../src/shared/data/api/schemas/agentSessions'
import { createUniqueModelId } from '../../../src/shared/data/types/model'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { selectSidebarApp } from '../regression/navigation'
import { expect, test } from './fixtures/electron.fixture'
import baselineDeclarations from './fixtures/geminiWorkBaselineDeclarations.json'
import { uiLocator } from './utils/uiLocator'

const carbon = 'gemini-4-carbon'
const endpoint = 'google-generate-content'
const prompt = 'Read TASK.md and report its first line'
const marker = 'GEMINI_WORK_FIXTURE_OK'
const providerDetail =
  'upstream does not support this request (the upstream rejected the built-in tool call); adjust the request or start a new session and retry.'
const capabilityHeadline = 'This tool is not supported by the current model.'
const streamHeadline = 'Response interrupted, check network stability or retry'
const baselineCommitSha = '670e35086fd822cde1b54aa8f5f8f3e30cc12cb9'
const commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const baselineNames = new Set(baselineDeclarations.map((declaration) => declaration.name))
type GeminiTools = { functionDeclarations?: { name: string }[] }[]

const refusal = {
  error: {
    code: 400,
    message: providerDetail,
    status: 'INVALID_ARGUMENT',
    details: [
      {
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
        reason: 'refusal_guard',
        metadata: {
          reason: 'session',
          gemini_upstream_unsupported_category: 'acp_builtin_tool_denied',
          blocked_by: 'session',
          retryable: 'false'
        }
      }
    ]
  }
}
const nearMiss = {
  error: {
    ...refusal.error,
    details: [
      { ...refusal.error.details[0], metadata: {} },
      { ...refusal.error.details[0], reason: 'different_reason' }
    ]
  }
}

const cases = [
  { name: 'exact refusal', error: refusal, diagnose: true },
  {
    name: 'oversized refusal',
    error: {
      error: {
        ...refusal.error,
        details: [
          ...refusal.error.details,
          { '@type': 'type.googleapis.com/google.rpc.DebugInfo', detail: 'x'.repeat(4_000) }
        ]
      }
    },
    diagnose: true
  },
  { name: 'valid Gemini SSE' },
  { name: 'another Gemini model', error: refusal, model: 'gemini-4-argon' },
  { name: 'another Google-compatible provider', error: refusal, customProvider: true },
  { name: 'split ErrorInfo near miss', error: nearMiss },
  { name: 'mid-response reset', interrupted: true },
  { name: 'transient 503 then valid SSE', transient: true }
] as const

for (const scenario of cases) {
  test(`Gemini Work: ${scenario.name}`, async ({ electronApp, mainWindow: page }, testInfo) => {
    test.setTimeout(120_000)
    const model = 'model' in scenario ? scenario.model : carbon
    const providerId = 'customProvider' in scenario ? randomUUID() : 'gemini'
    const failure = 'error' in scenario ? scenario.error : undefined
    const transient = 'transient' in scenario
    const interrupted = 'interrupted' in scenario
    const failed = Boolean(failure) || interrupted
    const diagnosed = 'diagnose' in scenario
    const headline = failed ? (diagnosed ? capabilityHeadline : streamHeadline) : marker
    const agentName = 'Gemini fixture agent'
    const sessionName = 'Gemini fixture Work turn'
    const requests: { path: string; time: string; status: number; tools: GeminiTools; hasPrompt: boolean }[] = []

    const server = createServer(async (req, res) => {
      if (req.method !== 'POST' || !req.url?.includes(':streamGenerateContent')) {
        res.writeHead(404).end()
        return
      }
      let raw = ''
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw) as { tools?: GeminiTools; contents?: unknown }
      const status = failure ? 400 : transient && requests.length === 0 ? 503 : 200
      requests.push({
        path: req.url,
        time: new Date().toISOString(),
        status,
        tools: body.tools ?? [],
        hasPrompt: JSON.stringify(body.contents ?? []).includes(prompt)
      })
      if (status !== 200) {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify(failure ?? { error: { code: 503, message: 'Fixture unavailable', status: 'UNAVAILABLE' } })
        )
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (interrupted) {
        const partial = {
          candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Partial Gemini reply' }] } }]
        }
        const socket = res.socket
        res.write(`data: ${JSON.stringify(partial)}\n\n`, () => {
          // Let the client consume the first event before resetting the connection.
          setTimeout(() => socket?.resetAndDestroy(), 250)
        })
        return
      }
      const response = {
        candidates: [{ index: 0, content: { role: 'model', parts: [{ text: marker }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }
      }
      res.end(`data: ${JSON.stringify(response)}\n\n`)
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Gemini fixture has no port')
    try {
      await page.evaluate(async (version) => {
        await window.api.preference.set('app.privacy.policy_version', version)
        await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
        await window.api.preference.set('app.language', 'en-US')
        await window.api.preference.set('topic.naming.enabled', false)
      }, LATEST_PRIVACY_POLICY_VERSION)
      await page.reload()
      await selectSidebarApp(page, 'Chat')
      const configured = await page.evaluate(
        async ({ providerId, endpoint, baseUrl, model }) => {
          const { request } = window.api.dataApi
          const path = `/providers/${providerId}`
          const endpointConfigs = { [endpoint]: { baseUrl } }
          if (providerId !== 'gemini') {
            const created = await request({
              id: 'gemini-provider',
              method: 'POST',
              path: '/providers',
              body: { providerId, name: 'Custom Gemini fixture', defaultChatEndpoint: endpoint, endpointConfigs }
            })
            if (created.status !== 201) return created
          }
          const enabled = await request({
            id: 'gemini-enable',
            method: 'PATCH',
            path,
            body: { endpointConfigs, isEnabled: true }
          })
          if (enabled.status !== 200) return enabled
          const key = await request({
            id: 'gemini-key',
            method: 'POST',
            path: `${path}/api-keys`,
            body: { key: 'gemini-fixture-key' }
          })
          if (key.status !== 201) return key
          const existing = await request({
            id: 'gemini-existing-model',
            method: 'GET',
            path: `/models/${providerId}::${model}`
          })
          if (existing.status !== 404) return existing
          return request({
            id: 'gemini-model',
            method: 'POST',
            path: '/models',
            body: [{ providerId, modelId: model, endpointTypes: [endpoint], capabilities: ['function-call'] }]
          })
        },
        { providerId, endpoint, baseUrl: `http://127.0.0.1:${address.port}`, model }
      )
      expect([200, 201], 'configure the effective Gemini route').toContain(configured.status)

      const created = await page.evaluate(
        ({ name, model }) =>
          window.api.ipcApi.request('ai.agent.create', {
            type: 'pi-durable',
            name,
            model,
            // Pin the toolset across platforms: `win32` additionally registers a
            // `powershell` tool, which would otherwise make the request shape
            // differ per platform.
            disabledTools: ['powershell']
          }),
        { name: agentName, model: createUniqueModelId(providerId, model) }
      )
      expect(created).toMatchObject({ ok: true })
      const agent = AgentEntitySchema.parse((created as { data: unknown }).data)
      const sessionResponse = await page.evaluate(
        ({ agentId, name }) =>
          window.api.dataApi.request({
            id: 'gemini-session',
            method: 'POST',
            path: '/agent-sessions',
            body: { agentId, name, workspace: { type: 'system' } }
          }),
        { agentId: agent.id, name: sessionName }
      )
      expect(sessionResponse.status).toBe(201)
      const session = AgentSessionEntitySchema.parse(sessionResponse.data)
      await mkdir(session.workspace.path, { recursive: true })
      await writeFile(join(session.workspace.path, 'TASK.md'), `${marker}\n`)

      const view = uiLocator(page, 'agent.view').filter({ visible: true }).first()
      const openConversation = async () => {
        await page.reload()
        await selectSidebarApp(page, 'Chat')
        await selectSidebarApp(page, 'Work')
        await expect(view).toBeVisible()
        const header = view.getByText(agentName, { exact: true }).first()
        await header.click()
        const conversation = view.getByText(sessionName, { exact: true }).first()
        if (!(await conversation.isVisible())) {
          await header.hover()
          await view
            .getByRole('button', { name: agentName, exact: true })
            .first()
            .locator('..')
            .getByRole('button', { name: 'Expand', exact: true })
            .click()
        }
        await conversation.click()
      }
      await openConversation()
      const composer = uiLocator(view, 'chat.composer').filter({ visible: true }).first()
      await composer.locator('[contenteditable="true"]').first().fill(prompt)
      await view.getByRole('button', { name: 'Send', exact: true }).click()

      const getMessages = async () => {
        const response = await page.evaluate(
          (id) =>
            window.api.dataApi.request({
              id: 'gemini-messages',
              method: 'GET',
              path: `/agent-sessions/${id}/messages`
            }),
          session.id
        )
        expect(response.status).toBe(200)
        return (response.data as { items: unknown[] }).items.map((item) => AgentSessionMessageEntitySchema.parse(item))
      }
      const terminalStatus = failed ? 'error' : 'success'
      await expect
        .poll(async () => (await getMessages()).find((message) => message.role === 'assistant')?.status, {
          timeout: 30_000
        })
        .toBe(terminalStatus)
      await expect(view.getByRole('button', { name: 'Send', exact: true })).toBeVisible()
      const messages = await getMessages()
      const inputs = messages.filter((message) => message.role === 'user')
      expect(inputs).toHaveLength(1)
      const reply = messages.find((message) => message.role === 'assistant')
      const observed = view.getByText(
        failed ? /response interrupted|provider request failed|this tool is not supported/i : marker
      )
      await expect(observed.first()).toBeVisible()
      const observedHeadline = await observed.allTextContents()
      const logDir = await electronApp.evaluate(({ app }) => app.getPath('logs'))
      const logs = await Promise.all(
        (await readdir(logDir))
          .filter((file) => /^app\.\d{4}-\d{2}-\d{2}\.log(?:\.\d+)?$/.test(file))
          .map((file) => readFile(join(logDir, file), 'utf8'))
      )
      const retryLogs = logs
        .flatMap((log) => log.split('\n'))
        .filter((line) => line.includes('"module":"ModelRetry"') && line.includes('"message":"retrying model call'))
        .map((line) => JSON.parse(line))
      const capture = {
        platform: `${process.platform} ${process.arch} ${release()}`,
        commitSha,
        baselineCommitSha,
        providerId,
        model,
        endpoint,
        inputId: inputs[0].id,
        replyId: reply?.id,
        persistedStatus: reply?.status,
        observedHeadline,
        expectedHeadline: headline,
        postCount: requests.length,
        requests,
        retryLogs
      }
      console.log(
        `[Gemini Work] ${scenario.name} input=${capture.inputId} POSTs=${capture.postCount} status=${capture.persistedStatus} headlines=${JSON.stringify(observedHeadline)} retryLogs=${JSON.stringify(retryLogs)}`
      )
      await testInfo.attach('work-request-capture', {
        body: JSON.stringify(capture, null, 2),
        contentType: 'application/json'
      })
      const shot = testInfo.outputPath('settled-work-turn.png')
      await page.screenshot({ path: shot })
      await testInfo.attach('settled-work-turn', { path: shot, contentType: 'image/png' })

      expect(requests.length).toBeGreaterThan(0)
      if (!interrupted) {
        expect(requests.map(({ status }) => status)).toEqual(failure ? [400] : transient ? [503, 200] : [200])
      }
      for (const request of requests) {
        expect(request.path.split('?')[0]).toBe(`/v1beta/models/${model}:streamGenerateContent`)
        expect(request.hasPrompt).toBe(true)
      }
      // The fixture was captured on macOS, and Windows adds powershell.
      const declared = requests[0].tools.flatMap((tool) => tool.functionDeclarations ?? [])
      expect(declared.filter((declaration) => baselineNames.has(declaration.name))).toEqual(baselineDeclarations)
      if (transient) {
        expect(requests[1].tools).toEqual(requests[0].tools)
        expect(retryLogs).toContainEqual(
          expect.objectContaining({ attempt: 2, reason: expect.stringContaining('503') })
        )
      }
      await expect(view.getByText(headline, { exact: true })).toBeVisible()
      if (failed && !diagnosed) {
        await expect(view.getByText(capabilityHeadline, { exact: true })).toHaveCount(0)
      }
      const errorPart = reply?.data.parts?.find((part) => part.type === 'data-error')
      if (interrupted) {
        await expect(
          view.getByText('Partial Gemini reply', { exact: true }).filter({ visible: true }).first()
        ).toBeVisible()
        expect(errorPart?.data).toBeDefined()
        expect(errorPart?.data).not.toMatchObject({ reason: 'gemini_builtin_tool_unsupported' })
      }
      if (failure) {
        await expect(view.getByText(providerDetail, { exact: false }).first()).toBeVisible()
        if (diagnosed) {
          expect(errorPart?.data).toMatchObject({
            reason: 'gemini_builtin_tool_unsupported',
            statusCode: 400,
            isRetryable: false,
            message: providerDetail
          })
          await expect(view.getByText(streamHeadline, { exact: true })).toHaveCount(0)
          await openConversation()
          await expect(view.getByText(headline, { exact: true })).toBeVisible()
          await expect(view.getByText(providerDetail, { exact: false }).first()).toBeVisible()
          expect(requests).toHaveLength(1)
        }
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
}
