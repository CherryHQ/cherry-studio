import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { streamText, wrapLanguageModel, type LanguageModelMiddleware } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { pipeStreamLoop } from '@main/ai/streamManager/pipeStreamLoop'
import { DEFAULT_REDACTION_SETTINGS, type RedactionSettings } from '@shared/data/types/redaction'

const { mockAuditEnqueue, mockBroadcastLive, mockResolveAgentAttribution } = vi.hoisted(() => ({
  mockAuditEnqueue: vi.fn(),
  mockBroadcastLive: vi.fn(),
  mockResolveAgentAttribution: vi.fn<() => unknown>(() => null)
}))

vi.mock('@data/services/RedactionAuditService', () => ({
  redactionAuditService: {
    enqueueRequestAudit: mockAuditEnqueue,
    resolveAgentSourceAttribution: mockResolveAgentAttribution,
    revealOriginalByHash: vi.fn(() => null),
    clearAll: vi.fn(() => 0)
  }
}))

import {
  createPrivacyRedactionMiddleware,
  formatAuditModelId,
  privacyRedactionFeature,
  type PrivacyRedactionContext
} from '../../runtime/aiSdk/params/features/privacyRedaction'
import { RedactionBlockedError, redactionService } from '../RedactionService'

const baseContext: PrivacyRedactionContext = {
  requestId: 'req-test-1',
  sessionId: 'topic-test-1',
  sourceType: 'chat',
  sourceName: 'Cherry Chat',
  providerId: 'openai',
  providerName: 'OpenAI',
  modelId: 'gpt-4o'
}

const l3Settings: RedactionSettings = {
  ...DEFAULT_REDACTION_SETTINGS,
  enabled: true,
  layers: { secrets: true, rules: true, localModel: true }
}
const strictSettings: RedactionSettings = { ...l3Settings, failureMode: 'fail-closed' }
const isModelReady = vi.fn(() => true)
const detectEntities = vi.fn()

function makeStream(parts: LanguageModelV3StreamPart[]): ReadableStream<LanguageModelV3StreamPart> {
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(part)
      controller.close()
    }
  })
}

const enabled = { ...DEFAULT_REDACTION_SETTINGS, enabled: true }

function message(text: string): LanguageModelV3CallOptions {
  return { prompt: [{ role: 'user', content: [{ type: 'text', text }] }] }
}

async function collect(stream: ReadableStream<LanguageModelV3StreamPart>) {
  const reader = stream.getReader()
  const parts: LanguageModelV3StreamPart[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) return parts
    parts.push(value)
  }
}

describe('privacyRedactionFeature', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    isModelReady.mockReset().mockReturnValue(true)
    detectEntities.mockReset()
    MockApplicationUtils.setService('RedactionInferenceService', { isModelReady, detectEntities })
    redactionService.sessions.clearAll()
    vi.spyOn(redactionService, 'broadcastLiveEvent').mockImplementation(mockBroadcastLive)
  })

  afterEach(() => MockApplicationUtils.resetServices())

  it('uses saved protection while the gateway accepts requests before application readiness', () => {
    MockApplicationUtils.setService('PreferenceService', { get: () => enabled })
    const ready = vi.spyOn(application, 'isReady').mockReturnValue(false)
    try {
      expect(redactionService.isEnabled()).toBe(true)
    } finally {
      ready.mockRestore()
    }
  })

  it('bypasses immediately when disabled and exempts local or configured providers', () => {
    vi.spyOn(redactionService, 'getSettings').mockReturnValue({ ...DEFAULT_REDACTION_SETTINGS, enabled: false })
    expect(
      privacyRedactionFeature.applies!({
        provider: { id: 'openai', presetProviderId: 'openai', name: 'OpenAI' },
        model: { id: 'gpt-4o' },
        sdkConfig: { providerSettings: {} }
      } as never)
    ).toBe(false)

    vi.spyOn(redactionService, 'getSettings').mockReturnValue({
      ...DEFAULT_REDACTION_SETTINGS,
      enabled: true,
      exemptProviderIds: ['internal-llm']
    })
    expect(
      privacyRedactionFeature.applies!({
        provider: { id: 'ollama', presetProviderId: 'ollama', name: 'Ollama' },
        model: { id: 'qwen' },
        sdkConfig: { providerSettings: {} }
      } as never)
    ).toBe(false)
    expect(
      privacyRedactionFeature.applies!({
        provider: { id: 'custom', presetProviderId: 'openai', name: 'Local' },
        model: { id: 'local-m' },
        sdkConfig: { providerSettings: { baseURL: 'http://127.0.0.1:11434/v1' } }
      } as never)
    ).toBe(false)
    expect(
      privacyRedactionFeature.applies!({
        provider: { id: 'internal-llm', presetProviderId: 'openai', name: 'Internal' },
        model: { id: 'm1' },
        sdkConfig: { providerSettings: {} }
      } as never)
    ).toBe(false)
    expect(
      privacyRedactionFeature.applies!({
        provider: { id: 'openai', presetProviderId: 'openai', name: 'OpenAI' },
        model: { id: 'gpt-4o' },
        sdkConfig: { providerSettings: { baseURL: 'https://api.openai.com/v1' } }
      } as never)
    ).toBe(true)
  })

  it('exempts only the selected model even when two providers share a name and model identifier', () => {
    vi.spyOn(redactionService, 'getSettings').mockReturnValue({
      ...DEFAULT_REDACTION_SETTINGS,
      enabled: true,
      exemptModelIds: ['first::shared']
    })
    const applies = (providerId: string, modelId: string) =>
      privacyRedactionFeature.applies!({
        provider: { id: providerId, presetProviderId: 'openai', name: 'Custom' },
        model: { id: modelId },
        sdkConfig: { providerSettings: {} }
      } as never)

    expect(applies('first', 'first::shared')).toBe(false)
    expect(applies('first', 'first::other')).toBe(true)
    expect(applies('second', 'second::shared')).toBe(true)
  })

  it('reserves literals across the prompt and only restores values present on that call', async () => {
    const provider = new MockLanguageModelV3({
      doStream: async ({ prompt }) => ({
        stream: makeStream([{ type: 'text-delta', id: 'one', delta: JSON.stringify(prompt) }])
      })
    })
    const model = wrapLanguageModel({
      model: provider,
      middleware: createPrivacyRedactionMiddleware(baseContext, () => enabled)
    })
    const first = await model.doStream(message('alice@example.test'))
    const cleared = await model.doStream(message('literal [CS_EMAIL_1]'))
    const mixed = await model.doStream({
      prompt: [...message('bob@example.test').prompt, ...message('[CS_EMAIL_2]').prompt]
    })
    expect.soft(JSON.stringify(await collect(cleared.stream))).not.toContain('alice@example.test')
    expect.soft(JSON.stringify(await collect(mixed.stream))).toContain('[CS_EMAIL_2]')
    expect(JSON.stringify(await collect(first.stream))).toContain('alice@example.test')
    expect(mockAuditEnqueue.mock.calls.at(-1)?.[0].hits[0].original).toBe('alice@example.test')
  })

  it('keeps layer and category counts separate for a repeated value and attributes each restoration once', async () => {
    const email = 'alice@example.test'
    const model = wrapLanguageModel({
      model: new MockLanguageModelV3({
        doStream: { stream: makeStream([{ type: 'text-delta', id: 'one', delta: '[CS_PASSWORD_1]' }]) }
      }),
      middleware: createPrivacyRedactionMiddleware(baseContext, () => enabled)
    })
    const { stream } = await model.doStream({
      prompt: [...message(`${email} PASSWORD="${email}"`).prompt, ...message(`PASSWORD="${email}"`).prompt]
    })
    expect(await collect(stream)).toEqual([{ type: 'text-delta', id: 'one', delta: email }])
    expect(mockAuditEnqueue.mock.calls[0][0]).toMatchObject({
      restoredCount: 1,
      hits: [
        { layer: 'rule', category: 'email', occurrences: 1, restoredOccurrences: 0 },
        { layer: 'secret', category: 'password', occurrences: 2, restoredOccurrences: 1 }
      ]
    })
    expect(mockBroadcastLive.mock.calls[0][0]).toMatchObject({
      redactedCount: 3,
      distinctValueCount: 1,
      secretHits: 2,
      ruleHits: 1,
      restoredCount: 1
    })
  })

  it('masks decoded credentials in nested tool inputs and error results while respecting literals and exemptions', async () => {
    const password = 'two "words"\nthird'
    const allowed = 'public example'
    const input = { rows: [{ password, clientSecret: allowed, note: 'leave me' }], enabled: true }
    const params: LanguageModelV3CallOptions = {
      prompt: [
        { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'lookup', toolName: 'lookup', input }] },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'lookup',
              toolName: 'lookup',
              output: { type: 'error-json', value: { secret: password, password: '[CS_PASSWORD_1]' } }
            }
          ]
        }
      ]
    }
    const settings = { ...enabled, whitelist: [{ id: 'demo', createdAt: 1, value: allowed }] }
    const provider = new MockLanguageModelV3({
      doStream: async () => ({
        stream: makeStream([
          { type: 'tool-call', toolName: 'lookup', toolCallId: 'next', input: '{"password":"[CS_PASSWORD_2]"}' }
        ])
      })
    })
    const model = wrapLanguageModel({
      model: provider,
      middleware: createPrivacyRedactionMiddleware(baseContext, () => settings)
    })
    const { stream } = await model.doStream(params)
    expect(provider.doStreamCalls[0].prompt).toMatchObject([
      {
        content: [
          { input: { rows: [{ password: '[CS_PASSWORD_2]', clientSecret: allowed, note: 'leave me' }], enabled: true } }
        ]
      },
      { content: [{ output: { value: { secret: '[CS_PASSWORD_2]', password: '[CS_PASSWORD_1]' } } }] }
    ])
    expect(await collect(stream)).toMatchObject([{ input: JSON.stringify({ password }) }])
    expect(input.rows[0].password).toBe(password)
    settings.layers = { ...settings.layers, secrets: false }
    await collect((await model.doStream(params)).stream)
    expect(provider.doStreamCalls[1].prompt).toEqual(params.prompt)
  })

  it('continues pulling when multiple deltas contain only a pending placeholder', async () => {
    const parts: LanguageModelV3StreamPart[] = ['[CS_', 'EMAI', 'L_1]'].map((delta) => ({
      type: 'text-delta',
      id: 'text',
      delta
    }))
    const model = wrapLanguageModel({
      model: new MockLanguageModelV3({ doStream: { stream: makeStream(parts) } }),
      middleware: createPrivacyRedactionMiddleware(baseContext, () => enabled)
    })
    const { stream } = await model.doStream(message('alice@example.test'))
    expect(await collect(stream)).toEqual([{ type: 'text-delta', id: 'text', delta: 'alice@example.test' }])
    expect(mockAuditEnqueue).toHaveBeenCalledTimes(1)
  }, 1500)

  it('finishes an abandoned stream on signal abort even without downstream cancellation', async () => {
    const controller = new AbortController()
    const upstream = new ReadableStream<LanguageModelV3StreamPart>()
    const model = wrapLanguageModel({
      model: new MockLanguageModelV3({ doStream: { stream: upstream } }),
      middleware: createPrivacyRedactionMiddleware(baseContext, () => enabled)
    })
    const { stream } = await model.doStream({ ...message('alice@example.test'), abortSignal: controller.signal })
    controller.abort()
    expect(mockAuditEnqueue).toHaveBeenCalledTimes(1)
    await stream.cancel()
    expect(mockAuditEnqueue).toHaveBeenCalledTimes(1)
  })

  it('delivers a pending tail to an open reader on signal abort and closes it exactly once', async () => {
    const abort = new AbortController()
    const cancel = vi.fn()
    const upstream = new ReadableStream<LanguageModelV3StreamPart>({
      start(controller) {
        controller.enqueue({ type: 'text-delta', id: 't', delta: 'partial [CS_' })
      },
      cancel
    })
    const model = wrapLanguageModel({
      model: new MockLanguageModelV3({ doStream: { stream: upstream } }),
      middleware: createPrivacyRedactionMiddleware(baseContext, () => enabled)
    })
    const { stream } = await model.doStream({ ...message('alice@example.test'), abortSignal: abort.signal })
    const reader = stream.getReader()
    expect((await reader.read()).value).toMatchObject({ delta: 'partial ' })
    const tail = reader.read()
    abort.abort('stopped')
    expect((await tail).value).toEqual({ type: 'text-delta', id: 't', delta: '[CS_' })
    expect((await reader.read()).done).toBe(true)
    expect(cancel).toHaveBeenCalledWith('stopped')
    expect(mockAuditEnqueue).toHaveBeenCalledTimes(1)
  })

  it('flushes pending text before a transport error and audits once', async () => {
    const error = new Error('transport closed')
    let sent = false
    const upstream = new ReadableStream<LanguageModelV3StreamPart>({
      pull(controller) {
        if (sent) return controller.error(error)
        sent = true
        controller.enqueue({ type: 'text-delta', id: 't', delta: 'partial text [CS_' })
      }
    })
    const model = wrapLanguageModel({
      model: new MockLanguageModelV3({ doStream: { stream: upstream } }),
      middleware: createPrivacyRedactionMiddleware(baseContext, () => enabled)
    })
    const { stream } = await model.doStream(message('alice@example.test'))
    const parts = await collect(stream)
    expect(parts.at(-1)).toEqual({ type: 'error', error })
    expect(parts.flatMap((p) => (p.type === 'text-delta' ? [p.delta] : [])).join('')).toBe('partial text [CS_')
    expect(mockAuditEnqueue).toHaveBeenCalledTimes(1)
  })

  it('forwards cancellation to the provider and completes the audit', async () => {
    const cancel = vi.fn()
    const upstream = new ReadableStream<LanguageModelV3StreamPart>({
      start(controller) {
        controller.enqueue({ type: 'text-delta', id: 't', delta: 'partial [CS_' })
      },
      cancel
    })
    const model = wrapLanguageModel({
      model: new MockLanguageModelV3({ doStream: { stream: upstream } }),
      middleware: createPrivacyRedactionMiddleware(baseContext, () => enabled)
    })
    const { stream } = await model.doStream(message('alice@example.test'))
    const reader = stream.getReader()
    expect((await reader.read()).value).toMatchObject({ delta: 'partial ' })
    await reader.cancel('user stopped')
    expect(cancel).toHaveBeenCalledWith('user stopped')
    expect(mockAuditEnqueue).toHaveBeenCalledTimes(1)
  })

  it('round-trips readable reasoning separately from signed text and encrypted provider metadata', async () => {
    const signature = { anthropic: { signature: 'signed-data' } }
    const encrypted = { openaiCompatible: { reasoningEncryptedContent: 'opaque@example.test' } }
    const token = '[CS_EMAIL_1]'
    const email = 'alice@example.test'
    const provider = new MockLanguageModelV3({
      doGenerate: {
        content: [
          { type: 'reasoning', text: token, providerMetadata: signature },
          { type: 'reasoning', text: token, providerMetadata: encrypted }
        ],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 1, text: 0, reasoning: 1 }
        },
        warnings: []
      }
    })
    const model = wrapLanguageModel({
      model: provider,
      middleware: createPrivacyRedactionMiddleware(baseContext, () => enabled)
    })
    const result = await model.doGenerate({
      prompt: [
        ...message(email).prompt,
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'unchanged@example.test', providerOptions: signature },
            { type: 'reasoning', text: email, providerOptions: encrypted }
          ]
        }
      ]
    })
    expect(provider.doGenerateCalls[0].prompt[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'unchanged@example.test', providerOptions: signature },
        { type: 'reasoning', text: token, providerOptions: encrypted }
      ]
    })
    expect(result.content).toEqual([
      { type: 'reasoning', text: token, providerMetadata: signature },
      { type: 'reasoning', text: email, providerMetadata: encrypted }
    ])
    expect(mockAuditEnqueue.mock.calls[0][0]).toMatchObject({ restoredCount: 1, hits: [{ occurrences: 2 }] })
  })

  it('keeps restored DeepSeek reasoning in the Chat snapshot when stopped before reasoning-end', async () => {
    const abort = new AbortController()
    const upstream = new ReadableStream<LanguageModelV3StreamPart>({
      start(controller) {
        controller.enqueue({ type: 'reasoning-start', id: 'r' })
        controller.enqueue({ type: 'reasoning-delta', id: 'r', delta: 'Checking [CS_EM' })
        controller.enqueue({ type: 'reasoning-delta', id: 'r', delta: 'AIL_1] now' })
      }
    })
    const model = wrapLanguageModel({
      model: new MockLanguageModelV3({ provider: 'deepseek.chat', doStream: { stream: upstream } }),
      middleware: createPrivacyRedactionMiddleware(baseContext, () => enabled)
    })
    const result = streamText({ model, prompt: 'alice@example.test', abortSignal: abort.signal })
    let visible = ''
    const loop = pipeStreamLoop(result.toUIMessageStream(), abort.signal, {
      onChunk(chunk) {
        if (chunk.type === 'reasoning-delta') visible += chunk.delta
      }
    })
    try {
      await vi.waitFor(() => expect(visible).toBe('Checking alice@example.test now'))
    } finally {
      abort.abort()
    }
    const { finalMessage } = await loop
    expect(finalMessage?.parts).toContainEqual(expect.objectContaining({ type: 'reasoning', text: visible }))
  })

  it('preserves signed reasoning even when the provider signs only after the last text delta', async () => {
    const google = { google: { thoughtSignature: 'opaque' } }
    const anthropic = { anthropic: { signature: 'late' } }
    const model = wrapLanguageModel({
      model: new MockLanguageModelV3({
        doStream: {
          stream: makeStream([
            { type: 'reasoning-start', id: 'a', providerMetadata: google },
            { type: 'reasoning-delta', id: 'a', delta: '[CS_EMAIL_1]' },
            { type: 'reasoning-end', id: 'a' },
            { type: 'reasoning-start', id: 'b' },
            { type: 'reasoning-delta', id: 'b', delta: '[CS_EM' },
            { type: 'reasoning-delta', id: 'b', delta: 'AIL_1]' },
            { type: 'reasoning-delta', id: 'b', delta: '', providerMetadata: anthropic },
            { type: 'reasoning-end', id: 'b' },
            { type: 'reasoning-start', id: 'c' },
            { type: 'reasoning-delta', id: 'c', delta: '[CS_EMAIL_1]' },
            { type: 'reasoning-end', id: 'c' }
          ])
        }
      }),
      middleware: createPrivacyRedactionMiddleware(baseContext, () => enabled)
    })
    const parts = await collect((await model.doStream(message('alice@example.test'))).stream)
    const reasoning = (id: string) =>
      parts.flatMap((part) => (part.type === 'reasoning-delta' && part.id === id ? [part.delta] : [])).join('')
    expect(reasoning('a')).toBe('[CS_EMAIL_1]')
    expect(reasoning('b')).toBe('[CS_EMAIL_1]')
    expect(reasoning('c')).toBe('alice@example.test')
    expect(parts).toContainEqual(expect.objectContaining({ id: 'b', providerMetadata: anthropic }))
    expect(mockAuditEnqueue.mock.calls[0][0]).toMatchObject({ restoredCount: 1, unrestoredCount: 0 })
  })

  it('keeps structured output valid and forwards metadata-only deltas', async () => {
    const providerMetadata = { google: { thoughtSignature: 'opaque' } }
    const model = wrapLanguageModel({
      model: new MockLanguageModelV3({
        doStream: {
          stream: makeStream([
            { type: 'reasoning-delta', id: 'r', delta: '', providerMetadata },
            { type: 'text-delta', id: 't', delta: '{"value":"[CS_PASSWORD_1]"}' }
          ])
        }
      }),
      middleware: createPrivacyRedactionMiddleware(baseContext, () => enabled)
    })
    const { stream } = await model.doStream({
      ...message(`PASSWORD='pass "word" 123'`),
      responseFormat: { type: 'json' }
    })
    const [signature, output] = await collect(stream)
    expect(signature).toMatchObject({ providerMetadata })
    expect(output.type === 'text-delta' && JSON.parse(output.delta)).toEqual({ value: 'pass "word" 123' })
  })

  it('counts tool deltas and the completed call once', async () => {
    const input = '{"to":"[CS_EMAIL_1]"}'
    const model = wrapLanguageModel({
      model: new MockLanguageModelV3({
        doStream: {
          stream: makeStream([
            { type: 'tool-input-delta', id: 'one', delta: input },
            { type: 'tool-input-end', id: 'one' },
            { type: 'tool-call', toolCallId: 'one', toolName: 'mail', input }
          ])
        }
      }),
      middleware: createPrivacyRedactionMiddleware(baseContext, () => enabled)
    })
    const { stream } = await model.doStream(message('alice@example.test'))
    const parts = await collect(stream)
    expect(parts.at(-1)).toMatchObject({ input: '{"to":"alice@example.test"}' })
    expect(mockAuditEnqueue.mock.calls[0][0]).toMatchObject({ restoredCount: 1, hits: [{ restoredOccurrences: 1 }] })
  })

  it('blocks incomplete scans in strict mode and flags partial masking in fail-open mode', async () => {
    const text = 'a@unit.test '.repeat(5000) + 'tail@example.test'
    const provider = new MockLanguageModelV3({ doStream: { stream: makeStream([]) } })
    const model = wrapLanguageModel({
      model: provider,
      middleware: createPrivacyRedactionMiddleware(baseContext, () => ({ ...enabled, failureMode: 'fail-closed' }))
    })
    await expect(model.doStream(message(text))).rejects.toThrow(RedactionBlockedError)
    expect(provider.doStreamCalls).toHaveLength(0)
    const result = redactionService.redactTextSafe(text, 's', enabled)
    expect(result.degraded).toBe(true)
    expect(result.degradedReason).toMatch(/limit/i)
    expect(result.hits[0].occurrences).toBe(5000)
  })

  it.each([
    { origin: {}, sourceType: 'chat', sourceName: 'Travel Agent', sessionId: 'topic' },
    {
      origin: { contextOwner: 'caller', source: { type: 'mini-app', id: 'app-1', name: 'Travel Notes', icon: null } },
      sourceType: 'chat',
      sourceName: 'Travel Notes',
      sessionId: 'topic'
    },
    { origin: { contextOwner: 'caller' }, sourceType: 'gateway', sourceName: 'Unified Gateway', sessionId: 'topic' },
    {
      origin: {
        contextOwner: 'caller',
        verifiedAgentSessionId: 'verified',
        conversation: { id: 'codex-thread', topicId: 'gateway-object-stream' }
      },
      sourceType: 'agent',
      sourceName: 'Travel Agent',
      sessionId: 'verified'
    },
    {
      origin: {
        contextOwner: 'caller',
        verifiedAgentSessionId: 'verified',
        usageContext: { agentSessionId: 'session' }
      },
      sourceType: 'agent',
      sourceName: 'Travel Agent',
      sessionId: 'session'
    }
  ])(
    'attributes $sourceType to $sessionId independently of the assistant name',
    async ({ origin, sourceType, sourceName, sessionId }) => {
      const [adapter] = privacyRedactionFeature.contributeModelAdapters!({
        request: { conversation: { id: 'chat', topicId: 'topic' }, ...origin },
        assistant: { name: 'Travel Agent' },
        provider: { id: 'provider' },
        model: { id: 'model' }
      } as never)
      const middlewares: LanguageModelMiddleware[] = []
      await adapter.configureContext!({ middlewares } as never)
      vi.spyOn(redactionService, 'getSettings').mockReturnValue(enabled)
      const model = wrapLanguageModel({
        model: new MockLanguageModelV3({ doStream: { stream: makeStream([]) } }),
        middleware: middlewares
      })
      await collect((await model.doStream(message('hello'))).stream)
      expect(mockAuditEnqueue.mock.calls[0][0]).toMatchObject({ sourceType, sourceName, sessionId })
    }
  )

  it('masks outbound text while preserving encrypted provider metadata and restores split stream + tool calls', async () => {
    const settings: RedactionSettings = { ...DEFAULT_REDACTION_SETTINGS, enabled: true }
    const middleware = createPrivacyRedactionMiddleware(baseContext, () => settings)
    const secretEmail = 'alice@example.com'
    const secretPass = 'long "word" 123'

    const originalParams: LanguageModelV3CallOptions = {
      prompt: [
        { role: 'system', content: `Notify ${secretEmail}` },
        {
          role: 'user',
          content: [{ type: 'text', text: `Use PASSWORD='${secretPass}'` }]
        },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: `Seen ${secretEmail}` },
            {
              type: 'reasoning',
              text: 'opaque',
              providerOptions: { anthropic: { redactedData: 'CIPHERTEXT_KEEP_INTACT' } }
            }
          ]
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'call-1',
              toolName: 'lookup',
              output: { type: 'text', value: `owner=${secretEmail}` }
            }
          ]
        }
      ]
    }

    const transformed = await middleware.transformParams!({ params: originalParams } as never)
    const serialized = JSON.stringify(transformed.prompt)
    expect(serialized).not.toContain(secretEmail)
    expect(serialized).toContain('CIPHERTEXT_KEEP_INTACT')
    expect(serialized).toContain('[CS_EMAIL_1]')

    const passToken = '[CS_PASSWORD_1]'
    expect(serialized).toContain(passToken)

    const { stream } = await middleware.wrapStream!({
      model: new MockLanguageModelV3(),
      params: transformed,
      doStream: async () => ({
        stream: makeStream([
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: 'Email: [CS_EM' },
          { type: 'text-delta', id: 't1', delta: 'AIL_1] ok' },
          { type: 'text-end', id: 't1' },
          { type: 'tool-input-start', id: 'ti1', toolName: 'login' },
          { type: 'tool-input-delta', id: 'ti1', delta: `{"pw":"${passToken}"}` },
          { type: 'tool-input-end', id: 'ti1' },
          {
            type: 'tool-call',
            toolCallId: 'tc1',
            toolName: 'send_mail',
            input: JSON.stringify({ to: '[CS_EMAIL_1]', pw: passToken })
          },
          {
            type: 'finish',
            finishReason: { unified: 'stop', raw: undefined },
            usage: { inputTokens: { total: 10 }, outputTokens: { total: 5 } } as never
          }
        ])
      })
    } as never)

    const emitted: LanguageModelV3StreamPart[] = []
    const reader = stream.getReader()
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      emitted.push(value)
    }

    const textOut = emitted
      .filter((p): p is Extract<LanguageModelV3StreamPart, { type: 'text-delta' }> => p.type === 'text-delta')
      .map((p) => p.delta)
      .join('')
    const toolDeltaOut = emitted
      .filter(
        (p): p is Extract<LanguageModelV3StreamPart, { type: 'tool-input-delta' }> => p.type === 'tool-input-delta'
      )
      .map((p) => p.delta)
      .join('')
    const toolCallPart = emitted.find(
      (p): p is Extract<LanguageModelV3StreamPart, { type: 'tool-call' }> => p.type === 'tool-call'
    )

    expect(textOut).toBe(`Email: ${secretEmail} ok`)
    expect(JSON.parse(toolDeltaOut)).toEqual({ pw: secretPass })
    expect(JSON.parse(toolCallPart!.input)).toEqual({ to: secretEmail, pw: secretPass })
    expect(mockAuditEnqueue).toHaveBeenCalledTimes(1)
    expect(mockAuditEnqueue.mock.calls[0][0].status).toBe('redacted')
    expect(mockAuditEnqueue.mock.calls[0][0].restoredCount).toBeGreaterThanOrEqual(3)
    expect(mockBroadcastLive).toHaveBeenCalledTimes(1)
  })

  it('falls back to original text in fail-open mode and blocks in fail-closed mode', () => {
    const failOpenSettings: RedactionSettings = {
      ...DEFAULT_REDACTION_SETTINGS,
      enabled: true,
      failureMode: 'fail-open'
    }
    const failClosedSettings: RedactionSettings = {
      ...DEFAULT_REDACTION_SETTINGS,
      enabled: true,
      failureMode: 'fail-closed'
    }

    const openRes = redactionService.redactTextSafe('alice@example.com', 's-open', failOpenSettings, {
      extraDetectors: [
        () => {
          throw new Error('detector boom')
        }
      ]
    })
    expect(openRes.degraded).toBe(true)
    expect(openRes.degradedReason).toBe('scan_failed')
    expect(JSON.stringify(mockMainLoggerService.warn.mock.calls)).not.toContain('detector boom')
    expect(openRes.redactedText).toBe('alice@example.com')

    expect(() =>
      redactionService.redactTextSafe('alice@example.com', 's-closed', failClosedSettings, {
        extraDetectors: [
          () => {
            throw new Error('detector boom')
          }
        ]
      })
    ).toThrow(RedactionBlockedError)
  })

  it('keeps private transform errors out of audit records, live events and logs', async () => {
    const source = 'person@example.test'
    const failure = vi.spyOn(redactionService, 'redactTextsSafe').mockRejectedValueOnce(new Error(source))
    try {
      const middleware = createPrivacyRedactionMiddleware(baseContext, () => enabled)
      const params = await middleware.transformParams!({ params: message(source) } as never)
      await middleware.wrapGenerate!({ params, doGenerate: async () => ({ content: [] }) } as never)
      expect(mockAuditEnqueue.mock.calls[0][0]).toMatchObject({ status: 'degraded', degradedReason: 'scan_failed' })
      expect(mockBroadcastLive.mock.calls[0][0].degradedReason).toBe('scan_failed')
      expect(JSON.stringify(mockMainLoggerService.warn.mock.calls)).not.toContain(source)
    } finally {
      failure.mockRestore()
    }
  })

  it('skips an explicitly unavailable L3 model even in strict mode', async () => {
    isModelReady.mockReturnValue(false)
    const result = await redactionService.redactTextsSafe(['alice@example.com'], 'unavailable', strictSettings)
    expect(result.degraded).toBe(false)
    expect(result.results[0].redactedText).toBe('[CS_EMAIL_1]')
    expect(detectEntities).not.toHaveBeenCalled()
  })

  it('applies the failure policy to L3 readiness errors without exposing private details', async () => {
    const secret = 'my_real_password_99'
    isModelReady.mockImplementation(() => {
      throw new Error(`EACCES /private/${secret}/model`)
    })
    const text = `PASSWORD=${secret} alice@example.com`
    const params = { prompt: [{ role: 'user', content: [{ type: 'text', text }] }] }
    const middleware = createPrivacyRedactionMiddleware(baseContext, () => l3Settings)
    const transformed = await middleware.transformParams!({ params } as never)
    const prompt = JSON.stringify(transformed.prompt)
    expect(prompt).toContain('PASSWORD=[CS_PASSWORD_1] [CS_EMAIL_1]')
    expect(prompt).not.toContain(secret)
    await middleware.wrapGenerate!({ params: transformed, doGenerate: async () => ({ content: [] }) } as never)
    const audit = mockAuditEnqueue.mock.calls[0][0]
    expect(audit.status).toBe('degraded')
    expect(audit.degradedReason).toBeTruthy()
    expect(audit.degradedReason).not.toContain(secret)
    expect(JSON.stringify(mockBroadcastLive.mock.calls)).not.toContain(secret)

    const strict = createPrivacyRedactionMiddleware(baseContext, () => strictSettings)
    const blocked = strict.transformParams!({ params } as never)
    await expect(blocked).rejects.toThrow(RedactionBlockedError)
    await expect(blocked).rejects.not.toThrow(secret)
    expect(JSON.stringify(mockMainLoggerService.warn.mock.calls)).not.toContain(secret)
  })

  const person = { start: 0, end: 5, value: 'Alice', label: 'private_person', score: 0.95 }

  it('preserves text positions around empty inputs and valid empty L3 results', async () => {
    detectEntities.mockResolvedValue({ entitiesByText: [[], [person]], skippedIndices: [], timedOut: false })
    const result = await redactionService.redactTextsSafe(['Hi', ' ', 'Alice'], 'valid', strictSettings)
    expect(result.degraded).toBe(false)
    expect(result.results.map((item) => item.redactedText)).toEqual(['Hi', ' ', '[CS_PERSON_1]'])
  })

  it.each([
    { invalid: 'missing item', batch: { entitiesByText: [[person]] } },
    { invalid: 'extra item', batch: { entitiesByText: [[person], [], []] } },
    { invalid: 'null item', batch: { entitiesByText: [[person], null] } },
    { invalid: 'wrong value', batch: { entitiesByText: [[{ ...person, value: 'Other' }], []] } },
    { invalid: 'out-of-bounds offset', batch: { entitiesByText: [[{ ...person, end: 6 }], []] } },
    { invalid: 'unknown label', batch: { entitiesByText: [[{ ...person, label: 'unknown' }], []] } },
    { invalid: 'non-finite score', batch: { entitiesByText: [[{ ...person, score: NaN }], []] } },
    { invalid: 'out-of-range skippedIndices', batch: { entitiesByText: [[person], []], skippedIndices: [2] } },
    { invalid: 'duplicate skippedIndices', batch: { entitiesByText: [[person], []], skippedIndices: [0, 0] } },
    { invalid: 'non-boolean timedOut', batch: { entitiesByText: [[person], []], timedOut: 'yes' } }
  ])('rejects a malformed L3 batch ($invalid) without applying partial results', async ({ batch }) => {
    detectEntities.mockResolvedValue(batch)
    const texts = ['Alice', ' ', 'alice@example.com']
    const result = await redactionService.redactTextsSafe(texts, 'open', l3Settings)
    expect(result.degraded).toBe(true)
    expect(result.results.map((item) => item.redactedText)).toEqual(['Alice', ' ', '[CS_EMAIL_1]'])
    await expect(redactionService.redactTextsSafe(texts, 'closed', strictSettings)).rejects.toThrow(
      RedactionBlockedError
    )
  })

  it('masks a short PIN classified as a secret while ignoring unrelated short numbers', async () => {
    detectEntities.mockResolvedValueOnce({
      entitiesByText: [
        [
          { start: 4, end: 8, value: '4928', label: 'common_secret', score: 0.98 },
          { start: 14, end: 18, value: '2026', label: 'private_date', score: 0.98 }
        ]
      ]
    })
    const result = await redactionService.redactTextsSafe(['PIN 4928 year 2026'], 'pin', strictSettings)
    expect(result.results[0].redactedText).toBe('PIN [CS_TOKEN_1] year 2026')
  })

  it('isolates an oversized system prompt while still running L3 on short user text and L1/L2 everywhere', async () => {
    const oversizedSystem = `system secret alice@example.com ${'x'.repeat(22_000)}`
    const userText = '我叫陈康 你复述一遍'
    const nameStart = userText.indexOf('陈康')
    detectEntities.mockImplementation(async (texts: string[]) => {
      expect(texts).toEqual([userText])
      return {
        entitiesByText: [
          [{ start: nameStart, end: nameStart + 2, value: '陈康', label: 'private_person', score: 0.95 }]
        ],
        skippedIndices: [],
        timedOut: false
      }
    })
    const params: LanguageModelV3CallOptions = {
      prompt: [
        { role: 'system', content: oversizedSystem },
        { role: 'user', content: [{ type: 'text', text: userText }] }
      ]
    }
    const middleware = createPrivacyRedactionMiddleware(
      { ...baseContext, requestId: 'req-oversized-1', sessionId: 'topic-oversized-1' },
      () => l3Settings
    )
    const transformed = await middleware.transformParams!({ params } as never)
    const promptStr = JSON.stringify(transformed.prompt)
    expect(promptStr).toContain('[CS_EMAIL_1]')
    expect(promptStr).toContain('[CS_PERSON_1]')
    expect(promptStr).not.toContain('alice@example.com')
    expect(promptStr).not.toContain('陈康')

    await middleware.wrapGenerate!({ params: transformed, doGenerate: async () => ({ content: [] }) } as never)
    expect(mockAuditEnqueue.mock.calls.at(-1)?.[0]).toMatchObject({
      status: 'degraded',
      degradedReason: 'model_failed'
    })
    expect(JSON.stringify(mockMainLoggerService.warn.mock.calls)).not.toContain('陈康')

    const strict = createPrivacyRedactionMiddleware(
      { ...baseContext, requestId: 'req-oversized-2', sessionId: 'topic-oversized-2' },
      () => strictSettings
    )
    await expect(strict.transformParams!({ params } as never)).rejects.toThrow(RedactionBlockedError)
  })

  it('orders user messages newest-first ahead of tool and system text and preserves partial L3 results on timeout', async () => {
    const params: LanguageModelV3CallOptions = {
      prompt: [
        { role: 'system', content: 'sys prompt' },
        { role: 'user', content: [{ type: 'text', text: 'older user' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'assistant reply' }] },
        { role: 'user', content: [{ type: 'text', text: 'latest Alice' }] }
      ]
    }
    const aliceStart = 'latest Alice'.indexOf('Alice')
    detectEntities.mockImplementation(async (texts: string[]) => {
      expect(texts).toEqual(['latest Alice', 'older user', 'assistant reply', 'sys prompt'])
      return {
        entitiesByText: [
          [{ start: aliceStart, end: aliceStart + 5, value: 'Alice', label: 'private_person', score: 0.96 }],
          [],
          [],
          []
        ],
        skippedIndices: [1, 2, 3],
        timedOut: true
      }
    })
    const middleware = createPrivacyRedactionMiddleware(
      { ...baseContext, requestId: 'req-prio-1', sessionId: 'topic-prio-1' },
      () => l3Settings
    )
    const transformed = await middleware.transformParams!({ params } as never)
    expect(JSON.stringify(transformed.prompt)).toContain('latest [CS_PERSON_1]')
    expect(JSON.stringify(transformed.prompt)).not.toContain('Alice')
    await middleware.wrapGenerate!({ params: transformed, doGenerate: async () => ({ content: [] }) } as never)
    expect(mockAuditEnqueue.mock.calls.at(-1)?.[0]).toMatchObject({
      status: 'degraded',
      degradedReason: 'model_timeout'
    })

    const strict = createPrivacyRedactionMiddleware(
      { ...baseContext, requestId: 'req-prio-2', sessionId: 'topic-prio-2' },
      () => strictSettings
    )
    await expect(strict.transformParams!({ params } as never)).rejects.toThrow(RedactionBlockedError)
  })

  it('integrates L3 local NER hits and prefers L1/L2 on overlaps', async () => {
    const text = 'Contact 张三 at alice@example.com'
    const start = text.indexOf('张三')
    detectEntities.mockResolvedValueOnce({
      entitiesByText: [
        [
          { start, end: start + 1, value: '张', label: 'private_person', score: 0.99 },
          { start, end: start + 2, value: '张三', label: 'private_person', score: 0.93 },
          {
            start: text.indexOf('alice@example.com'),
            end: text.length,
            value: 'alice@example.com',
            label: 'email',
            score: 0.95
          }
        ]
      ]
    })

    const middleware = createPrivacyRedactionMiddleware(
      { ...baseContext, requestId: 'req-l3-1', sessionId: 'topic-l3-1' },
      () => l3Settings
    )
    const transformed = await middleware.transformParams!({
      params: { prompt: [{ role: 'user', content: [{ type: 'text', text }] }] }
    } as never)
    const outText = JSON.stringify(transformed.prompt)
    expect(outText).toContain('[CS_PERSON_1]')
    expect(outText).toContain('[CS_EMAIL_1]')
    expect(outText).not.toContain('张三')

    const { stream } = await middleware.wrapStream!({
      model: new MockLanguageModelV3(),
      params: transformed,
      doStream: async () => ({
        stream: makeStream([
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: 'Hi [CS_PERSON_1] ([CS_EMAIL_1])' },
          { type: 'text-end', id: 't1' },
          {
            type: 'finish',
            finishReason: { unified: 'stop', raw: undefined },
            usage: { inputTokens: { total: 5 }, outputTokens: { total: 5 } } as never
          }
        ])
      })
    } as never)
    const reader = stream.getReader()
    const chunks: string[] = []
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (value.type === 'text-delta') chunks.push(value.delta)
    }
    expect(chunks.join('')).toBe('Hi 张三 (alice@example.com)')
    const lastAudit = mockAuditEnqueue.mock.calls.at(-1)?.[0]
    expect(lastAudit.status).toBe('redacted')
    expect(lastAudit.hits.find((h: { placeholder: string }) => h.placeholder === '[CS_PERSON_1]')?.layer).toBe(
      'local_model'
    )
    expect(lastAudit.hits.find((h: { placeholder: string }) => h.placeholder === '[CS_EMAIL_1]')?.layer).toBe('rule')
    expect(mockBroadcastLive.mock.calls.at(-1)?.[0].localModelHits).toBe(1)
  })

  it('degrades to L1/L2 or blocks on L3 timeout without logging the input', async () => {
    const text = 'Contact 张三 at alice@example.com'
    detectEntities.mockRejectedValue(Object.assign(new Error(`Timeout processing ${text}`), { reason: 'timeout' }))
    const result = await redactionService.redactTextsSafe([text], 'timeout', l3Settings)
    expect(result.degraded).toBe(true)
    expect(result.degradedReason).toBe('model_timeout')
    expect(result.degradedReason).not.toContain(text)
    expect(result.results[0].redactedText).toBe('Contact 张三 at [CS_EMAIL_1]')
    await expect(redactionService.redactTextsSafe([text], 'closed', strictSettings)).rejects.toThrow(
      RedactionBlockedError
    )
    expect(JSON.stringify(mockMainLoggerService.warn.mock.calls)).not.toContain(text)
  })

  it('strips provider prefix from modelId and counts only unmapped output placeholders as unrestored', async () => {
    expect(formatAuditModelId('cherryin::agent/deepseek-v3.2(free)', 'cherryin')).toBe('agent/deepseek-v3.2(free)')
    expect(formatAuditModelId('openai::gpt-4o-mini')).toBe('gpt-4o-mini')
    expect(formatAuditModelId('gpt-4o-mini', 'openai')).toBe('gpt-4o-mini')

    const settings: RedactionSettings = { ...DEFAULT_REDACTION_SETTINGS, enabled: true }
    const middleware = createPrivacyRedactionMiddleware(
      { ...baseContext, requestId: 'req-hist-1', sessionId: 'topic-hist-1' },
      () => settings
    )

    // Historical message contains secrets that the new reply will not echo.
    const transformed = await middleware.transformParams!({
      params: {
        prompt: [
          { role: 'user', content: [{ type: 'text', text: 'old alice@example.com 13800138000' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'ack' }] },
          { role: 'user', content: [{ type: 'text', text: 'echo bob@example.com' }] }
        ]
      }
    } as never)

    const { stream } = await middleware.wrapStream!({
      model: new MockLanguageModelV3(),
      params: transformed,
      doStream: async () => ({
        stream: makeStream([
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: 'ok [CS_EMAIL_2]' },
          { type: 'text-end', id: 't1' },
          {
            type: 'finish',
            finishReason: { unified: 'stop', raw: undefined },
            usage: { inputTokens: { total: 5 }, outputTokens: { total: 5 } } as never
          }
        ])
      })
    } as never)
    const reader = stream.getReader()
    while (!(await reader.read()).done) {
      // consume stream
    }
    expect(mockAuditEnqueue.mock.calls.at(-1)?.[0].unrestoredCount).toBe(0)
  })

  it('populates agent attribution metadata on live events and falls back to Agent when unavailable', async () => {
    MockApplicationUtils.setService('PreferenceService', { get: () => enabled })
    mockResolveAgentAttribution.mockReturnValueOnce({
      agentId: 'agent-1',
      name: '测试',
      agentType: 'local',
      presetId: 'opencode'
    })
    const scope = {
      request: {
        conversation: { id: 'agent-session:sess-1', topicId: 'agent-session:sess-1' },
        usageContext: { agentSessionId: 'sess-1' }
      },
      provider: { id: 'openai', presetProviderId: 'openai', name: 'OpenAI' },
      model: { id: 'gpt-4o' },
      sdkConfig: { providerSettings: { baseURL: 'https://api.openai.com/v1' } }
    } as never
    const context: { middlewares?: LanguageModelMiddleware[] } = {}
    await privacyRedactionFeature.contributeModelAdapters!(scope)[0].configureContext!(context as never)
    const middleware = context.middlewares![0]
    const transformed = await middleware.transformParams!({ params: message('alice@example.com') } as never)
    await middleware.wrapGenerate!({ params: transformed, doGenerate: async () => ({ content: [] }) } as never)

    expect(mockResolveAgentAttribution).toHaveBeenCalledWith('sess-1')
    expect(mockAuditEnqueue.mock.calls.at(-1)?.[0]).toMatchObject({
      sourceType: 'agent',
      sourceName: '测试',
      sourceAgentId: 'agent-1'
    })
    expect(mockBroadcastLive.mock.calls.at(-1)?.[0]).toMatchObject({
      sourceType: 'agent',
      sourceName: '测试',
      sourceAgentId: 'agent-1',
      sourceAgentType: 'local',
      sourceAgentPresetId: 'opencode'
    })
  })
})
