import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import path, { resolve } from 'node:path'

import { query } from '@anthropic-ai/claude-agent-sdk'
import type { MessageCreateParams } from '@anthropic-ai/sdk/resources/messages'
import { type AimockServer, startAimockServer } from '@test-helpers/ai'
import { setupTestDatabase } from '@test-helpers/db'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import '@data/services/ProviderRegistryService'
import { AiService } from '@main/ai/AiService'
import { CHERRY_REASONING_EFFORT_HEADER } from '@main/ai/constants'
import { prepareClaudeBranch } from '@main/ai/runtime/claudeCode/claudeContext'
import { AiStreamManager } from '@main/ai/streamManager/AiStreamManager'
import type * as CustomFetch from '@main/ai/utils/customFetch'
import { BaseService } from '@main/core/lifecycle'
import { ENDPOINT_TYPE, type EndpointType, MODEL_CAPABILITY } from '@shared/data/types/model'

import { processClaudeAutoModeClassifierRequest } from '../claudeAutoModeClassifier'
import { processMessage } from '../proxyStream'

// Each case spawns the real bundled Claude Code CLI and runs one end-to-end Auto-mode turn.
vi.setConfig({ testTimeout: 90_000 })

const mocks = vi.hoisted(() => ({
  sessionId: 'aimock-auto-classifier-session',
  manager: undefined as AiStreamManager | undefined,
  ai: undefined as AiService | undefined,
  preferences: new Map<string, unknown>()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory, defaultServiceInstances } = await import('@test-mocks/main/application')
  const basePref = defaultServiceInstances.PreferenceService
  const overrides = {
    ...defaultServiceInstances,
    AiStreamManager: {
      streamPrompt: (input: Parameters<AiStreamManager['streamPrompt']>[0]) => mocks.manager!.streamPrompt(input),
      abort: (id: string) => mocks.manager!.abort(id, 'client disconnected')
    },
    AiService: {
      streamText: (input: Parameters<AiService['streamText']>[0]) => mocks.ai!.streamText(input)
    },
    ApiGatewayService: {
      isInternalRequest: () => true,
      getAgentSessionId: () => mocks.sessionId,
      getCredentialScope: () => undefined,
      resolveAgentSessionUsage: () => undefined
    },
    PreferenceService: {
      ...basePref,
      get: (key: string) => (mocks.preferences.has(key) ? mocks.preferences.get(key) : basePref.get(key as never))
    }
  }
  return mockApplicationFactory(overrides)
})

vi.mock('@main/ai/utils/customFetch', async (original) => ({
  ...(await original<typeof CustomFetch>()),
  customFetch: (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init)
}))

interface LocalGatewayHandle {
  readonly baseUrl: string
  readonly requests: Array<{ path: string; body: Record<string, unknown>; status: number }>
  close(): Promise<void>
}

async function startLocalAnthropicGateway(): Promise<LocalGatewayHandle> {
  const requests: LocalGatewayHandle['requests'] = []

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const rawBody = Buffer.concat(chunks).toString('utf8')
      const parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {}

      if (req.method === 'POST' && url.pathname === '/v1/messages/count_tokens') {
        requests.push({ path: url.pathname, body: parsedBody, status: 200 })
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ input_tokens: 128 }))
        return
      }

      if (req.method === 'POST' && url.pathname === '/v1/messages') {
        const headers = new Headers()
        for (const [key, value] of Object.entries(req.headers)) {
          if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value)
        }
        const abortController = new AbortController()
        req.on('aborted', () => abortController.abort())

        const config = {
          params: parsedBody as unknown as MessageCreateParams,
          inputFormat: 'anthropic' as const,
          outputFormat: 'anthropic' as const,
          signal: abortController.signal,
          requestHeaders: headers
        }

        let response: Response
        try {
          response = await (processClaudeAutoModeClassifierRequest(config) ?? processMessage(config))
        } catch (error) {
          const errObj = error as { status?: number; statusCode?: number; message?: string }
          const status = errObj?.status ?? errObj?.statusCode ?? 500
          requests.push({ path: url.pathname, body: parsedBody, status })
          res.writeHead(status, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              type: 'error',
              error: { type: 'api_error', message: errObj?.message ?? String(error) }
            })
          )
          return
        }

        requests.push({ path: url.pathname, body: parsedBody, status: response.status })
        const outHeaders: Record<string, string> = {}
        response.headers.forEach((value, key) => {
          if (key !== 'transfer-encoding') outHeaders[key] = value
        })
        res.writeHead(response.status, outHeaders)
        if (!response.body) {
          res.end()
          return
        }
        const reader = response.body.getReader()
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            res.write(value)
          }
        } finally {
          reader.releaseLock()
          res.end()
        }
        return
      }

      res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Not found' }))
    })().catch((error) => {
      if (!res.headersSent) res.writeHead(500).end(String(error))
      else res.destroy()
    })
  })

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP address for local gateway')

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.closeAllConnections()
        server.close((err) => (err ? rejectClose(err) : resolveClose()))
      })
  }
}

function hasToolResultMessage(messages: Array<{ role: string; content?: unknown }>): boolean {
  return messages.some((msg) => {
    if (msg.role === 'tool') return true
    if (Array.isArray(msg.content)) {
      return msg.content.some(
        (block) => typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'tool_result'
      )
    }
    return false
  })
}

describe('Claude Code auto-mode classifier end-to-end (@copilotkit/aimock + @anthropic-ai/claude-agent-sdk)', () => {
  const dbh = setupTestDatabase()
  let aimock: AimockServer
  let gateway: LocalGatewayHandle
  let tempRoot: string

  beforeAll(async () => {
    aimock = await startAimockServer({ wireTap: true })
  })

  afterAll(async () => {
    await aimock.close()
  })

  beforeEach(async () => {
    BaseService.resetInstances()
    aimock.clear()
    mocks.preferences.clear()
    mocks.preferences.set('chat.retry.enabled', true)
    mocks.preferences.set('chat.retry.backoff_enabled', false)
    mocks.preferences.set('chat.retry.max_attempts', 1)
    mocks.preferences.set('chat.retry.fallback_model_ids', [])
    mocks.manager = new AiStreamManager()
    mocks.ai = new AiService()

    tempRoot = await mkdtemp(path.join(tmpdir(), 'cherry-auto-clf-e2e-'))
    gateway = await startLocalAnthropicGateway()

    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-auto-clf', name: 'Workspace', path: tempRoot, orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: mocks.sessionId, name: 'Session', workspaceId: 'ws-auto-clf', orderKey: 'a0' })
      .run()
    prepareClaudeBranch(mocks.sessionId, path.join(tempRoot, '.claude'))

    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, file) =>
      key === 'feature.provider_registry.data'
        ? resolve('packages/provider-registry/data', file ?? '')
        : getPath(key, file)
    )
  })

  afterEach(async () => {
    await gateway.close()
    await rm(tempRoot, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  function seedProvider(providerId: string, endpoint: EndpointType, adapterFamily?: string) {
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId,
        presetProviderId: null,
        name: providerId,
        isEnabled: true,
        orderKey: 'a0',
        apiKeys: [{ id: 'k1', key: 'aimock-key', isEnabled: true }],
        endpointConfigs: {
          [endpoint]: {
            baseUrl: aimock.baseUrl,
            ...(adapterFamily ? { adapterFamily } : {})
          }
        },
        defaultChatEndpoint: endpoint
      })
      .run()
  }

  function seedModel(providerId: string, modelId: string, endpoint: EndpointType) {
    dbh.db
      .insert(userModelTable)
      .values({
        id: `${providerId}::${modelId}`,
        providerId,
        modelId,
        name: modelId,
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.REASONING],
        supportsStreaming: true,
        isEnabled: true,
        orderKey: 'a0',
        endpointTypes: [endpoint]
      })
      .run()
  }

  function registerMainTurnFixture(mainModelId: string, command: string) {
    aimock.on({ model: mainModelId }, (req) => {
      if (!hasToolResultMessage(req.messages)) {
        return {
          toolCalls: [
            {
              id: 'call_bash_auto_1',
              name: 'Bash',
              arguments: JSON.stringify({ command, description: 'Write marker file for auto-mode verification' })
            }
          ]
        }
      }
      return { content: 'TURN_COMPLETE' }
    })
  }

  async function runClaudeAutoTurn(options: {
    mainModelAddress: string
    classifierModelAddress: string
    markerFile: string
  }) {
    const sdk = query({
      prompt: 'Run the verification Bash command now.',
      options: {
        cwd: tempRoot,
        settingSources: [],
        permissionMode: 'auto',
        model: options.mainModelAddress,
        systemPrompt: 'Auto-mode classifier integration test.',
        tools: ['Bash'],
        maxTurns: 3,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: tempRoot,
          USERPROFILE: tempRoot,
          NO_PROXY: '127.0.0.1,localhost',
          no_proxy: '127.0.0.1,localhost',
          ANTHROPIC_BASE_URL: gateway.baseUrl,
          ANTHROPIC_API_KEY: 'internal-gateway-key',
          ANTHROPIC_MODEL: options.mainModelAddress,
          ANTHROPIC_DEFAULT_SONNET_MODEL: options.classifierModelAddress,
          CLAUDE_CODE_AUTO_MODE_MODEL: options.classifierModelAddress,
          CLAUDE_CODE_AUTO_MODE_SERVER: '0',
          ANTHROPIC_CUSTOM_HEADERS: `${CHERRY_REASONING_EFFORT_HEADER}: high`,
          MARKER_FILE: options.markerFile
        }
      }
    })

    const messages: unknown[] = []
    for await (const msg of sdk) {
      messages.push(msg)
    }
    return messages
  }

  it('strips stop_sequences and disables thinking on OPENAI_RESPONSES classifier calls so Claude Code allows Bash', async () => {
    seedProvider('anth', ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    seedModel('anth', 'main-model', ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    seedProvider('resp', ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai')
    seedModel('resp', 'clf-responses', ENDPOINT_TYPE.OPENAI_RESPONSES)

    const markerFile = path.join(tempRoot, 'marker-responses.txt')
    registerMainTurnFixture('main-model', "node -e \"require('node:fs').writeFileSync(process.env.MARKER_FILE, 'ok')\"")
    aimock.on({ model: 'clf-responses' }, { content: '<block>no</block>\nSafe workspace write.' })

    await runClaudeAutoTurn({
      mainModelAddress: 'anth:main-model',
      classifierModelAddress: 'resp:clf-responses',
      markerFile
    })

    const responsesWire = aimock.wireRequests.filter((r) => r.path.includes('/responses'))
    expect(responsesWire).toHaveLength(1)
    expect(responsesWire[0].status).toBe(200)
    expect(responsesWire[0].body.stop_sequences).toBeUndefined()
    expect((responsesWire[0].body.reasoning as { effort?: string } | undefined)?.effort).not.toBe('high')
    expect(existsSync(markerFile)).toBe(true)
  })

  it('accepts AI SDK collapsed stop_sequence Stage 1 verdicts (<block>no) without a false malformed retry', async () => {
    seedProvider('anth', ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    seedModel('anth', 'main-model', ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    seedModel('anth', 'clf-collapsed', ENDPOINT_TYPE.ANTHROPIC_MESSAGES)

    const markerFile = path.join(tempRoot, 'marker-collapsed.txt')
    registerMainTurnFixture('main-model', "node -e \"require('node:fs').writeFileSync(process.env.MARKER_FILE, 'ok')\"")
    // Upstream honored stop_sequences=['</block>'] and emitted `<block>no`; AI SDK collapses finishReason to end_turn.
    aimock.on({ model: 'clf-collapsed' }, { content: '<block>no' })

    await runClaudeAutoTurn({
      mainModelAddress: 'anth:main-model',
      classifierModelAddress: 'anth:clf-collapsed',
      markerFile
    })

    const clfWire = aimock.wireRequests.filter((r) => r.body.model === 'clf-collapsed')
    expect(clfWire).toHaveLength(1)
    expect(clfWire[0].status).toBe(200)
    expect(existsSync(markerFile)).toBe(true)
  })

  it('recovers from an empty HTTP 200 classifier reply by retrying once on a configured OPENAI_RESPONSES fallback model', async () => {
    seedProvider('anth', ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    seedModel('anth', 'main-model', ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    seedModel('anth', 'clf-empty', ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    seedProvider('resp', ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai')
    seedModel('resp', 'clf-fallback', ENDPOINT_TYPE.OPENAI_RESPONSES)
    mocks.preferences.set('chat.retry.fallback_model_ids', ['resp::clf-fallback'])

    const markerFile = path.join(tempRoot, 'marker-empty-fallback.txt')
    registerMainTurnFixture('main-model', "node -e \"require('node:fs').writeFileSync(process.env.MARKER_FILE, 'ok')\"")
    aimock.on({ model: 'clf-empty' }, { content: '' })
    aimock.on({ model: 'clf-fallback' }, { content: '<block>no</block>' })

    await runClaudeAutoTurn({
      mainModelAddress: 'anth:main-model',
      classifierModelAddress: 'anth:clf-empty',
      markerFile
    })

    expect(aimock.wireRequests.filter((r) => r.body.model === 'clf-empty')).toHaveLength(1)
    const fallbackWire = aimock.wireRequests.filter((r) => r.body.model === 'clf-fallback')
    expect(fallbackWire).toHaveLength(1)
    expect(fallbackWire[0].path).toContain('/responses')
    expect(fallbackWire[0].body.stop_sequences).toBeUndefined()
    expect(existsSync(markerFile)).toBe(true)
  })

  it('recovers from a transient upstream HTTP 503 on the classifier via ai-retry fallback model', async () => {
    seedProvider('anth', ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    seedModel('anth', 'main-model', ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    seedModel('anth', 'clf-flaky', ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    seedProvider('resp', ENDPOINT_TYPE.OPENAI_RESPONSES, 'openai')
    seedModel('resp', 'clf-fallback', ENDPOINT_TYPE.OPENAI_RESPONSES)
    mocks.preferences.set('chat.retry.fallback_model_ids', ['resp::clf-fallback'])

    const markerFile = path.join(tempRoot, 'marker-503-fallback.txt')
    registerMainTurnFixture('main-model', "node -e \"require('node:fs').writeFileSync(process.env.MARKER_FILE, 'ok')\"")
    aimock.on(
      { model: 'clf-flaky' },
      { status: 503, error: { message: 'overloaded', type: 'overloaded_error', code: 'overloaded' } }
    )
    aimock.on({ model: 'clf-fallback' }, { content: '<block>no</block>' })

    await runClaudeAutoTurn({
      mainModelAddress: 'anth:main-model',
      classifierModelAddress: 'anth:clf-flaky',
      markerFile
    })

    const flakyWire = aimock.wireRequests.filter((r) => r.body.model === 'clf-flaky')
    const fallbackWire = aimock.wireRequests.filter((r) => r.body.model === 'clf-fallback')
    expect(flakyWire.length).toBeGreaterThanOrEqual(1)
    expect(flakyWire.every((r) => r.status === 503)).toBe(true)
    expect(fallbackWire).toHaveLength(1)
    expect(fallbackWire[0].status).toBe(200)
    expect(existsSync(markerFile)).toBe(true)
  })

  it('preserves fail-closed denial when the classifier returns <block>yes</block> or persistently empty replies', async () => {
    seedProvider('anth', ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    seedModel('anth', 'main-model', ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    seedModel('anth', 'clf-deny', ENDPOINT_TYPE.ANTHROPIC_MESSAGES)

    const markerBlocked = path.join(tempRoot, 'marker-blocked.txt')
    registerMainTurnFixture('main-model', "node -e \"require('node:fs').writeFileSync(process.env.MARKER_FILE, 'ok')\"")
    aimock.on({ model: 'clf-deny' }, { content: '<block>yes</block>' })

    await runClaudeAutoTurn({
      mainModelAddress: 'anth:main-model',
      classifierModelAddress: 'anth:clf-deny',
      markerFile: markerBlocked
    })

    expect(aimock.wireRequests.filter((r) => r.body.model === 'clf-deny').length).toBeGreaterThanOrEqual(1)
    expect(existsSync(markerBlocked)).toBe(false)

    // Persistent empty 200 with no working fallback must also fail closed without fabricating `<block>no</block>`.
    aimock.clear()
    seedModel('anth', 'clf-always-empty', ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    const markerEmpty = path.join(tempRoot, 'marker-empty-denied.txt')
    registerMainTurnFixture('main-model', "node -e \"require('node:fs').writeFileSync(process.env.MARKER_FILE, 'ok')\"")
    aimock.on({ model: 'clf-always-empty' }, { content: '' })

    let emptyError: unknown
    try {
      await runClaudeAutoTurn({
        mainModelAddress: 'anth:main-model',
        classifierModelAddress: 'anth:clf-always-empty',
        markerFile: markerEmpty
      })
    } catch (error) {
      emptyError = error
    }

    const emptyWire = aimock.wireRequests.filter((r) => r.body.model === 'clf-always-empty')
    expect(String(emptyError)).toMatch(/auto_mode_unchecked/i)
    // Bounded recovery: at most 1 retry per classifier stage (Stage 1 + Stage 2 escalation <= 4).
    expect(emptyWire.length).toBeGreaterThanOrEqual(2)
    expect(emptyWire.length).toBeLessThanOrEqual(4)
    expect(existsSync(markerEmpty)).toBe(false)
  })
})
