import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import type { MessageCreateParams } from '@anthropic-ai/sdk/resources/messages'
import { type AimockServer, startAimockServer } from '@test-helpers/ai'
import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionToolOutputTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { modelService } from '@data/services/ModelService'
import { providerService } from '@data/services/ProviderService'
import '@data/services/ProviderRegistryService'
import { AgentLifecycleService } from '@main/ai/agents/AgentLifecycleService'
import { AgentSessionRuntimeService } from '@main/ai/agentSession/AgentSessionRuntimeService'
import { readSessionHistory } from '@main/ai/agentSession/sessionHistory'
import { planSessionTransition } from '@main/ai/agentSession/threadOwnership'
import { AiService } from '@main/ai/AiService'
import type * as AgentMcpServers from '@main/ai/runtime/agentMcpServers'
import { ClaudeCodeProcessManager } from '@main/ai/runtime/claudeCode/ClaudeCodeProcessManager'
import { ClaudeCodeRuntimeDriver } from '@main/ai/runtime/claudeCode/ClaudeCodeRuntimeDriver'
import { ClaudeCodeSessionStateService } from '@main/ai/runtime/claudeCode/ClaudeCodeSessionStateService'
import { LocalRuntimeDriver } from '@main/ai/runtime/LocalRuntimeDriver'
import { PiDurableRuntimeDriver } from '@main/ai/runtime/piDurable/PiDurableRuntimeDriver'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { AiStreamManager } from '@main/ai/streamManager/AiStreamManager'
import { pipeMessageStream } from '@main/ai/streamManager/pipeMessageStream'
import { loadGptO200kTokenizer } from '@main/ai/tokens/textTokenizer'
import { checkCommand } from '@main/ai/toolApproval/commandPolicy'
import type * as CustomFetch from '@main/ai/utils/customFetch'
import { BaseService } from '@main/core/lifecycle'
import type { ApiGatewayService } from '@main/features/apiGateway/ApiGatewayService'
import { createGatewayObjectTransports } from '@main/features/apiGateway/objectStream'
import { processMessage } from '@main/features/apiGateway/proxyStream'
import { estimateAnthropicRequestTokens } from '@main/features/apiGateway/tokens/estimateAnthropicRequestTokens'
import type * as ShellEnv from '@main/utils/shellEnv'
import {
  ENDPOINT_TYPE,
  type EndpointType,
  MODEL_CAPABILITY,
  type ModelCapability,
  type UniqueModelId
} from '@shared/data/types/model'
import { getContextHandoffPart } from '@shared/data/types/uiParts'

// Real Pi Durable + real Claude Code CLI + real ACP child process talking over loopback HTTP to @copilotkit/aimock.
vi.setConfig({ testTimeout: 120_000 })

const localAgentFixture = fileURLToPath(new URL('../../runtime/__tests__/fixtures/localAgent.mjs', import.meta.url))

function findClaudeExecutable(): string | undefined {
  const candidates = [process.env.CLAUDE_EXECUTABLE_PATH, join(homedir(), '.local', 'bin', 'claude')].filter(
    (p): p is string => Boolean(p)
  )
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  try {
    const resolved = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['claude'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    })
      .split(/\r?\n/)[0]
      ?.trim()
    return resolved && existsSync(resolved) ? resolved : undefined
  } catch {
    return undefined
  }
}

const claudeExecutable = findClaudeExecutable()

const mocks = vi.hoisted(() => ({
  activeSessionId: 'audit-session',
  manager: undefined as AiStreamManager | undefined,
  ai: undefined as AiService | undefined,
  runtimeService: undefined as AgentSessionRuntimeService | undefined,
  localGatewayOrigin: '',
  preferences: new Map<string, unknown>()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory, defaultServiceInstances } = await import('@test-mocks/main/application')
  const basePref = defaultServiceInstances.PreferenceService
  const overrides = {
    ...defaultServiceInstances,
    AiStreamManager: {
      streamPrompt: (input: Parameters<AiStreamManager['streamPrompt']>[0]) => mocks.manager!.streamPrompt(input),
      abort: (id: string) => mocks.manager!.abort(id, 'client disconnected'),
      getInteractionWindow: () => undefined,
      retireToolApproval: () => false,
      startRuntimeTurn: () => {},
      drainRuntimeReply: async () => {},
      suspendUnadmittedRuntimeTurn: async () => {},
      broadcastTopicError: () => {},
      terminateHeldTopicStream: () => {}
    },
    AiService: {
      streamText: (input: Parameters<AiService['streamText']>[0]) => mocks.ai!.streamText(input)
    },
    AgentSessionRuntimeService: {
      canCompactDurableStore: () => true,
      getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      adoptDurableConnection: () => {},
      getTurnTrustedNotifyChannels: () => undefined,
      recoverPendingReplies: () => {}
    },
    McpCatalogService: { listTools: () => [], onToolsCacheUpdated: () => ({ dispose() {} }) },
    McpRuntimeService: {
      getConnectedServerInstructions: () => undefined,
      onCatalogChanged: () => ({ dispose() {} }),
      onResourceUpdated: () => ({ dispose() {} })
    },
    ApiGatewayService: {
      isInternalRequest: () => true,
      getAgentSessionId: () => mocks.activeSessionId,
      getCredentialScope: () => undefined,
      getInternalGatewayOrigin: () => mocks.localGatewayOrigin,
      ensureInternalGateway: async () => ({
        baseUrl: mocks.localGatewayOrigin,
        apiKey: 'cherry-audit-gateway-key'
      }),
      getAgentSessionUsageHeaders: () => ({}),
      captureAgentSessionUsage: () => ({ headers: {}, release: () => {} }),
      resolveAgentSessionUsage: () => undefined,
      createAgentObjectTransports: (input: Parameters<ApiGatewayService['createAgentObjectTransports']>[0]) => {
        const requestHeaders = new Headers()
        for (const [name, value] of Object.entries(input.headers ?? {})) {
          if (value !== null) requestHeaders.set(name, value)
        }
        return createGatewayObjectTransports({
          requestHeaders,
          agentContext: {
            agentSessionId: input.sessionId,
            replayRouteId: input.replayRouteId,
            omitGeminiSignaturesFor: input.omitGeminiSignaturesFor,
            reasoningEffort: input.reasoningEffort ?? 'default',
            serviceTier: input.serviceTier,
            fastMode: input.fastMode === true,
            onRetryEvent: input.onRetryEvent,
            onModelTransportFailure: input.onModelTransportFailure,
            resolveUsage: () => undefined
          }
        })
      }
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

vi.mock('@main/ai/runtime/agentMcpServers', async (importOriginal) => ({
  ...(await importOriginal<typeof AgentMcpServers>()),
  buildAgentMcpServers: () => ({})
}))

vi.mock('@main/utils/shellEnv', async (original) => ({
  ...(await original<typeof ShellEnv>()),
  getShellEnv: vi.fn(async (): Promise<Record<string, string>> => ({ ...process.env }) as Record<string, string>),
  getPathFromEnvironment: () => process.env.PATH
}))

// ---------------------------------------------------------------------------
// Wire-level KV Cache & Context Auditor
// ---------------------------------------------------------------------------

interface WireGenerationSample {
  readonly index: number
  readonly protocol: 'anthropic' | 'openai-responses' | 'openai-chat' | 'gemini'
  readonly path: string
  readonly model: string
  readonly wireBytes: number
  readonly inputTokens: number
  readonly lcpPrefixTokens: number
  readonly prefixHitRate: number | null
  readonly anthropicCacheControlStable: boolean | null
  readonly canonicalPrompt: string
  readonly body: Record<string, unknown>
}

interface RemoteCountSample {
  readonly path: string
  readonly status: number
  readonly returnedTokens?: number
}

interface AuditReportRow {
  readonly id: string
  readonly scenario: string
  readonly handoffMode: string
  readonly window: string
  readonly remoteCounts: number
  readonly inputTokens: string
  readonly windowPct: string
  readonly wireKB: string
  readonly kvHitRates: string
  readonly notes: string
}

interface CountPolicy {
  anthropicScale?: number
  anthropicFailStatus?: number
  geminiScale?: number
  geminiFailStatus?: number
  openaiResponsesScale?: number
  openaiResponsesFailStatus?: number
}

function longestCommonPrefixChars(a: string, b: string): string {
  const max = Math.min(a.length, b.length)
  let i = 0
  while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) i += 1
  return a.slice(0, i)
}

function stripVolatileCacheControl(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripVolatileCacheControl)
  if (!value || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'cache_control') continue
    out[key] = stripVolatileCacheControl(val)
  }
  return out
}

function canonicalPromptFor(protocol: WireGenerationSample['protocol'], body: Record<string, unknown>): string {
  if (protocol === 'anthropic') {
    return JSON.stringify({
      system: stripVolatileCacheControl(body.system ?? null),
      tools: stripVolatileCacheControl(body.tools ?? null),
      messages: stripVolatileCacheControl(body.messages ?? [])
    })
  }
  if (protocol === 'openai-responses') {
    return JSON.stringify({
      instructions: body.instructions ?? null,
      tools: body.tools ?? null,
      input: body.input ?? []
    })
  }
  if (protocol === 'gemini') {
    return JSON.stringify({
      systemInstruction: body.systemInstruction ?? null,
      tools: body.tools ?? null,
      contents: body.contents ?? []
    })
  }
  return JSON.stringify({
    tools: body.tools ?? null,
    messages: body.messages ?? []
  })
}

function extractAnthropicCachedPrefix(body: Record<string, unknown>): string | null {
  const messages = Array.isArray(body.messages) ? body.messages : []
  let lastCachedMsgIdx = -1
  for (let i = 0; i < messages.length; i += 1) {
    const raw = JSON.stringify(messages[i])
    if (raw.includes('"cache_control"')) lastCachedMsgIdx = i
  }
  if (lastCachedMsgIdx < 0) return null
  return JSON.stringify({
    system: stripVolatileCacheControl(body.system ?? null),
    tools: stripVolatileCacheControl(body.tools ?? null),
    messages: stripVolatileCacheControl(messages.slice(0, lastCachedMsgIdx + 1))
  })
}

function detectProtocol(pathname: string): WireGenerationSample['protocol'] | undefined {
  if (pathname === '/v1/messages') return 'anthropic'
  if (pathname === '/v1/responses') return 'openai-responses'
  if (pathname === '/v1/chat/completions') return 'openai-chat'
  if (/^\/v1beta\/models\/[^:]+:(?:generateContent|streamGenerateContent)$/.test(pathname)) return 'gemini'
  return undefined
}

function extractModelFromRequest(pathname: string, body: Record<string, unknown>): string {
  if (typeof body.model === 'string' && body.model) return body.model
  const m = /^\/v1beta\/models\/([^:]+):/.exec(pathname)
  return m?.[1] ?? 'unknown'
}

function buildAnthropicSse(text: string, model: string, inputTokens: number, cacheReadTokens: number): string {
  const msgId = `msg_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const uncached = Math.max(1, inputTokens - cacheReadTokens)
  const events = [
    {
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          id: msgId,
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: uncached,
            cache_read_input_tokens: cacheReadTokens,
            cache_creation_input_tokens:
              cacheReadTokens === 0 ? inputTokens : Math.max(0, inputTokens - cacheReadTokens),
            output_tokens: 1
          }
        }
      }
    },
    {
      event: 'content_block_start',
      data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }
    },
    {
      event: 'content_block_delta',
      data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }
    },
    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
    {
      event: 'message_delta',
      data: {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 12 }
      }
    },
    { event: 'message_stop', data: { type: 'message_stop' } }
  ]
  return events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('')
}

function buildOpenAiResponsesSse(text: string, model: string, inputTokens: number, cachedTokens: number): string {
  const respId = `resp_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const itemId = `msg_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const events = [
    {
      type: 'response.created',
      response: { id: respId, object: 'response', status: 'in_progress', model, output: [] }
    },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { id: itemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] }
    },
    {
      type: 'response.content_part.added',
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] }
    },
    { type: 'response.output_text.delta', item_id: itemId, output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_text.done', item_id: itemId, output_index: 0, content_index: 0, text },
    {
      type: 'response.content_part.done',
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      part: { type: 'output_text', text, annotations: [] }
    },
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: {
        id: itemId,
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text, annotations: [] }]
      }
    },
    {
      type: 'response.completed',
      response: {
        id: respId,
        object: 'response',
        status: 'completed',
        model,
        output: [
          {
            id: itemId,
            type: 'message',
            status: 'completed',
            role: 'assistant',
            content: [{ type: 'output_text', text, annotations: [] }]
          }
        ],
        usage: {
          input_tokens: inputTokens,
          input_tokens_details: { cached_tokens: cachedTokens },
          output_tokens: 12,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: inputTokens + 12
        }
      }
    }
  ]
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('')
}

function buildOpenAiChatSse(text: string, model: string, inputTokens: number, cachedTokens: number): string {
  const id = `chatcmpl_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const chunk1 = {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }]
  }
  const chunk2 = {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: inputTokens,
      prompt_tokens_details: { cached_tokens: cachedTokens },
      completion_tokens: 12,
      total_tokens: inputTokens + 12
    }
  }
  return `data: ${JSON.stringify(chunk1)}\n\ndata: ${JSON.stringify(chunk2)}\n\ndata: [DONE]\n\n`
}

function buildGeminiSse(text: string, inputTokens: number, cachedTokens: number): string {
  const chunk = {
    candidates: [
      {
        content: { role: 'model', parts: [{ text }] },
        finishReason: 'STOP',
        index: 0
      }
    ],
    usageMetadata: {
      promptTokenCount: inputTokens,
      cachedContentTokenCount: cachedTokens,
      candidatesTokenCount: 12,
      totalTokenCount: inputTokens + 12
    }
  }
  return `data: ${JSON.stringify(chunk)}\n\n`
}

interface LocalAnthropicGateway {
  readonly origin: string
  close(): Promise<void>
}

async function startLocalAnthropicGateway(): Promise<LocalAnthropicGateway> {
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const rawBody = Buffer.concat(chunks).toString('utf8')
      const parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {}

      if (req.method === 'POST' && url.pathname === '/v1/messages/count_tokens') {
        const input_tokens = await estimateAnthropicRequestTokens(
          parsedBody as unknown as MessageCreateParams,
          undefined,
          true
        )
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ input_tokens }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/v1/messages') {
        const headers = new Headers()
        for (const [k, v] of Object.entries(req.headers)) {
          if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v)
        }
        const ac = new AbortController()
        req.on('aborted', () => ac.abort())
        const response = await processMessage({
          params: parsedBody,
          inputFormat: 'anthropic',
          outputFormat: 'anthropic',
          signal: ac.signal,
          requestHeaders: headers
        })
        const outHeaders: Record<string, string> = {}
        response.headers.forEach((v, k) => {
          if (k !== 'transfer-encoding') outHeaders[k] = v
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
    })().catch((err) => {
      if (!res.headersSent) res.writeHead(500).end(String(err))
      else res.destroy()
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP port')
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.closeAllConnections()
        server.close((e) => (e ? rejectClose(e) : resolveClose()))
      })
  }
}

describe('Real-harness agent handoff & KV cache audit (@copilotkit/aimock)', () => {
  const dbh = setupTestDatabase({ wal: true })
  const auditRows: AuditReportRow[] = []

  let tokenizer: Awaited<ReturnType<typeof loadGptO200kTokenizer>>
  let aimock: AimockServer
  let localGateway: LocalAnthropicGateway
  let tempRoot: string
  let service: AgentSessionRuntimeService
  let lifecycle: AgentLifecycleService
  let piDriver: PiDurableRuntimeDriver
  let claudeDriver: ClaudeCodeRuntimeDriver
  let claudeProcessManager: ClaudeCodeProcessManager
  const livePiConnections = new Map<
    string,
    { handle?: { durable: { syncDelta: (id: string, text: string) => Promise<void> } } }
  >()

  let countPolicy: CountPolicy = {}
  let nextReplyFactory: ((sample: WireGenerationSample) => string) | undefined
  let generationSamples: WireGenerationSample[] = []
  let remoteCountSamples: RemoteCountSample[] = []
  const lastPromptByKey = new Map<string, { canonical: string; anthropicCachedPrefix: string | null }>()
  const cleanups: Array<() => Promise<void>> = []

  beforeAll(async () => {
    await checkCommand({ command: 'true', dialect: 'bash', permissionMode: 'default' })
    tokenizer = await loadGptO200kTokenizer()

    aimock = await startAimockServer({
      wireTap: (body, rawUrl) => {
        const pathname = rawUrl.split('?')[0] ?? '/'

        // 1. Remote count endpoints
        if (pathname === '/v1/messages/count_tokens') {
          if (countPolicy.anthropicFailStatus) {
            remoteCountSamples.push({ path: pathname, status: countPolicy.anthropicFailStatus })
            return new Response(JSON.stringify({ error: { message: 'Injected count failure' } }), {
              status: countPolicy.anthropicFailStatus,
              headers: { 'content-type': 'application/json' }
            })
          }
          const rawTokens = tokenizer.count(JSON.stringify(body.messages ?? []))
          const scaled = Math.ceil(rawTokens * (countPolicy.anthropicScale ?? 1.35))
          remoteCountSamples.push({ path: pathname, status: 200, returnedTokens: scaled })
          return new Response(JSON.stringify({ input_tokens: scaled }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          })
        }

        if (pathname === '/v1/responses/input_tokens') {
          if (countPolicy.openaiResponsesFailStatus) {
            remoteCountSamples.push({ path: pathname, status: countPolicy.openaiResponsesFailStatus })
            return new Response(JSON.stringify({ error: { message: 'Unsupported endpoint' } }), {
              status: countPolicy.openaiResponsesFailStatus,
              headers: { 'content-type': 'application/json' }
            })
          }
          const rawTokens = tokenizer.count(
            typeof body.input === 'string' ? body.input : JSON.stringify(body.input ?? '')
          )
          const scaled = Math.ceil(rawTokens * (countPolicy.openaiResponsesScale ?? 1.0))
          remoteCountSamples.push({ path: pathname, status: 200, returnedTokens: scaled })
          return new Response(JSON.stringify({ object: 'response.input_tokens', input_tokens: scaled }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          })
        }

        if (/^\/v1beta\/models\/[^:]+:countTokens$/.test(pathname)) {
          if (countPolicy.geminiFailStatus) {
            remoteCountSamples.push({ path: pathname, status: countPolicy.geminiFailStatus })
            return new Response(JSON.stringify({ error: { message: 'Injected Gemini count failure' } }), {
              status: countPolicy.geminiFailStatus,
              headers: { 'content-type': 'application/json' }
            })
          }
          const rawTokens = tokenizer.count(JSON.stringify(body.contents ?? []))
          const scaled = Math.ceil(rawTokens * (countPolicy.geminiScale ?? 1.2))
          remoteCountSamples.push({ path: pathname, status: 200, returnedTokens: scaled })
          return new Response(JSON.stringify({ totalTokens: scaled }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          })
        }

        // 2. Generation endpoints — compute exact wire LCP prefix KV cache hit rate + return real protocol SSE
        const protocol = detectProtocol(pathname)
        if (!protocol) return undefined
        const model = extractModelFromRequest(pathname, body)
        const wireBytes = Buffer.byteLength(JSON.stringify(body), 'utf8')
        const canonical = canonicalPromptFor(protocol, body)
        const inputTokens = Math.max(1, tokenizer.count(canonical))
        const cacheKey = `${protocol}:${model}`
        const prev = lastPromptByKey.get(cacheKey)
        const lcpChars = prev ? longestCommonPrefixChars(prev.canonical, canonical) : ''
        const lcpPrefixTokens = prev ? tokenizer.count(lcpChars) : 0
        const prefixHitRate = prev ? Math.min(1, lcpPrefixTokens / Math.max(1, inputTokens)) : null
        const currAnthropicCached = protocol === 'anthropic' ? extractAnthropicCachedPrefix(body) : null
        const anthropicCacheControlStable =
          protocol === 'anthropic' && prev?.anthropicCachedPrefix
            ? canonical.startsWith(prev.anthropicCachedPrefix.slice(0, -2))
            : null
        lastPromptByKey.set(cacheKey, { canonical, anthropicCachedPrefix: currAnthropicCached })

        const sample: WireGenerationSample = {
          index: generationSamples.length,
          protocol,
          path: pathname,
          model,
          wireBytes,
          inputTokens,
          lcpPrefixTokens,
          prefixHitRate,
          anthropicCacheControlStable,
          canonicalPrompt: canonical,
          body
        }
        generationSamples.push(sample)

        const replyText = nextReplyFactory ? nextReplyFactory(sample) : `ACK[${model}#${sample.index + 1}]`
        const cachedTokens = prev ? Math.min(inputTokens, lcpPrefixTokens) : 0

        if (protocol === 'anthropic') {
          return new Response(buildAnthropicSse(replyText, model, inputTokens, cachedTokens), {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8' }
          })
        }
        if (protocol === 'openai-responses') {
          return new Response(buildOpenAiResponsesSse(replyText, model, inputTokens, cachedTokens), {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8' }
          })
        }
        if (protocol === 'gemini') {
          return new Response(buildGeminiSse(replyText, inputTokens, cachedTokens), {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8' }
          })
        }
        return new Response(buildOpenAiChatSse(replyText, model, inputTokens, cachedTokens), {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' }
        })
      }
    })
  })

  afterAll(async () => {
    await aimock.close()
    // Print consolidated audit table for human & CI review.
    if (auditRows.length > 0) {
      const header = [
        '| Case | Scenario | Mode | Window | RemoteCount | InputTokens | Win% | WireKB | KV Prefix Hit% | Notes |',
        '| --- | --- | --- | --- | ---: | --- | --- | --- | --- | --- |'
      ]
      const lines = auditRows.map(
        (r) =>
          `| ${r.id} | ${r.scenario} | ${r.handoffMode} | ${r.window} | ${r.remoteCounts} | ${r.inputTokens} | ${r.windowPct} | ${r.wireKB} | ${r.kvHitRates} | ${r.notes} |`
      )
      console.info('\n=== REAL-HARNESS HANDOFF & KV CACHE AUDIT REPORT ===\n' + [...header, ...lines].join('\n') + '\n')
    }
  })

  beforeEach(async () => {
    BaseService.resetInstances()
    runtimeDriverRegistry.clearForTest()
    aimock.clear()
    countPolicy = {}
    nextReplyFactory = undefined
    generationSamples = []
    remoteCountSamples = []
    lastPromptByKey.clear()

    mocks.preferences.clear()
    mocks.preferences.set('chat.retry.enabled', false)
    mocks.preferences.set('chat.retry.max_attempts', 1)
    mocks.manager = new AiStreamManager()
    mocks.ai = new AiService()

    tempRoot = await realpath(await mkdtemp(join(tmpdir(), 'cherry-handoff-audit-')))
    localGateway = await startLocalAnthropicGateway()
    mocks.localGatewayOrigin = localGateway.origin

    vi.mocked(application.getPath).mockImplementation((key, file) => {
      if (key === 'feature.provider_registry.data') {
        return resolve('packages/provider-registry/data', file ?? '')
      }
      const dir = join(tempRoot, key)
      if (!existsSync(dir) && key !== 'feature.agents.pi.sessions' && key !== 'feature.backup.restore.file') {
        mkdirSync(dir, { recursive: true })
      }
      return file ? join(dir, file) : dir
    })

    piDriver = new PiDurableRuntimeDriver()
    livePiConnections.clear()
    const origPiConnect = piDriver.connect.bind(piDriver)
    piDriver.connect = async (input) => {
      const conn = await origPiConnect(input)
      livePiConnections.set(
        input.sessionId,
        conn as unknown as { handle?: { durable: { syncDelta: (id: string, text: string) => Promise<void> } } }
      )
      return conn
    }
    claudeDriver = new ClaudeCodeRuntimeDriver()
    runtimeDriverRegistry.register(piDriver)
    runtimeDriverRegistry.register(claudeDriver)

    service = new AgentSessionRuntimeService()
    mocks.runtimeService = service
    MockApplicationUtils.setService('AgentSessionRuntimeService', service)
    MockApplicationUtils.setService('ClaudeCodeSessionStateService', new ClaudeCodeSessionStateService())
    MockApplicationUtils.setService('ClaudeCodeBinaryService', {
      requireExecutable: () => {
        if (!claudeExecutable) throw new Error('Claude Code binary unavailable in test environment')
        return claudeExecutable
      },
      getInstalledExecutable: () => claudeExecutable
    })
    MockApplicationUtils.setService('ClaudeCodeWarmQueryManager', {
      consume: async () => undefined,
      invalidate: () => {},
      invalidateSession: () => {}
    })
    MockApplicationUtils.setService('ClaudeCodeTraceBridgeService', {
      prepareTrace: async () => undefined,
      refreshTraceContext: () => {}
    })
    claudeProcessManager = new ClaudeCodeProcessManager()
    MockApplicationUtils.setService('ClaudeCodeProcessManager', claudeProcessManager)
    lifecycle = new AgentLifecycleService()

    // Seed 5 distinct model profiles
    seedProvider('p-anthropic', ENDPOINT_TYPE.ANTHROPIC_MESSAGES, aimock.baseUrl)
    seedModel('p-anthropic', 'claude-audit-200k', ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 200_000, [
      MODEL_CAPABILITY.FUNCTION_CALL,
      MODEL_CAPABILITY.IMAGE_RECOGNITION,
      MODEL_CAPABILITY.REASONING
    ])

    seedProvider('p-openai-resp', ENDPOINT_TYPE.OPENAI_RESPONSES, aimock.baseUrl)
    seedModel('p-openai-resp', 'gpt5-audit-256k', ENDPOINT_TYPE.OPENAI_RESPONSES, 256_000, [
      MODEL_CAPABILITY.FUNCTION_CALL,
      MODEL_CAPABILITY.IMAGE_RECOGNITION
    ])

    seedProvider('p-chat-32k', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, aimock.baseUrl)
    seedModel('p-chat-32k', 'deepseek-audit-32k', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 32_000, [
      MODEL_CAPABILITY.FUNCTION_CALL
    ])

    seedProvider('p-gemini', ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT, `${aimock.url}/v1beta`)
    seedModel('p-gemini', 'gemini-audit-1m', ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT, 1_000_000, [
      MODEL_CAPABILITY.FUNCTION_CALL,
      MODEL_CAPABILITY.IMAGE_RECOGNITION
    ])

    seedProvider('p-local-16k', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, aimock.baseUrl)
    seedModel('p-local-16k', 'ollama-audit-16k', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 16_000, [
      MODEL_CAPABILITY.FUNCTION_CALL
    ])

    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-audit', name: 'Audit Workspace', path: tempRoot, type: 'user', orderKey: 'a0' })
      .run()
  })

  afterEach(async () => {
    for (const close of cleanups.splice(0).reverse()) {
      await close().catch(() => {})
    }
    await service._doStop().catch(() => {})
    claudeProcessManager?.killAll('SIGTERM')
    await localGateway.close().catch(() => {})
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {})
  })

  function seedProvider(providerId: string, endpoint: EndpointType, baseUrl: string) {
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId,
        presetProviderId: null,
        name: providerId,
        isEnabled: true,
        orderKey: 'a0',
        apiKeys: [{ id: 'k1', key: 'aimock-key', isEnabled: true }],
        endpointConfigs: { [endpoint]: { baseUrl } }
      })
      .run()
  }

  function seedModel(
    providerId: string,
    modelId: string,
    endpoint: EndpointType,
    contextWindow: number,
    capabilities: ModelCapability[]
  ) {
    dbh.db
      .insert(userModelTable)
      .values({
        id: `${providerId}::${modelId}`,
        providerId,
        modelId,
        name: modelId,
        endpointTypes: [endpoint],
        contextWindow,
        capabilities,
        supportsStreaming: true,
        orderKey: 'a0'
      })
      .run()
  }

  function seedAgent(
    id: string,
    type: 'pi-durable' | 'claude-code' | 'local',
    model: string,
    name: string,
    instructions = '',
    localScenario = 'basic'
  ) {
    dbh.db
      .insert(agentTable)
      .values({
        id,
        type,
        name,
        instructions,
        model: type === 'local' ? null : model,
        configuration: { permission_mode: 'bypassPermissions' },
        orderKey: 'a0'
      })
      .run()
    if (type === 'local') {
      const runtime = agentProviderService.createRuntimeTx(dbh.db, {
        name,
        settings: {
          enabled: true,
          executableOverride: process.execPath,
          args: [localAgentFixture, 'acp', localScenario]
        }
      })
      agentProviderService.setAgentBindingTx(dbh.db, id, {
        runtimeId: runtime.id,
        enabled: true
      })
    }
  }

  function seedSession(sessionId: string, agentId: string) {
    mocks.activeSessionId = sessionId
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId, workspaceId: 'ws-audit', name: sessionId, orderKey: 'a0' })
      .run()
  }

  function registerLocalAcpFixtureDriver(capturedLocalPrompts: Array<{ text: string; imageCount: number }>) {
    const localDriver = new LocalRuntimeDriver()
    const origConnect = localDriver.connect.bind(localDriver)
    localDriver.connect = async (input) => {
      const conn = await origConnect(input)
      if ('send' in conn && typeof conn.send === 'function') {
        const origSend = conn.send.bind(conn)
        conn.send = async (cmd) => {
          const allParts = [...(cmd.context ?? []), ...(cmd.message.data?.parts ?? [])]
          const text = allParts
            .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
            .map((p) => p.text)
            .join('\n')
          const imageCount = allParts.filter((p) => p.type === 'file' && p.mediaType.startsWith('image/')).length
          capturedLocalPrompts.push({ text, imageCount })
          return origSend(cmd)
        }
      }
      return conn
    }
    runtimeDriverRegistry.register(localDriver)
  }

  async function runRealTurn(
    sessionId: string,
    agentId: string,
    agentType: 'pi-durable' | 'claude-code' | 'local',
    modelId: UniqueModelId,
    userText: string,
    extraParts: Array<Record<string, unknown>> = []
  ) {
    const snap = { id: agentId, name: agentId }
    const user = messages.saveMessage({
      sessionId,
      message: {
        role: 'user',
        status: 'success',
        messageSnapshot: snap,
        data: { parts: [{ type: 'text', text: userText }, ...(extraParts as never[])] }
      }
    })
    const reply = messages.saveMessage({
      sessionId,
      parentId: user.id,
      message: { role: 'assistant', status: 'pending', messageSnapshot: snap, data: { parts: [] } }
    })
    const turn = service.beginTurn({
      sessionId,
      topicId: `agent-session:${sessionId}`,
      agentId,
      agentType,
      modelId,
      assistantMessageId: reply.id,
      traceId: randomUUID().replaceAll('-', ''),
      userMessage: user,
      messageSnapshot: { id: agentId, name: agentId }
    })
    const source = service.openTurnStream({
      sessionId,
      turnId: turn.turnId,
      signal: turn.abortController.signal
    })
    if (source.kind !== 'messages') throw new Error(`Expected messages stream, got ${source.kind}`)
    const piped = await pipeMessageStream(
      source,
      turn.abortController.signal,
      { id: reply.id, role: 'assistant' },
      () => {},
      () => {},
      () => {}
    )
    if (piped.threw) {
      const err = piped.threw.error
      throw new Error(`Turn failed: ${err instanceof Error ? (err.stack ?? err.message) : JSON.stringify(err)}`)
    }
    for (const listener of turn.listeners) {
      await listener.onDone({ status: 'success', finalMessage: piped.finalMessage })
    }
    if (piped.finalMessage?.parts?.length) {
      messages.saveMessage({
        sessionId,
        parentId: user.id,
        ...(piped.finalMessage.partIds?.length ? { partIds: piped.finalMessage.partIds } : {}),
        message: {
          id: reply.id,
          role: 'assistant',
          status: 'success',
          messageSnapshot: snap,
          data: { parts: piped.finalMessage.parts }
        }
      })
    }
    return { user, reply, finalMessage: piped.finalMessage }
  }

  const fmtPct = (v: number | null) => (v === null ? 'cold' : `${(v * 100).toFixed(1)}%`)

  // =========================================================================
  // TC-01: Same-backend agent switch (native_reuse) — expose real KV impact!
  // =========================================================================
  it('TC-01: Pi Durable same-backend agent switch (native_reuse) — audits system prompt change impact on KV cache', async () => {
    seedAgent('pi-a', 'pi-durable', 'p-anthropic::claude-audit-200k', 'Pi Alpha', 'You are Alpha, a concise reviewer.')
    seedAgent(
      'pi-b',
      'pi-durable',
      'p-anthropic::claude-audit-200k',
      'Pi Beta',
      'You are Beta, a strict security auditor.'
    )
    seedSession('s-tc01', 'pi-a')

    await runRealTurn('s-tc01', 'pi-a', 'pi-durable', 'p-anthropic::claude-audit-200k', 'Turn 1: inspect auth module')
    await runRealTurn('s-tc01', 'pi-a', 'pi-durable', 'p-anthropic::claude-audit-200k', 'Turn 2: check token refresh')
    const hitSameAgent = generationSamples[1].prefixHitRate!

    await lifecycle.reassignSession('s-tc01', { agentId: 'pi-b' })
    const t3 = await runRealTurn(
      's-tc01',
      'pi-b',
      'pi-durable',
      'p-anthropic::claude-audit-200k',
      'Turn 3: audit XSS risks'
    )
    const hitAfterSwitch = generationSamples[2].prefixHitRate!
    await runRealTurn('s-tc01', 'pi-b', 'pi-durable', 'p-anthropic::claude-audit-200k', 'Turn 4: summarize findings')
    const hitAfterSwitchNext = generationSamples[3].prefixHitRate!

    expect(getContextHandoffPart(messages.getSessionMessage('s-tc01', t3.user.id).data.parts ?? [])?.data.mode).toBe(
      'native_reuse'
    )
    expect(remoteCountSamples).toHaveLength(0)
    expect(hitSameAgent).toBeGreaterThan(0.85)
    expect(hitAfterSwitchNext).toBeGreaterThan(0.85)

    auditRows.push({
      id: 'TC-01',
      scenario: 'Pi(M1) -> Pi-B(M1) native_reuse',
      handoffMode: 'native_reuse',
      window: '200K',
      remoteCounts: remoteCountSamples.length,
      inputTokens: generationSamples.map((s) => s.inputTokens).join('→'),
      windowPct: `${((generationSamples.at(-1)!.inputTokens / 200_000) * 100).toFixed(1)}%`,
      wireKB: `${(generationSamples.at(-1)!.wireBytes / 1024).toFixed(1)}KB`,
      kvHitRates: `${fmtPct(hitSameAgent)} / sw:${fmtPct(hitAfterSwitch)} / next:${fmtPct(hitAfterSwitchNext)}`,
      notes: 'Same-backend native_reuse; system instructions change shifts prefix once, next turn recovers cache'
    })
  })

  // =========================================================================
  // TC-02: Real Pi Durable (M1) -> Real Claude Code CLI (M1) -> Pi Durable (M1)
  // =========================================================================
  it.skipIf(!claudeExecutable)(
    'TC-02: Real Pi Durable <-> Real Claude Code CLI full + delta round-trip with wire KV prefix verification',
    async () => {
      seedAgent('pi-1', 'pi-durable', 'p-anthropic::claude-audit-200k', 'Pi One', 'Pi assistant')
      seedAgent('cc-1', 'claude-code', 'p-anthropic::claude-audit-200k', 'Claude Code', 'CC assistant')
      seedSession('s-tc02', 'pi-1')

      await runRealTurn(
        's-tc02',
        'pi-1',
        'pi-durable',
        'p-anthropic::claude-audit-200k',
        '初始需求：排查订单支付超时并保留关键结论。'
      )
      await runRealTurn(
        's-tc02',
        'pi-1',
        'pi-durable',
        'p-anthropic::claude-audit-200k',
        '补充：重点关注重试幂等与数据库连接池。'
      )
      const piTurn2Hit = generationSamples[1].prefixHitRate!

      // Switch to real Claude Code CLI -> full handoff
      await lifecycle.reassignSession('s-tc02', { agentId: 'cc-1' })
      const beforeCcIdx = generationSamples.length
      const ccTurn1 = await runRealTurn(
        's-tc02',
        'cc-1',
        'claude-code',
        'p-anthropic::claude-audit-200k',
        '请基于历史继续定位连接池耗尽问题。'
      )
      const ccTurn2 = await runRealTurn(
        's-tc02',
        'cc-1',
        'claude-code',
        'p-anthropic::claude-audit-200k',
        '给出最小修复方案。'
      )

      expect(
        getContextHandoffPart(messages.getSessionMessage('s-tc02', ccTurn1.user.id).data.parts ?? [])?.data.mode
      ).toBe('full')
      const ccSamples = generationSamples.slice(beforeCcIdx)
      expect(ccSamples.length).toBeGreaterThanOrEqual(2)
      expect(ccSamples[0].canonicalPrompt).toContain('排查订单支付超时')
      const ccTurn2Hit = ccSamples.at(-1)!.prefixHitRate!
      expect(ccTurn2Hit).toBeGreaterThan(0.7)

      // Switch back to Pi Durable -> delta handoff (only CC turns appended!)
      await lifecycle.reassignSession('s-tc02', { agentId: 'pi-1' })
      const beforePiBackIdx = generationSamples.length
      const piBack1 = await runRealTurn(
        's-tc02',
        'pi-1',
        'pi-durable',
        'p-anthropic::claude-audit-200k',
        '回到 Pi：总结前面 Claude Code 的结论。'
      )
      const piBack2 = await runRealTurn(
        's-tc02',
        'pi-1',
        'pi-durable',
        'p-anthropic::claude-audit-200k',
        '最后确认下上线检查清单。'
      )

      expect(
        getContextHandoffPart(messages.getSessionMessage('s-tc02', piBack1.user.id).data.parts ?? [])?.data.mode
      ).toBe('delta')
      // Exclude any trailing async Claude Code background request (e.g. title/summary) that arrived after reassign.
      const piBackSamples = generationSamples
        .slice(beforePiBackIdx)
        .filter((s) => !s.canonicalPrompt.includes('x-anthropic-billing-header'))
      expect(piBackSamples.length).toBeGreaterThanOrEqual(2)
      expect(piBackSamples[0].canonicalPrompt).toContain('连接池耗尽问题')
      expect(piBackSamples[0].canonicalPrompt).toContain('最小修复方案')
      expect(piBackSamples[0].canonicalPrompt).not.toContain('data-handoff')
      const piBackNextHit =
        tokenizer.count(longestCommonPrefixChars(piBackSamples[0].canonicalPrompt, piBackSamples[1].canonicalPrompt)) /
        Math.max(1, piBackSamples[1].inputTokens)
      expect(piBackNextHit).toBeGreaterThan(0.85)
      expect(ccTurn2.reply.id).toBeTruthy()
      expect(piBack2.reply.id).toBeTruthy()

      // Compare Pi turn 2 prefix against Pi back turn 1 (proves Pi's prior KV prefix is 100% preserved across delta sync)
      const piOldPrompt = generationSamples[1].canonicalPrompt
      const piBackPrompt = piBackSamples[0].canonicalPrompt
      const piOldPreservedTokens = tokenizer.count(longestCommonPrefixChars(piOldPrompt, piBackPrompt))
      const piOldPreservedRatio = piOldPreservedTokens / Math.max(1, generationSamples[1].inputTokens)
      expect(piOldPreservedRatio).toBeGreaterThan(0.95)

      auditRows.push({
        id: 'TC-02',
        scenario: 'Pi(M1) -> Real CC(M1) -> Pi(M1)',
        handoffMode: 'full + delta',
        window: '200K',
        remoteCounts: remoteCountSamples.length,
        inputTokens: `pi:${generationSamples[1].inputTokens} cc:${ccSamples[0].inputTokens}→${ccSamples.at(-1)!.inputTokens} back:${piBackSamples[0].inputTokens}→${piBackSamples[1].inputTokens}`,
        windowPct: `${((piBackSamples[1].inputTokens / 200_000) * 100).toFixed(1)}%`,
        wireKB: `${(piBackSamples[1].wireBytes / 1024).toFixed(1)}KB`,
        kvHitRates: `pi2:${fmtPct(piTurn2Hit)} cc2:${fmtPct(ccTurn2Hit)} piBackOld:${fmtPct(piOldPreservedRatio)} piBack2:${fmtPct(piBackNextHit)}`,
        notes: 'Real Claude Code CLI + Pi Durable SQLite round-trip; Pi prefix preserved >95% across delta'
      })
    }
  )

  // =========================================================================
  // TC-03: Ping-pong A -> B -> A -> B -> A on OpenAI Responses (M2 256K) + ACP Local
  // =========================================================================
  it('TC-03: Ping-pong Pi(M2 Responses 256K) <-> Local ACP across 2 cycles with /responses/input_tokens', async () => {
    const localPrompts: Array<{ text: string; imageCount: number }> = []
    registerLocalAcpFixtureDriver(localPrompts)
    seedAgent('pi-resp', 'pi-durable', 'p-openai-resp::gpt5-audit-256k', 'Pi GPT5')
    seedAgent('loc-acp', 'local', 'p-openai-resp::gpt5-audit-256k', 'Local ACP')
    seedSession('s-tc03', 'pi-resp')

    await runRealTurn(
      's-tc03',
      'pi-resp',
      'pi-durable',
      'p-openai-resp::gpt5-audit-256k',
      'Cycle 1 on Pi: design API schema'
    )
    const pi1Prompt = generationSamples[0].canonicalPrompt

    // Switch 1: Pi -> Local (full)
    await lifecycle.reassignSession('s-tc03', { agentId: 'loc-acp' })
    await runRealTurn(
      's-tc03',
      'loc-acp',
      'local',
      'p-openai-resp::gpt5-audit-256k',
      'Cycle 1 on Local: implement handler'
    )
    expect(localPrompts[0].text).toContain('design API schema')

    // Switch 2: Local -> Pi (delta #1)
    await lifecycle.reassignSession('s-tc03', { agentId: 'pi-resp' })
    await runRealTurn(
      's-tc03',
      'pi-resp',
      'pi-durable',
      'p-openai-resp::gpt5-audit-256k',
      'Cycle 2 on Pi: review handler'
    )
    const pi2Prompt = generationSamples[1].canonicalPrompt
    expect(pi2Prompt).toContain('implement handler')
    const hit1 = tokenizer.count(longestCommonPrefixChars(pi1Prompt, pi2Prompt)) / generationSamples[0].inputTokens
    expect(hit1).toBeGreaterThan(0.9)

    // Switch 3: Pi -> Local (delta #2)
    await lifecycle.reassignSession('s-tc03', { agentId: 'loc-acp' })
    await runRealTurn(
      's-tc03',
      'loc-acp',
      'local',
      'p-openai-resp::gpt5-audit-256k',
      'Cycle 2 on Local: add error handling'
    )
    expect(localPrompts[1].text).toContain('review handler')

    // Switch 4: Local -> Pi (delta #3 — distinct requestId per userMessageId!)
    await lifecycle.reassignSession('s-tc03', { agentId: 'pi-resp' })
    await runRealTurn(
      's-tc03',
      'pi-resp',
      'pi-durable',
      'p-openai-resp::gpt5-audit-256k',
      'Cycle 3 on Pi: final sign-off'
    )
    const pi3Prompt = generationSamples[2].canonicalPrompt
    expect(pi3Prompt).toContain('add error handling')
    const hit2 = tokenizer.count(longestCommonPrefixChars(pi2Prompt, pi3Prompt)) / generationSamples[1].inputTokens
    expect(hit2).toBeGreaterThan(0.9)

    auditRows.push({
      id: 'TC-03',
      scenario: 'Pi(M2) <-> Local ACP x2 ping-pong',
      handoffMode: 'full + delta×3',
      window: '256K',
      remoteCounts: remoteCountSamples.length,
      inputTokens: generationSamples.map((s) => s.inputTokens).join('→'),
      windowPct: `${((generationSamples.at(-1)!.inputTokens / 256_000) * 100).toFixed(1)}%`,
      wireKB: `${(generationSamples.at(-1)!.wireBytes / 1024).toFixed(1)}KB`,
      kvHitRates: `back1:${fmtPct(hit1)} back2:${fmtPct(hit2)}`,
      notes: 'Multi-cycle syncDelta never deduplicated; Pi Responses prefix preserved >90% every return'
    })
  })

  // =========================================================================
  // TC-04: No-op switch A -> B (no send) -> A preserves warm connection & 100% cache
  // =========================================================================
  it('TC-04: Reassign A -> B (unsent) -> A keeps warm connection with zero history injection and >90% KV cache', async () => {
    seedAgent('pi-warm', 'pi-durable', 'p-openai-resp::gpt5-audit-256k', 'Pi Warm')
    seedAgent('cc-unused', 'claude-code', 'p-anthropic::claude-audit-200k', 'CC Unused')
    seedSession('s-tc04', 'pi-warm')

    await runRealTurn(
      's-tc04',
      'pi-warm',
      'pi-durable',
      'p-openai-resp::gpt5-audit-256k',
      'Warm turn 1: keep cache hot'
    )
    await lifecycle.reassignSession('s-tc04', { agentId: 'cc-unused' })
    await lifecycle.reassignSession('s-tc04', { agentId: 'pi-warm' })
    const t2 = await runRealTurn(
      's-tc04',
      'pi-warm',
      'pi-durable',
      'p-openai-resp::gpt5-audit-256k',
      'Warm turn 2: continue'
    )

    expect(getContextHandoffPart(messages.getSessionMessage('s-tc04', t2.user.id).data.parts ?? [])).toBeUndefined()
    expect(generationSamples[1].prefixHitRate!).toBeGreaterThan(0.9)

    auditRows.push({
      id: 'TC-04',
      scenario: 'Pi(M2) -> CC(unsent) -> Pi(M2)',
      handoffMode: 'none (warm)',
      window: '256K',
      remoteCounts: remoteCountSamples.length,
      inputTokens: `${generationSamples[0].inputTokens}→${generationSamples[1].inputTokens}`,
      windowPct: `${((generationSamples[1].inputTokens / 256_000) * 100).toFixed(1)}%`,
      wireKB: `${(generationSamples[1].wireBytes / 1024).toFixed(1)}KB`,
      kvHitRates: fmtPct(generationSamples[1].prefixHitRate),
      notes: 'Zero handoff, warm connection preserved'
    })
  })

  // =========================================================================
  // TC-05: Large CJK history -> Small 32K Chat Completions (no remote count)
  // =========================================================================
  it('TC-05: Large CJK conversation handed off to 32K Chat Completions dynamically caps at 8K tokens with head+tail preserved', async () => {
    seedAgent('pi-32k', 'pi-durable', 'p-chat-32k::deepseek-audit-32k', 'Pi 32K')
    seedSession('s-tc05', 'pi-32k')

    // Seed 18 turns of dense Chinese history (~36K CJK chars) from a prior backend/import
    messages.saveMessage({
      sessionId: 's-tc05',
      message: {
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'HEAD_CJK_GOAL：重构结算系统核心账务表' }] }
      }
    })
    for (let i = 0; i < 18; i += 1) {
      messages.saveMessage({
        sessionId: 's-tc05',
        message: {
          role: 'user',
          status: 'success',
          data: {
            parts: [
              { type: 'text', text: `第${i}轮问题：${'请核对分布式事务与账务对账逻辑并检查边界异常。'.repeat(28)}` }
            ]
          }
        }
      })
      messages.saveMessage({
        sessionId: 's-tc05',
        message: {
          role: 'assistant',
          status: 'success',
          data: {
            parts: [
              {
                type: 'text',
                text: `第${i}轮结论：${'已核验幂等键、冲正流水与定时对账任务，未发现资金缺口。'.repeat(28)}`
              }
            ]
          }
        }
      })
    }

    await runRealTurn('s-tc05', 'pi-32k', 'pi-durable', 'p-chat-32k::deepseek-audit-32k', '继续输出最终上线步骤')
    await runRealTurn('s-tc05', 'pi-32k', 'pi-durable', 'p-chat-32k::deepseek-audit-32k', '确认回滚脚本')

    expect(remoteCountSamples).toHaveLength(0) // chat/completions skips remote count
    const req1 = generationSamples[0]
    const req2 = generationSamples[1]
    expect(req1.inputTokens).toBeLessThan(20_000) // safely inside 32K window (system + <=8K handoff)
    expect(req1.canonicalPrompt).toContain('HEAD_CJK_GOAL')
    expect(req1.canonicalPrompt).toContain('[Earlier turns omitted due to handoff context budget]')
    expect(req1.canonicalPrompt).toContain('第17轮结论')
    expect(req1.canonicalPrompt).not.toContain('第5轮结论')
    expect(req2.prefixHitRate!).toBeGreaterThan(0.9)

    auditRows.push({
      id: 'TC-05',
      scenario: '36K CJK history -> Pi(M3 32K Chat)',
      handoffMode: 'full (8K cap)',
      window: '32K',
      remoteCounts: remoteCountSamples.length,
      inputTokens: `${req1.inputTokens}→${req2.inputTokens}`,
      windowPct: `${((req1.inputTokens / 32_000) * 100).toFixed(1)}%`,
      wireKB: `${(req1.wireBytes / 1024).toFixed(1)}KB`,
      kvHitRates: `t2:${fmtPct(req2.prefixHitRate)}`,
      notes: '0 remote counts; 25% cap=8K enforced on dense CJK; head+tail kept, middle omitted'
    })
  })

  // =========================================================================
  // TC-06: Tiny 16K window high-water delta protects KV cache from compaction
  // =========================================================================
  it('TC-06: 16K model near 75% occupancy tightens delta handoff to preserve headroom and avoid cache-busting compaction', async () => {
    const localPrompts: Array<{ text: string; imageCount: number }> = []
    registerLocalAcpFixtureDriver(localPrompts)
    seedAgent('pi-16k', 'pi-durable', 'p-local-16k::ollama-audit-16k', 'Pi 16K')
    seedAgent('loc-big', 'local', 'p-openai-resp::gpt5-audit-256k', 'Local Big')
    seedSession('s-tc06', 'pi-16k')

    // Build up native context on 16K model (~8K-10K tokens)
    nextReplyFactory = () => 'Native reply padding '.repeat(140)
    await runRealTurn('s-tc06', 'pi-16k', 'pi-durable', 'p-local-16k::ollama-audit-16k', 'Seed prompt '.repeat(120))
    await runRealTurn('s-tc06', 'pi-16k', 'pi-durable', 'p-local-16k::ollama-audit-16k', 'Second prompt '.repeat(120))
    const beforeSwitchTokens = generationSamples.at(-1)!.inputTokens
    const beforeSwitchPrompt = generationSamples.at(-1)!.canonicalPrompt

    // Switch to Local and generate large delta messages
    await lifecycle.reassignSession('s-tc06', { agentId: 'loc-big' })
    await runRealTurn('s-tc06', 'loc-big', 'local', 'p-openai-resp::gpt5-audit-256k', 'Large local task '.repeat(200))
    // Add several large settled delta rows produced while on Local
    for (let i = 0; i < 6; i += 1) {
      messages.saveMessage({
        sessionId: 's-tc06',
        message: {
          role: 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text', text: `DELTA_MID_${i}_` + 'verbose log output '.repeat(180) }] }
        }
      })
    }
    messages.saveMessage({
      sessionId: 's-tc06',
      message: {
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'DELTA_LATEST_DECISION: ship patch v2' }] }
      }
    })

    // Switch back to 16K Pi Durable -> delta must stay strictly within 16K window & keep old prefix intact
    nextReplyFactory = () => 'OK'
    await lifecycle.reassignSession('s-tc06', { agentId: 'pi-16k' })
    await runRealTurn('s-tc06', 'pi-16k', 'pi-durable', 'p-local-16k::ollama-audit-16k', 'Back on 16K: proceed')
    const afterBack = generationSamples.at(-1)!
    const preservedRatio =
      tokenizer.count(longestCommonPrefixChars(beforeSwitchPrompt, afterBack.canonicalPrompt)) /
      Math.max(1, beforeSwitchTokens)

    expect(afterBack.inputTokens).toBeLessThan(16_000)
    expect(afterBack.canonicalPrompt).toContain('DELTA_LATEST_DECISION')
    expect(preservedRatio).toBeGreaterThan(0.85)

    auditRows.push({
      id: 'TC-06',
      scenario: 'Pi(M5 16K) -> Local -> Pi(M5 16K)',
      handoffMode: 'delta (headroom)',
      window: '16K',
      remoteCounts: remoteCountSamples.length,
      inputTokens: `${beforeSwitchTokens}→${afterBack.inputTokens}`,
      windowPct: `${((afterBack.inputTokens / 16_000) * 100).toFixed(1)}%`,
      wireKB: `${(afterBack.wireBytes / 1024).toFixed(1)}KB`,
      kvHitRates: `oldPrefix:${fmtPct(preservedRatio)}`,
      notes: 'Delta tightened under 16K ceiling; old native prefix preserved without overflow'
    })
  })

  // =========================================================================
  // TC-07: Remote count calibration & failure fallback across Anthropic / Gemini / OpenAI Responses
  // =========================================================================
  it('TC-07: Remote count calibration (Anthropic 1.45x, Gemini, OpenAI Responses) and graceful local fallback on 502/404', async () => {
    seedAgent('pi-m1', 'pi-durable', 'p-anthropic::claude-audit-200k', 'Pi M1')
    seedSession('s-tc07', 'pi-m1')

    for (let i = 0; i < 10; i += 1) {
      messages.saveMessage({
        sessionId: 's-tc07',
        message: {
          role: 'user',
          status: 'success',
          data: { parts: [{ type: 'text', text: `中文问题${i}：` + '详细分析性能瓶颈与缓存命中率。'.repeat(20) }] }
        }
      })
      messages.saveMessage({
        sessionId: 's-tc07',
        message: {
          role: 'assistant',
          status: 'success',
          data: {
            parts: [{ type: 'text', text: `中文答复${i}：` + '已定位前缀抖动并给出稳定序列化方案。'.repeat(20) }]
          }
        }
      })
    }
    const anchor = messages.saveMessage({
      sessionId: 's-tc07',
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'trigger' }] } }
    })

    const getTarget = (providerId: string, modelId: string) => ({
      provider: providerService.getByProviderId(providerId),
      model: modelService.findByIdTx(dbh.db, `${providerId}::${modelId}`)!
    })

    // 7a: Anthropic remote 1.45x calibration
    countPolicy = { anthropicScale: 1.45 }
    const m1 = getTarget('p-anthropic', 'claude-audit-200k')
    const hAnthropic = await readSessionHistory('s-tc07', anchor.id, undefined, false, {
      maxTokens: 600,
      targetModel: m1
    })
    const textA = hAnthropic?.[0].type === 'text' ? hAnthropic[0].text : ''
    expect(Math.ceil(tokenizer.count(textA) * 1.45)).toBeLessThanOrEqual(600)
    expect(remoteCountSamples.filter((r) => r.path === '/v1/messages/count_tokens')).toHaveLength(1)

    // 7b: Gemini remote + 502 fallback
    countPolicy = { geminiScale: 1.3 }
    const m4 = getTarget('p-gemini', 'gemini-audit-1m')
    const hGemOk = await readSessionHistory('s-tc07', anchor.id, undefined, false, { maxTokens: 600, targetModel: m4 })
    expect(Math.ceil(tokenizer.count(hGemOk?.[0].type === 'text' ? hGemOk[0].text : '') * 1.3)).toBeLessThanOrEqual(600)

    countPolicy = { geminiFailStatus: 502 }
    const hGemFallback = await readSessionHistory('s-tc07', anchor.id, undefined, false, {
      maxTokens: 600,
      targetModel: m4
    })
    expect(
      Math.ceil(tokenizer.count(hGemFallback?.[0].type === 'text' ? hGemFallback[0].text : '') * 1.25)
    ).toBeLessThanOrEqual(600)

    // 7c: OpenAI Responses remote + 404 fallback
    countPolicy = { openaiResponsesScale: 1.15 }
    const m2 = getTarget('p-openai-resp', 'gpt5-audit-256k')
    const hRespOk = await readSessionHistory('s-tc07', anchor.id, undefined, false, { maxTokens: 600, targetModel: m2 })
    expect(Math.ceil(tokenizer.count(hRespOk?.[0].type === 'text' ? hRespOk[0].text : '') * 1.15)).toBeLessThanOrEqual(
      600
    )

    countPolicy = { openaiResponsesFailStatus: 404 }
    const hRespFallback = await readSessionHistory('s-tc07', anchor.id, undefined, false, {
      maxTokens: 600,
      targetModel: m2
    })
    expect(tokenizer.count(hRespFallback?.[0].type === 'text' ? hRespFallback[0].text : '')).toBeLessThanOrEqual(600)

    auditRows.push({
      id: 'TC-07',
      scenario: 'Remote count (M1/M2/M4) + 502/404 fallback',
      handoffMode: 'full (600 cap)',
      window: '200K/256K/1M',
      remoteCounts: remoteCountSamples.length,
      inputTokens: `A:${tokenizer.count(textA)} G:${tokenizer.count(hGemOk?.[0].type === 'text' ? hGemOk[0].text : '')} R:${tokenizer.count(hRespOk?.[0].type === 'text' ? hRespOk[0].text : '')}`,
      windowPct: '<1%',
      wireKB: 'n/a',
      kvHitRates: 'n/a',
      notes: '1 remote count per handoff; 502/404 silently fell back to local o200k (+1.25x for Anthropic/Gemini)'
    })
  })

  // =========================================================================
  // TC-08: Multimodal image-heavy history handoff keeps wireBytes tiny
  // =========================================================================
  it('TC-08: 8 historical images (file:// + inline base64) hand off as path-only text without wireBytes bloat', async () => {
    seedAgent('pi-gem', 'pi-durable', 'p-gemini::gemini-audit-1m', 'Pi Gemini')
    seedSession('s-tc08', 'pi-gem')

    const imgFiles: string[] = []
    for (let i = 0; i < 6; i += 1) {
      const p = join(tempRoot, `hist-${i}.png`)
      await writeFile(p, Buffer.alloc(64 * 1024, i + 1))
      imgFiles.push(p)
      messages.saveMessage({
        sessionId: 's-tc08',
        message: {
          role: 'user',
          status: 'success',
          data: {
            parts: [
              { type: 'text', text: `Screenshot ${i}` },
              { type: 'file', url: pathToFileURL(p).href, filename: `hist-${i}.png`, mediaType: 'image/png' }
            ]
          }
        }
      })
    }
    // Plus 2 inline base64 images (~120KB each)
    for (let i = 0; i < 2; i += 1) {
      messages.saveMessage({
        sessionId: 's-tc08',
        message: {
          role: 'assistant',
          status: 'success',
          data: {
            parts: [
              {
                type: 'file',
                url: `data:image/png;base64,${'B'.repeat(120_000)}`,
                filename: `gen-${i}.png`,
                mediaType: 'image/png'
              },
              { type: 'text', text: `Generated chart ${i}` }
            ]
          }
        }
      })
    }

    await runRealTurn('s-tc08', 'pi-gem', 'pi-durable', 'p-gemini::gemini-audit-1m', 'Summarize all prior screenshots')
    const req = generationSamples[0]
    expect(req.wireBytes).toBeLessThan(40_000) // 8 × ~100KB images would have been >800KB if re-inlined!
    expect(req.canonicalPrompt).toContain('hist-0.png')
    expect(req.canonicalPrompt).toContain('gen-1.png')
    expect(req.canonicalPrompt).not.toContain('BBBB'.repeat(30))

    auditRows.push({
      id: 'TC-08',
      scenario: '8 hist images (6 file + 2 base64) -> Pi(M4)',
      handoffMode: 'full (path-only)',
      window: '1M',
      remoteCounts: remoteCountSamples.length,
      inputTokens: String(req.inputTokens),
      windowPct: `${((req.inputTokens / 1_000_000) * 100).toFixed(2)}%`,
      wireKB: `${(req.wireBytes / 1024).toFixed(1)}KB`,
      kvHitRates: 'cold',
      notes: 'Zero historical base64 replayed; all 8 attachments referenced cleanly by path/metadata'
    })
  })

  // =========================================================================
  // TC-09: Single giant assistant turn (35 tools + 40KB write_file + thinkingSignature + #27516)
  // =========================================================================
  it('TC-09: Single oversized assistant turn omits middle steps instead of dropping the turn, with zero signature leaks or #27516 crash', async () => {
    seedAgent('pi-32k-t9', 'pi-durable', 'p-chat-32k::deepseek-audit-32k', 'Pi 32K')
    seedSession('s-tc09', 'pi-32k-t9')

    messages.saveMessage({
      sessionId: 's-tc09',
      message: {
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Refactor the billing module' }] }
      }
    })
    messages.saveMessage({
      sessionId: 's-tc09',
      message: {
        role: 'assistant',
        status: 'success',
        data: {
          parts: [
            { type: 'step-start' },
            {
              type: 'reasoning',
              text: 'THINK_HEAD ' + 'reasoning '.repeat(1_000) + ' THINK_TAIL',
              state: 'done',
              providerMetadata: { pi: { thinkingSignature: 'SECRET_SIG_DO_NOT_LEAK' } }
            },
            {
              type: 'dynamic-tool',
              toolCallId: 'call-write',
              toolName: 'write_file',
              state: 'output-available',
              input: {
                path: 'src/billing.ts',
                content: 'WRITE_HEAD\n' + 'const x = 1;\n'.repeat(3_500) + '\nWRITE_TAIL'
              },
              output: 'written'
            },
            {
              type: 'dynamic-tool',
              toolCallId: 'call-err',
              toolName: 'bash',
              state: 'output-error',
              input: { command: 'pnpm test' },
              errorText: undefined as unknown as string
            },
            ...Array.from({ length: 35 }, (_, i) => ({
              type: 'dynamic-tool' as const,
              toolCallId: `tool-${i}`,
              toolName: 'grep',
              state: 'output-available' as const,
              input: { q: `query_${i}` },
              output: `OUT_${i}_` + 'match line '.repeat(120)
            })),
            { type: 'text', text: 'GIANT_TURN_FINAL_ANSWER: billing refactor verified.' }
          ]
        }
      }
    })

    await runRealTurn(
      's-tc09',
      'pi-32k-t9',
      'pi-durable',
      'p-chat-32k::deepseek-audit-32k',
      'Now write the PR description'
    )
    const req = generationSamples[0]
    expect(req.inputTokens).toBeLessThan(20_000)
    expect(req.canonicalPrompt).toContain('GIANT_TURN_FINAL_ANSWER')
    expect(req.canonicalPrompt).toContain('[Middle steps omitted due to handoff context budget]')
    expect(req.canonicalPrompt).not.toContain('SECRET_SIG_DO_NOT_LEAK')
    expect(req.canonicalPrompt).not.toContain('step-start')

    auditRows.push({
      id: 'TC-09',
      scenario: 'Single 35-tool + 40KB input turn -> Pi(M3 32K)',
      handoffMode: 'full (single-turn trim)',
      window: '32K',
      remoteCounts: remoteCountSamples.length,
      inputTokens: String(req.inputTokens),
      windowPct: `${((req.inputTokens / 32_000) * 100).toFixed(1)}%`,
      wireKB: `${(req.wireBytes / 1024).toFixed(1)}KB`,
      kvHitRates: 'cold',
      notes: '#27516 safe; newest turn kept head+tail with middle steps omitted; 0 signature/UI noise'
    })
  })

  // =========================================================================
  // TC-10: 50-turn session across /clear + lazy hydration check (#29909)
  // =========================================================================
  it('TC-10: 50-turn history across /clear isolates pre-clear rows and avoids hydrating omitted middle tool outputs', async () => {
    seedAgent('pi-t10', 'pi-durable', 'p-chat-32k::deepseek-audit-32k', 'Pi 32K')
    seedSession('s-tc10', 'pi-t10')

    for (let i = 0; i < 15; i += 1) {
      messages.saveMessage({
        sessionId: 's-tc10',
        message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: `PRE_CLEAR_SECRET_${i}` }] } }
      })
    }
    messages.saveMessage({
      sessionId: 's-tc10',
      message: { role: 'system', status: 'success', data: { parts: [{ type: 'data-clear', data: {} }] } }
    })
    messages.saveMessage({
      sessionId: 's-tc10',
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'POST_CLEAR_HEAD_ANCHOR' }] } }
    })
    for (let i = 0; i < 35; i += 1) {
      const msg = messages.saveMessage({
        sessionId: 's-tc10',
        message: {
          role: 'assistant',
          status: 'success',
          data: {
            parts: [{ type: 'text', text: `POST_CLEAR_REPLY_${i}_` + `step-${i}-alpha-beta-gamma-delta `.repeat(45) }]
          }
        }
      })
      const toolPart = {
        type: 'dynamic-tool' as const,
        toolCallId: `deferred-${i}`,
        toolName: 'read_file',
        state: 'output-available' as const,
        input: { path: `f${i}.ts` },
        output: {
          $deferredToolResult: {
            topicId: 'agent-session:s-tc10',
            messageId: msg.id,
            toolCallId: `deferred-${i}`,
            partId: `p-${i}`
          }
        }
      }
      messages.saveMessage({
        sessionId: 's-tc10',
        message: {
          id: msg.id,
          role: 'assistant',
          status: 'success',
          data: {
            parts: [
              toolPart,
              { type: 'text', text: `POST_CLEAR_REPLY_${i}_` + `step-${i}-alpha-beta-gamma-delta `.repeat(45) }
            ]
          }
        }
      })
      dbh.db
        .insert(agentSessionToolOutputTable)
        .values({
          sessionId: 's-tc10',
          messageId: msg.id,
          toolCallId: `deferred-${i}`,
          partId: `p-${i}`,
          output: `DEFERRED_BODY_${i}_` + 'z'.repeat(2_000)
        })
        .run()
    }

    await runRealTurn('s-tc10', 'pi-t10', 'pi-durable', 'p-chat-32k::deepseek-audit-32k', 'Wrap up post-clear work')
    const req = generationSamples[0]
    expect(req.canonicalPrompt).not.toContain('PRE_CLEAR_SECRET_')
    expect(req.canonicalPrompt).toContain('POST_CLEAR_HEAD_ANCHOR')
    expect(req.canonicalPrompt).toContain('POST_CLEAR_REPLY_34_')
    expect(req.canonicalPrompt).toContain('DEFERRED_BODY_34_')
    expect(req.canonicalPrompt).not.toContain('POST_CLEAR_REPLY_10_')
    expect(req.canonicalPrompt).not.toContain('DEFERRED_BODY_10_')

    auditRows.push({
      id: 'TC-10',
      scenario: '50-turn across /clear + deferred outputs -> M3',
      handoffMode: 'full (lazy)',
      window: '32K',
      remoteCounts: remoteCountSamples.length,
      inputTokens: String(req.inputTokens),
      windowPct: `${((req.inputTokens / 32_000) * 100).toFixed(1)}%`,
      wireKB: `${(req.wireBytes / 1024).toFixed(1)}KB`,
      kvHitRates: 'cold',
      notes: 'Zero pre-clear leak; middle deferred outputs skipped; post-clear head + tail retained'
    })
  })

  // =========================================================================
  // TC-11: Legacy oversized cherry.reference-context self-heal (#27052) + KV recovery
  // =========================================================================
  it('TC-11: Oversized legacy cherry.reference-context self-heals on turn submit and restores >90% KV cache on subsequent turns (#27052)', async () => {
    seedAgent('pi-legacy', 'pi-durable', 'p-chat-32k::deepseek-audit-32k', 'Pi Legacy 32K')
    seedSession('s-tc11', 'pi-legacy')

    // Start a real Pi Durable session, then inject an oversized legacy cherry.reference-context (>50% of 32K window)
    await runRealTurn('s-tc11', 'pi-legacy', 'pi-durable', 'p-chat-32k::deepseek-audit-32k', 'Bootstrap')
    const ctxRow = dbh.db
      .select()
      .from(agentSessionContextTable)
      .where(eq(agentSessionContextTable.sessionId, 's-tc11'))
      .get()!
    expect(ctxRow.status).toBe('active')

    // Inject a 90KB (~22K token > 50% of 32K window) reference entry via syncDelta to simulate a pre-fix oversized entry
    const liveConn = livePiConnections.get('s-tc11')
    const oversized =
      'LEGACY_HEAD_ANCHOR\n' +
      'old log bloat '.repeat(3_500) +
      '\nLEGACY_MIDDLE_BLOAT_MARKER\n' +
      'more old bloat '.repeat(3_500) +
      '\nLEGACY_TAIL_DECISION'
    await liveConn!.handle!.durable.syncDelta('legacy-oversized-entry', oversized)

    // Turn 2 triggers self-heal before sending to model; Turn 3 verifies KV cache stabilizes after repair
    await runRealTurn('s-tc11', 'pi-legacy', 'pi-durable', 'p-chat-32k::deepseek-audit-32k', 'Recover and continue')
    const repairedReq = generationSamples[1]
    await runRealTurn('s-tc11', 'pi-legacy', 'pi-durable', 'p-chat-32k::deepseek-audit-32k', 'Follow-up after repair')
    const postRepairReq = generationSamples[2]

    expect(repairedReq.inputTokens).toBeLessThan(20_000)
    expect(repairedReq.canonicalPrompt).toContain('LEGACY_HEAD_ANCHOR')
    expect(repairedReq.canonicalPrompt).toContain('LEGACY_TAIL_DECISION')
    expect(repairedReq.canonicalPrompt).not.toContain('LEGACY_MIDDLE_BLOAT_MARKER')
    expect(postRepairReq.prefixHitRate!).toBeGreaterThan(0.9)

    auditRows.push({
      id: 'TC-11',
      scenario: '#27052 22K legacy ref on 32K Pi -> self-heal',
      handoffMode: 'repair ContextEdit',
      window: '32K',
      remoteCounts: remoteCountSamples.length,
      inputTokens: `${generationSamples[0].inputTokens}→${repairedReq.inputTokens}→${postRepairReq.inputTokens}`,
      windowPct: `${((postRepairReq.inputTokens / 32_000) * 100).toFixed(1)}%`,
      wireKB: `${(postRepairReq.wireBytes / 1024).toFixed(1)}KB`,
      kvHitRates: `postRepair:${fmtPct(postRepairReq.prefixHitRate)}`,
      notes: 'Legacy 22K ref auto-trimmed (head+tail); next turn KV cache recovered >90%'
    })
  })

  // =========================================================================
  // TC-12: Healthy session baseline — zero repair churn & sustained KV cache across 4 turns
  // =========================================================================
  it('TC-12: Healthy 200K Pi Durable session after handoff maintains >90% KV cache across 4 consecutive turns', async () => {
    seedAgent('pi-healthy', 'pi-durable', 'p-anthropic::claude-audit-200k', 'Pi Healthy')
    seedSession('s-tc12', 'pi-healthy')

    // Seed normal 4-turn prior history
    for (let i = 0; i < 4; i += 1) {
      messages.saveMessage({
        sessionId: 's-tc12',
        message: {
          role: 'user',
          status: 'success',
          data: { parts: [{ type: 'text', text: `Prior turn ${i}: architecture constraint ${i}.` }] }
        }
      })
      messages.saveMessage({
        sessionId: 's-tc12',
        message: {
          role: 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text', text: `Prior answer ${i}: acknowledged.` }] }
        }
      })
    }

    await runRealTurn('s-tc12', 'pi-healthy', 'pi-durable', 'p-anthropic::claude-audit-200k', 'Turn 1 after handoff')
    await runRealTurn('s-tc12', 'pi-healthy', 'pi-durable', 'p-anthropic::claude-audit-200k', 'Turn 2 continue')
    await runRealTurn('s-tc12', 'pi-healthy', 'pi-durable', 'p-anthropic::claude-audit-200k', 'Turn 3 continue')
    await runRealTurn('s-tc12', 'pi-healthy', 'pi-durable', 'p-anthropic::claude-audit-200k', 'Turn 4 continue')

    const hits = generationSamples.slice(1).map((s) => s.prefixHitRate!)
    for (const h of hits) expect(h).toBeGreaterThan(0.9)
    expect(generationSamples.at(-1)!.canonicalPrompt).not.toContain('Middle of oversized reference history omitted')

    auditRows.push({
      id: 'TC-12',
      scenario: 'Healthy Pi(M1 200K) 4-turn baseline',
      handoffMode: 'full -> reuse×3',
      window: '200K',
      remoteCounts: remoteCountSamples.length,
      inputTokens: generationSamples.map((s) => s.inputTokens).join('→'),
      windowPct: `${((generationSamples.at(-1)!.inputTokens / 200_000) * 100).toFixed(1)}%`,
      wireKB: `${(generationSamples.at(-1)!.wireBytes / 1024).toFixed(1)}KB`,
      kvHitRates: hits.map((h) => fmtPct(h)).join(' / '),
      notes: 'Zero repair churn; sustained >90% prefix KV cache across all follow-up turns'
    })
  })

  // =========================================================================
  // TC-13: Real Pi Durable /compact -> cross-runtime handoff preserves unsummarized retained suffix
  // =========================================================================
  it('TC-13: Real Pi Durable compaction records verified firstKeptMessageId and cross-runtime handoff preserves the unsummarized suffix', async () => {
    const localPrompts: Array<{ text: string; imageCount: number }> = []
    registerLocalAcpFixtureDriver(localPrompts)
    seedAgent('pi-compact-cp', 'pi-durable', 'p-anthropic::claude-audit-200k', 'Pi Compact CP')
    seedAgent('loc-after-compact', 'local', 'p-anthropic::claude-audit-200k', 'Local After Compact')
    seedSession('s-tc13', 'pi-compact-cp')

    // Build enough native history (> Pi's 20K default keepRecentTokens) so real Pi Durable /compact summarizes early turns and keeps recent ones.
    const pad = 'diagnostic log trace line for compaction cut selection '.repeat(900)
    nextReplyFactory = (sample) => {
      if (sample.canonicalPrompt.includes('summarize') || sample.canonicalPrompt.includes('compaction')) {
        return 'REAL_COMPACTION_SUMMARY: early investigation turns summarized cleanly.'
      }
      return `Assistant analysis ${sample.index}: ${pad}`
    }
    await runRealTurn(
      's-tc13',
      'pi-compact-cp',
      'pi-durable',
      'p-anthropic::claude-audit-200k',
      `EARLY_SUMMARIZED_FACT_0 ${pad}`
    )
    await runRealTurn(
      's-tc13',
      'pi-compact-cp',
      'pi-durable',
      'p-anthropic::claude-audit-200k',
      `EARLY_SUMMARIZED_FACT_1 ${pad}`
    )
    await runRealTurn(
      's-tc13',
      'pi-compact-cp',
      'pi-durable',
      'p-anthropic::claude-audit-200k',
      `RECENT_SUFFIX_TURN_2 ${pad}`
    )
    await runRealTurn(
      's-tc13',
      'pi-compact-cp',
      'pi-durable',
      'p-anthropic::claude-audit-200k',
      'RECENT_UNSUMMARIZED_DECISION_3: preserve lock ordering in SettlementRepo.ts'
    )

    // Execute real native Pi Durable /compact
    nextReplyFactory = () => 'REAL_COMPACTION_SUMMARY: early investigation turns summarized cleanly.'
    const compactTurn = await runRealTurn(
      's-tc13',
      'pi-compact-cp',
      'pi-durable',
      'p-anthropic::claude-audit-200k',
      '/compact'
    )

    // Confirm persisted compaction anchor carries both summary and verified firstKeptMessageId
    const compactReply = messages.getSessionMessage('s-tc13', compactTurn.reply.id)
    const anchorPart = (compactReply.data.parts ?? []).find(
      (part) => part.type === 'data-compaction-anchor' && part.data.status === 'done'
    )
    expect(anchorPart?.type === 'data-compaction-anchor' ? anchorPart.data.summary : undefined).toContain(
      'REAL_COMPACTION_SUMMARY'
    )
    expect(anchorPart?.type === 'data-compaction-anchor' ? anchorPart.data.firstKeptMessageId : undefined).toBeTruthy()

    // One follow-up turn after compaction, then cross-runtime handoff to Local ACP
    nextReplyFactory = () => 'POST_COMPACT_ASSISTANT_ACK'
    await runRealTurn(
      's-tc13',
      'pi-compact-cp',
      'pi-durable',
      'p-anthropic::claude-audit-200k',
      'POST_COMPACT_FOLLOWUP: draft release notes'
    )

    await lifecycle.reassignSession('s-tc13', { agentId: 'loc-after-compact' })
    await runRealTurn('s-tc13', 'loc-after-compact', 'local', 'p-anthropic::claude-audit-200k', 'Continue on Local ACP')

    expect(localPrompts).toHaveLength(1)
    const handedOff = localPrompts[0].text
    expect(handedOff).toContain('[Compacted conversation summary]')
    expect(handedOff).toContain('REAL_COMPACTION_SUMMARY')
    expect(handedOff).toContain('RECENT_UNSUMMARIZED_DECISION_3: preserve lock ordering in SettlementRepo.ts')
    expect(handedOff).toContain('POST_COMPACT_FOLLOWUP: draft release notes')
    expect(handedOff).not.toContain('EARLY_SUMMARIZED_FACT_0')

    auditRows.push({
      id: 'TC-13',
      scenario: 'Real Pi /compact -> Local ACP handoff',
      handoffMode: 'full (verified CP)',
      window: '200K',
      remoteCounts: remoteCountSamples.length,
      inputTokens: `handoff:${tokenizer.count(handedOff)}`,
      windowPct: `${((tokenizer.count(handedOff) / 200_000) * 100).toFixed(1)}%`,
      wireKB: `${(Buffer.byteLength(handedOff, 'utf8') / 1024).toFixed(1)}KB`,
      kvHitRates: 'cross-runtime',
      notes: 'Real Pi compact() firstKeptMessageId preserved unsummarized suffix while folding early prefix'
    })
  })

  it('TC-14: Real Pi Durable manual /compact retires another backend on that branch and real return handoff folds verified summary (AC6)', async () => {
    const localPrompts: Array<{ text: string; imageCount: number }> = []
    registerLocalAcpFixtureDriver(localPrompts)
    const modelId: UniqueModelId = 'p-anthropic::claude-audit-200k'
    seedAgent('ag-loc-t14', 'local', modelId, 'Local Origin', '', 'unique-session')
    seedAgent('ag-pi-t14', 'pi-durable', modelId, 'Pi Compact')
    const sessionId = 'sess-t14'
    seedSession(sessionId, 'ag-loc-t14')

    // 1. Real Local ACP turn 1 activates hLocal1.
    await runRealTurn(sessionId, 'ag-loc-t14', 'local', modelId, 'ANCIENT_LOCAL_TURN_1: initial triage')
    const localContextsBefore = dbh.db
      .select()
      .from(agentSessionContextTable)
      .where(eq(agentSessionContextTable.sessionId, sessionId))
      .all()
      .filter((row) => row.runtimeKind === 'local')
    expect(localContextsBefore).toHaveLength(1)
    const hLocal1 = localContextsBefore[0]

    // 2. Switch to real Pi Durable, build enough native history (>20K keepRecentTokens), and execute real manual /compact.
    await lifecycle.reassignSession(sessionId, { agentId: 'ag-pi-t14' })
    const pad = 'cross backend manual compact diagnostic log trace line '.repeat(900)
    nextReplyFactory = (sample) => {
      if (sample.canonicalPrompt.includes('summarize') || sample.canonicalPrompt.includes('compaction')) {
        return 'REAL_T14_MANUAL_SUMMARY: switched payment flow to idempotency keys.'
      }
      return `Pi diagnosis ${sample.index}: ${pad}`
    }
    await runRealTurn(sessionId, 'ag-pi-t14', 'pi-durable', modelId, `EARLY_PI_TURN_0 ${pad}`)
    await runRealTurn(sessionId, 'ag-pi-t14', 'pi-durable', modelId, `EARLY_PI_TURN_1 ${pad}`)
    await runRealTurn(sessionId, 'ag-pi-t14', 'pi-durable', modelId, `RETAINED_PI_TURN_2 ${pad}`)
    await runRealTurn(
      sessionId,
      'ag-pi-t14',
      'pi-durable',
      modelId,
      'RETAINED_PI_INVARIANT_3: preserve billing idempotency key check.'
    )

    nextReplyFactory = () => 'REAL_T14_MANUAL_SUMMARY: switched payment flow to idempotency keys.'
    const compactTurn = await runRealTurn(sessionId, 'ag-pi-t14', 'pi-durable', modelId, '/compact')
    const compactParts = messages.getSessionMessage(sessionId, compactTurn.reply.id).data.parts ?? []
    const anchor = compactParts.find((part) => part.type === 'data-compaction-anchor' && part.data.status === 'done')
    expect(anchor?.type === 'data-compaction-anchor' ? anchor.data.trigger : undefined).toBe('manual')
    expect(anchor?.type === 'data-compaction-anchor' ? anchor.data.firstKeptMessageId : undefined).toBeTruthy()

    // 3. Switch back to real Local ACP: Pi's manual /compact retires hLocal1 on this branch -> fresh context + full handoff!
    await lifecycle.reassignSession(sessionId, { agentId: 'ag-loc-t14' })
    const backTurn = await runRealTurn(sessionId, 'ag-loc-t14', 'local', modelId, 'Continue on Local ACP')

    const localContextsAfter = dbh.db
      .select()
      .from(agentSessionContextTable)
      .where(eq(agentSessionContextTable.sessionId, sessionId))
      .all()
      .filter((row) => row.runtimeKind === 'local')
    expect(localContextsAfter.length).toBeGreaterThanOrEqual(2)
    expect(localContextsAfter.some((row) => row.id !== hLocal1.id && row.status === 'active')).toBe(true)
    expect(
      getContextHandoffPart(messages.getSessionMessage(sessionId, backTurn.user.id).data.parts ?? [])?.data.mode
    ).toBe('full')

    expect(localPrompts).toHaveLength(2)
    const handedText = localPrompts[1].text
    expect(handedText).toContain('[Compacted conversation summary]')
    expect(handedText).toContain('REAL_T14_MANUAL_SUMMARY: switched payment flow to idempotency keys.')
    expect(handedText).toContain('RETAINED_PI_INVARIANT_3: preserve billing idempotency key check.')
    expect(handedText).not.toContain('ANCIENT_LOCAL_TURN_1')
    expect(handedText).not.toContain('EARLY_PI_TURN_0')

    auditRows.push({
      id: 'TC-14',
      scenario: 'Real Local ACP -> Real Pi /compact -> Real Local ACP',
      handoffMode: 'full (retired A)',
      window: '200K',
      remoteCounts: remoteCountSamples.length,
      inputTokens: `handoff:${tokenizer.count(handedText)}`,
      windowPct: `${((tokenizer.count(handedText) / 200_000) * 100).toFixed(1)}%`,
      wireKB: `${(Buffer.byteLength(handedText, 'utf8') / 1024).toFixed(1)}KB`,
      kvHitRates: 'retired-by-real-manual-compact',
      notes: 'Real Pi manual /compact retired Local ACP context on branch and folded verified summary end-to-end'
    })
  })

  it('TC-15: Real large current-turn prompt + PNG image attachment tighten fresh handoff budget cleanly on real Pi Durable 32K wire payload (AC6)', async () => {
    const modelId: UniqueModelId = 'p-chat-32k::deepseek-audit-32k'
    seedAgent('ag-pi-t15', 'pi-durable', modelId, 'Pi Budget 32K')

    // Write a valid 1000x750 PNG header fixture (1,000 vision tokens) for real file:// attachment submission.
    const pngBytes = new Uint8Array(24)
    pngBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 0)
    const view = new DataView(pngBytes.buffer)
    view.setUint32(16, 1000, false)
    view.setUint32(20, 750, false)
    const pngPath = join(tempRoot, 't15-diagram.png')
    await writeFile(pngPath, pngBytes)

    const seedPriorHistory = (sessionId: string) => {
      seedSession(sessionId, 'ag-pi-t15')
      for (let i = 1; i <= 10; i += 1) {
        messages.saveMessage({
          sessionId,
          message: {
            role: 'user',
            status: 'success',
            data: { parts: [{ type: 'text', text: `History Q${i} ${'detail '.repeat(450)}` }] }
          }
        })
        messages.saveMessage({
          sessionId,
          message: {
            role: 'assistant',
            status: 'success',
            data: { parts: [{ type: 'text', text: `History A${i} ${'answer '.repeat(450)}` }] }
          }
        })
      }
    }

    // Control session: same prior history + small current-turn prompt -> receives larger handoff slice.
    seedPriorHistory('sess-t15-small')
    await runRealTurn('sess-t15-small', 'ag-pi-t15', 'pi-durable', modelId, 'Summarize prior turns briefly.')
    const smallSample = generationSamples.at(-1)!
    const smallHandoffMatches = smallSample.canonicalPrompt.match(/History Q\d+/g) ?? []

    // Target session: same prior history + real ~7K-token current-turn prompt + 1000x750 PNG attachment (~8K total).
    seedPriorHistory('sess-t15-large')
    const largePrompt = `Analyze this production incident bundle:\n${'stack trace frame timeout retry pool exhausted '.repeat(1_000)}`
    const largePromptTokens = tokenizer.count(largePrompt)
    expect(largePromptTokens).toBeGreaterThan(6_500)
    await runRealTurn('sess-t15-large', 'ag-pi-t15', 'pi-durable', modelId, largePrompt, [
      { type: 'file', url: pathToFileURL(pngPath).href, mediaType: 'image/png', filename: 't15-diagram.png' }
    ])
    const largeSample = generationSamples.at(-1)!
    const largeHandoffMatches = largeSample.canonicalPrompt.match(/History Q\d+/g) ?? []

    // Real wire payload stays safely below the 32K context window while trimming more history than the small-prompt control.
    expect(smallHandoffMatches.length).toBeGreaterThanOrEqual(4)
    expect(largeSample.inputTokens).toBeLessThan(32_000)
    expect(largeSample.canonicalPrompt).toContain('[Earlier turns omitted due to handoff context budget]')
    expect(largeHandoffMatches.length).toBeGreaterThan(0)
    expect(largeHandoffMatches.length).toBeLessThan(smallHandoffMatches.length)

    auditRows.push({
      id: 'TC-15',
      scenario: 'Real Pi(32K) fresh handoff with ~8K prompt + 1000x750 PNG',
      handoffMode: 'fresh (wire-verified)',
      window: '32K',
      remoteCounts: remoteCountSamples.length,
      inputTokens: `ctrl:${smallSample.inputTokens} large:${largeSample.inputTokens}`,
      windowPct: `${((largeSample.inputTokens / 32_000) * 100).toFixed(1)}%`,
      wireKB: `${(largeSample.wireBytes / 1024).toFixed(1)}KB`,
      kvHitRates: 'n/a (fresh)',
      notes: `Real wire submission stayed <32K (${largeHandoffMatches.length} vs ${smallHandoffMatches.length} retained history turns)`
    })
  })

  it('TC-16: Real Pi Durable near-full resume_with_delta rolls over before admission while sibling branch keeps old context active (AC6)', async () => {
    const localPrompts: Array<{ text: string; imageCount: number }> = []
    registerLocalAcpFixtureDriver(localPrompts)
    const modelId: UniqueModelId = 'p-local-16k::ollama-audit-16k'
    seedAgent('ag-pi-t16', 'pi-durable', modelId, 'Pi Rollover 16K')
    seedAgent('ag-loc-t16', 'local', modelId, 'Local Rollover')
    const sessionId = 'sess-t16'
    seedSession(sessionId, 'ag-pi-t16')

    // 1. Build ~9.5K real native tokens on Pi Durable (16K window) so real Pi getContextUsage() reports near-full occupancy.
    const denseBlock = 'settlement ledger reconciliation check invariant '.repeat(650)
    nextReplyFactory = (sample) => `Pi native step ${sample.index}: ${denseBlock}`
    await runRealTurn(sessionId, 'ag-pi-t16', 'pi-durable', modelId, `Pi turn 1: ${denseBlock}`)
    const piTurn2 = await runRealTurn(sessionId, 'ag-pi-t16', 'pi-durable', modelId, `Pi turn 2: ${denseBlock}`)
    const piContextsBefore = dbh.db
      .select()
      .from(agentSessionContextTable)
      .where(eq(agentSessionContextTable.sessionId, sessionId))
      .all()
      .filter((row) => row.runtimeKind === 'pi-durable')
    expect(piContextsBefore).toHaveLength(1)
    const hPi1 = piContextsBefore[0]
    expect(generationSamples.at(-1)!.inputTokens).toBeGreaterThan(8_000)

    // 2. Fork a sibling Branch 2 off piTurn2.reply.id before Branch 1 diverges and rolls over.
    const siblingBranchMsg = messages.saveMessage({
      sessionId,
      parentId: piTurn2.reply.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Sibling branch check' }] } }
    })
    dbh.db
      .update(agentSessionTable)
      .set({ activeNodeId: piTurn2.reply.id })
      .where(eq(agentSessionTable.id, sessionId))
      .run()

    // 3. Switch Branch 1 to real Local ACP for one turn, then switch back to real Pi Durable.
    await lifecycle.reassignSession(sessionId, { agentId: 'ag-loc-t16' })
    await runRealTurn(sessionId, 'ag-loc-t16', 'local', modelId, 'LOCAL_DIAGNOSIS_T16: found lock contention')

    await lifecycle.reassignSession(sessionId, { agentId: 'ag-pi-t16' })
    nextReplyFactory = () => 'ROLLED_OVER_PI_ACK'
    const rolledTurn = await runRealTurn(
      sessionId,
      'ag-pi-t16',
      'pi-durable',
      modelId,
      'Continue on Pi after Local diagnosis'
    )
    const rolledSample = generationSamples.at(-1)!

    // 4. Verify real pre-admission rollover allocated fresh hPi2, delivered full handoff inside 16K, and kept hPi1 active for Branch 2.
    const piContextsAfter = dbh.db
      .select()
      .from(agentSessionContextTable)
      .where(eq(agentSessionContextTable.sessionId, sessionId))
      .all()
      .filter((row) => row.runtimeKind === 'pi-durable')
    expect(piContextsAfter).toHaveLength(2)
    const hPi1After = contexts.context(hPi1.id)
    const hPi2 = piContextsAfter.find((row) => row.id !== hPi1.id)!
    expect(hPi1After.status).toBe('active')
    expect(hPi1After.nativeThreadId).toBe(hPi1.nativeThreadId)
    expect(hPi2.status).toBe('active')
    expect(
      getContextHandoffPart(messages.getSessionMessage(sessionId, rolledTurn.user.id).data.parts ?? [])?.data.mode
    ).toBe('full')
    expect(rolledSample.inputTokens).toBeLessThan(16_000)
    expect(rolledSample.canonicalPrompt).toContain('LOCAL_DIAGNOSIS_T16: found lock contention')
    // Sibling Branch 2 still resolves resume_with_delta on hPi1.
    expect(planSessionTransition(sessionId, { kind: 'pi-durable' }, siblingBranchMsg.id).plan).toMatchObject({
      kind: 'resume_with_delta',
      context: { id: hPi1.id }
    })

    auditRows.push({
      id: 'TC-16',
      scenario: 'Real Pi(16K) near-full rollover + sibling retention',
      handoffMode: 'rollover -> full',
      window: '16K',
      remoteCounts: remoteCountSamples.length,
      inputTokens: `before:${generationSamples[1].inputTokens} rolled:${rolledSample.inputTokens}`,
      windowPct: `${((rolledSample.inputTokens / 16_000) * 100).toFixed(1)}%`,
      wireKB: `${(rolledSample.wireBytes / 1024).toFixed(1)}KB`,
      kvHitRates: 'rolled-fresh',
      notes: 'Real Pi rollover opened fresh hPi2 inside 16K while preserving hPi1 active for sibling Branch 2'
    })
  })
})
