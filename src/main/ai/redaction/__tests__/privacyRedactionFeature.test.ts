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
})
