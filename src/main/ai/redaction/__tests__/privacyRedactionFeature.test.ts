import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { beforeEach, describe, expect, it, vi } from 'vitest'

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
    redactionService.sessions.clearAll()
    vi.spyOn(redactionService, 'broadcastLiveEvent').mockImplementation(mockBroadcastLive)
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
    const spy = vi.spyOn(redactionService.sessions, 'getOrCreate')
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
    expect(spy).toHaveBeenCalled()
  })

  it('integrates L3 local NER hits, prefers L1/L2 on overlaps, and degrades to L1/L2 on timeout', async () => {
    const l3Settings: RedactionSettings = {
      ...DEFAULT_REDACTION_SETTINGS,
      enabled: true,
      layers: { secrets: true, rules: true, localModel: true }
    }
    const text = 'Contact 张三 at alice@example.com'

    const l3Spy = vi.spyOn(redactionService, 'detectLocalModelSpansBatch').mockResolvedValueOnce({
      spansByText: [
        [
          {
            start: text.indexOf('张三'),
            end: text.indexOf('张三') + 2,
            value: '张三',
            layer: 'local_model',
            category: 'person',
            confidence: 0.93
          },
          // Overlapping email should lose to L2 rule detector.
          {
            start: text.indexOf('alice@example.com'),
            end: text.indexOf('alice@example.com') + 'alice@example.com'.length,
            value: 'alice@example.com',
            layer: 'local_model',
            category: 'email',
            confidence: 0.95
          }
        ]
      ],
      degraded: false,
      degradedReason: null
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

    l3Spy.mockRestore()

    // Timeout / error in fail-open mode still lets L1/L2 protect the request and marks degraded.
    const timeoutRes = await redactionService.redactTextsSafe([text], 'topic-l3-degraded', l3Settings, {
      localModelDetector: async () => {
        throw new Error('Local redaction inference timed out (150ms)')
      }
    })
    expect(timeoutRes.degraded).toBe(true)
    expect(timeoutRes.degradedReason).toContain('timed out')
    expect(timeoutRes.results[0].redactedText).toContain('[CS_EMAIL_1]')
    expect(timeoutRes.results[0].redactedText).toContain('张三')

    // Fail-closed blocks when L3 fails.
    await expect(
      redactionService.redactTextsSafe(
        [text],
        'topic-l3-closed',
        { ...l3Settings, failureMode: 'fail-closed' },
        {
          localModelDetector: async () => {
            throw new Error('Local redaction inference timed out (150ms)')
          }
        }
      )
    ).rejects.toThrow(RedactionBlockedError)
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
