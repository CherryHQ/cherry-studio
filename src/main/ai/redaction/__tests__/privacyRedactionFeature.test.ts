import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DEFAULT_REDACTION_SETTINGS, type RedactionSettings } from '@shared/data/types/redaction'

const { mockAuditEnqueue, mockBroadcastLive } = vi.hoisted(() => ({
  mockAuditEnqueue: vi.fn(),
  mockBroadcastLive: vi.fn()
}))

vi.mock('@data/services/RedactionAuditService', () => ({
  redactionAuditService: {
    enqueueRequestAudit: mockAuditEnqueue,
    revealOriginalByHash: vi.fn(() => null),
    clearAll: vi.fn(() => 0),
    cleanupExpired: vi.fn(() => 0)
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

  it('masks outbound text while preserving encrypted provider metadata and restores split stream + tool calls', async () => {
    const settings: RedactionSettings = { ...DEFAULT_REDACTION_SETTINGS, enabled: true }
    const middleware = createPrivacyRedactionMiddleware(baseContext, () => settings)
    const secretEmail = 'alice@example.com'
    const secretPass = 'pass"word\n123'

    const originalParams: LanguageModelV3CallOptions = {
      prompt: [
        { role: 'system', content: `Notify ${secretEmail}` },
        {
          role: 'user',
          content: [{ type: 'text', text: `Use PASSWORD=${secretPass}` }]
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

    const mapper = redactionService.sessions.getOrCreate(baseContext.sessionId)
    const passToken = mapper.getOrCreatePlaceholder(secretPass, 'password')

    const { stream } = await middleware.wrapStream!({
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
    detectEntities.mockResolvedValue([[], [person]])
    const result = await redactionService.redactTextsSafe(['Hi', ' ', 'Alice'], 'valid', strictSettings)
    expect(result.degraded).toBe(false)
    expect(result.results.map((item) => item.redactedText)).toEqual(['Hi', ' ', '[CS_PERSON_1]'])
  })

  it.each([
    { invalid: 'missing item', batch: [[person]] },
    { invalid: 'extra item', batch: [[person], [], []] },
    { invalid: 'null item', batch: [[person], null] },
    { invalid: 'wrong value', batch: [[{ ...person, value: 'Other' }], []] },
    { invalid: 'out-of-bounds offset', batch: [[{ ...person, end: 6 }], []] },
    { invalid: 'unknown label', batch: [[{ ...person, label: 'unknown' }], []] },
    { invalid: 'non-finite score', batch: [[{ ...person, score: NaN }], []] }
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

  it('integrates L3 local NER hits and prefers L1/L2 on overlaps', async () => {
    const text = 'Contact 张三 at alice@example.com'
    const start = text.indexOf('张三')
    detectEntities.mockResolvedValueOnce([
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
    ])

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
    expect(result.degradedReason).toContain('timed out')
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
    await middleware.transformParams!({
      params: {
        prompt: [
          { role: 'user', content: [{ type: 'text', text: 'old alice@example.com 13800138000' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'ack' }] },
          { role: 'user', content: [{ type: 'text', text: 'echo bob@example.com' }] }
        ]
      }
    } as never)

    const { stream } = await middleware.wrapStream!({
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
})
