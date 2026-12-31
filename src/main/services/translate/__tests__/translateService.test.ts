import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { CHERRYAI_DEFAULT_UNIQUE_MODEL_ID, CHERRYAI_PROVIDER_ID } from '@shared/data/presets/cherryai'
import { MODEL_CAPABILITY } from '@shared/data/types/model'
import type { TranslateLanguage } from '@shared/data/types/translate'

interface ControlledTranslateStream {
  fullStream: AsyncIterable<{ type: string; id?: string; text?: string; error?: unknown }>
  push: (part: { type: string; id?: string; text?: string; error?: unknown }) => void
  finish: () => void
}

function createControlledTranslateStream(): ControlledTranslateStream {
  const queue: Array<{ type: string; id?: string; text?: string; error?: unknown }> = []
  let ended = false
  let notify: (() => void) | null = null
  const wake = () => {
    const fn = notify
    notify = null
    fn?.()
  }
  return {
    fullStream: {
      async *[Symbol.asyncIterator]() {
        while (true) {
          if (queue.length > 0) {
            yield queue.shift()!
            continue
          }
          if (ended) return
          await new Promise<void>((resolve) => {
            notify = resolve
          })
        }
      }
    },
    push(part) {
      queue.push(part)
      wake()
    },
    finish() {
      ended = true
      wake()
    }
  }
}

const translateStreams: ControlledTranslateStream[] = []
const streamSingleStepMock = vi.fn(() => {
  const controlled = createControlledTranslateStream()
  translateStreams.push(controlled)
  return Promise.resolve({ fullStream: controlled.fullStream })
})

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    AiService: { streamSingleStep: streamSingleStepMock }
  } as never)
})

const getByKeyMock = vi.fn()
vi.mock('@main/data/services/ModelService', () => ({
  modelService: { getByKey: getByKeyMock }
}))

const getByProviderIdMock = vi.fn()
vi.mock('@main/data/services/ProviderService', () => ({
  providerService: { getByProviderId: getByProviderIdMock }
}))

const getByLangCodeMock = vi.fn()
vi.mock('@main/data/services/TranslateLanguageService', () => ({
  translateLanguageService: { getByLangCode: getByLangCodeMock }
}))

interface MockWebContentsListener {
  id: string
  sender: unknown
  streamId: string
  onChunk: ReturnType<typeof vi.fn>
  onDone: ReturnType<typeof vi.fn>
  onPaused: ReturnType<typeof vi.fn>
  onError: ReturnType<typeof vi.fn>
  isAlive: ReturnType<typeof vi.fn>
}

const listeners: MockWebContentsListener[] = []

// `WebContentsListener` writes to `event.sender.send(...)` — stub it so the
// test doesn't need a real WebContents.
vi.mock('../../../ai/streamManager/listeners/WebContentsListener', () => ({
  WebContentsListener: vi.fn().mockImplementation(function WebContentsListenerMock(sender: unknown, streamId: string) {
    const listener: MockWebContentsListener = {
      id: `wc:test:${streamId}`,
      sender,
      streamId,
      onChunk: vi.fn(),
      onDone: vi.fn(),
      onPaused: vi.fn(),
      onError: vi.fn(),
      isAlive: vi.fn(() => true)
    }
    listeners.push(listener)
    return listener
  })
}))

const { makeModel } = await import('../../../ai/__tests__/fixtures')
const { translateService } = await import('../translateService')

const TARGET: TranslateLanguage = {
  langCode: 'en-us',
  value: 'English',
  emoji: '🇺🇸',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
} as unknown as TranslateLanguage

const fakeSender = { id: 1 } as unknown as Electron.WebContents

beforeEach(() => {
  MockMainPreferenceServiceUtils.resetMocks()
  getByKeyMock.mockReset()
  getByProviderIdMock.mockReset().mockImplementation((providerId: string) => ({ id: providerId, isEnabled: true }))
  getByLangCodeMock.mockReset()
  translateStreams.length = 0
  listeners.length = 0
  streamSingleStepMock.mockReset().mockImplementation(() => {
    const controlled = createControlledTranslateStream()
    translateStreams.push(controlled)
    return Promise.resolve({ fullStream: controlled.fullStream })
  })
})

describe('translateService.resolveTranslatePayload', () => {
  it('interpolates {{target_language}} and {{text}} into the configured prompt', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.translate.model_id', 'openai::gpt-4o')
    MockMainPreferenceServiceUtils.setPreferenceValue(
      'feature.translate.model_prompt',
      'Translate to {{target_language}}: {{text}}'
    )
    getByKeyMock.mockReturnValue(makeModel({ id: 'openai::gpt-4o', name: 'GPT-4o' }))

    const payload = translateService.resolveTranslatePayload('hello', TARGET)

    expect(payload.uniqueModelId).toBe('openai::gpt-4o')
    expect(payload.content).toBe('Translate to English: hello')
    expect(getByKeyMock).toHaveBeenCalledWith('openai', 'gpt-4o')
  })

  it('interpolates replacement tokens and placeholder-shaped values literally', () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.translate.model_id', 'openai::gpt-4o')
    MockMainPreferenceServiceUtils.setPreferenceValue(
      'feature.translate.model_prompt',
      'A {{target_language}} B {{text}} C {{target_language}} D {{text}}'
    )
    getByKeyMock.mockReturnValue(makeModel({ id: 'openai::gpt-4o', name: 'GPT-4o' }))
    const sourceText = "$$E=mc^2$$ | $& | $` | $' | {{target_language}}"
    const targetLanguage = {
      ...TARGET,
      value: "$$English$$ | $& | $` | $' | {{text}}"
    }

    const payload = translateService.resolveTranslatePayload(sourceText, targetLanguage)

    expect(payload.content).toBe(`A ${targetLanguage.value} B ${sourceText} C ${targetLanguage.value} D ${sourceText}`)
  })

  it('skips interpolation for Qwen MT models — passes raw source text', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.translate.model_id', 'dashscope::qwen-mt-turbo')
    MockMainPreferenceServiceUtils.setPreferenceValue(
      'feature.translate.model_prompt',
      'Translate to {{target_language}}: {{text}}'
    )
    getByKeyMock.mockReturnValue(
      makeModel({
        id: 'dashscope::qwen-mt-turbo',
        providerId: 'dashscope',
        apiModelId: 'qwen-mt-turbo',
        name: 'Qwen MT Turbo'
      })
    )

    const payload = translateService.resolveTranslatePayload('原文', TARGET)

    expect(payload.uniqueModelId).toBe('dashscope::qwen-mt-turbo')
    expect(payload.content).toBe('原文')
  })

  it('throws translate.error.not_configured when the translate model preference is unset', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.translate.model_id', '')

    expect(() => translateService.resolveTranslatePayload('source', TARGET)).toThrow('translate.error.not_configured')
    expect(getByKeyMock).not.toHaveBeenCalled()
  })

  it('throws translate.error.not_configured when the model row is missing', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.translate.model_id', 'openai::gpt-4o')
    getByKeyMock.mockImplementation(() => {
      throw new Error('not found')
    })

    expect(() => translateService.resolveTranslatePayload('source', TARGET)).toThrow('translate.error.not_configured')
  })

  it('treats a model rejected by the provider service as not configured', () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.translate.model_id', 'global-only::model')
    getByProviderIdMock.mockImplementationOnce(() => {
      throw new Error('provider not found')
    })

    expect(() => translateService.resolveTranslatePayload('source', TARGET)).toThrow('translate.error.not_configured')
  })
})

describe('translateService.open', () => {
  beforeEach(() => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.translate.model_id', 'openai::gpt-4o')
    MockMainPreferenceServiceUtils.setPreferenceValue(
      'feature.translate.model_prompt',
      'Translate to {{target_language}}: {{text}}'
    )
    getByKeyMock.mockReturnValue(makeModel({ id: 'openai::gpt-4o', name: 'GPT-4o' }))
    getByLangCodeMock.mockReturnValue(TARGET)
    MockMainPreferenceServiceUtils.setMultiplePreferenceValues({
      'feature.translate.enable_temperature': true,
      'feature.translate.temperature': 0.3
    })
  })

  it.each([
    [
      'disabled Decisions default',
      makeModel({
        id: 'openrouter::typesafe/jev-1.13',
        providerId: 'openrouter',
        isEnabled: false,
        supportsChat: false
      }),
      {}
    ],
    ['disabled chat model', makeModel({ isEnabled: false }), {}],
    ['non-chat model', makeModel({ supportsChat: false }), {}],
    ['embedding model', makeModel({ capabilities: [MODEL_CAPABILITY.EMBEDDING] }), {}],
    ['disabled provider', makeModel(), { isEnabled: false }],
    ['agent-only provider', makeModel(), { authMethods: ['external-cli'] }]
  ] as const)('rejects %s before streaming', (_, model, provider) => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.translate.model_id', model.id)
    getByKeyMock.mockReturnValue(model)
    getByProviderIdMock.mockReturnValue({ id: model.providerId, isEnabled: true, ...provider })

    expect(() => translateService.resolveTranslatePayload('Hello', TARGET)).toThrow('translate.error.not_configured')
    expect(() =>
      translateService.open(fakeSender, {
        streamId: 'translate:unavailable',
        text: 'Hello',
        targetLangCode: 'en-us'
      })
    ).toThrow('translate.error.not_configured')
    expect(streamSingleStepMock).not.toHaveBeenCalled()
  })

  it('streams the built-in CherryAI default as a utility task', () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.translate.model_id', CHERRYAI_DEFAULT_UNIQUE_MODEL_ID)
    getByKeyMock.mockReturnValue(makeModel({ id: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID, providerId: CHERRYAI_PROVIDER_ID }))

    translateService.open(fakeSender, { streamId: 'translate:default', text: 'Hello', targetLangCode: 'en-us' })

    expect(streamSingleStepMock).toHaveBeenCalledWith(
      expect.objectContaining({
        uniqueModelId: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID,
        utilityTask: true
      })
    )
  })

  it.each(['none', 'default'] as const)(
    'sends the displayed application default for stored %s without rewriting it',
    (stored) => {
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.translate.reasoning_effort', stored)
      MockMainPreferenceServiceUtils.setPreferenceValue('feature.translate.model_id', 'openai::gpt-5-mini')
      getByKeyMock.mockReturnValue(
        makeModel({
          id: 'openai::gpt-5-mini',
          apiModelId: 'gpt-5-mini',
          capabilities: [MODEL_CAPABILITY.REASONING],
          reasoning: {
            controls: [{ kind: 'effort', values: ['minimal', 'low', 'medium', 'high'] }],
            selectableEfforts: ['minimal', 'low', 'medium', 'high']
          }
        })
      )

      translateService.open(fakeSender, {
        streamId: 'translate:application-default',
        text: 'Hello',
        targetLangCode: 'en-us'
      })

      expect(streamSingleStepMock).toHaveBeenCalledWith(expect.objectContaining({ reasoningEffort: 'low' }))
      expect(MockMainPreferenceServiceUtils.getPreferenceValue('feature.translate.reasoning_effort')).toBe(stored)
    }
  )

  it('uses the renderer-supplied streamId, resolves the DTO, and dispatches via AiService.streamSingleStep', async () => {
    const streamId = 'translate:caller-supplied-id'
    const result = translateService.open(fakeSender, {
      streamId,
      text: 'hello',
      targetLangCode: 'en-us'
    })

    expect(getByLangCodeMock).toHaveBeenCalledWith('en-us')
    expect(result.streamId).toBe(streamId)
    expect(streamSingleStepMock).toHaveBeenCalledTimes(1)
    const arg = (
      streamSingleStepMock.mock.calls as unknown as Array<
        [
          {
            conversation: { id: string; topicId: string }
            uniqueModelId: string
            utilityTask?: boolean
            messages: Array<{ role: string; content: string }>
            reasoningEffort?: string
            callOverrides?: Record<string, unknown>
            signal: AbortSignal
          }
        ]
      >
    )[0][0]
    expect(arg.conversation).toEqual({ id: streamId, topicId: streamId })
    expect(arg.uniqueModelId).toBe('openai::gpt-4o')
    expect(arg.messages).toEqual([{ role: 'user', content: 'Translate to English: hello' }])
    // The whole feature hangs off this one argument: drop it and every other
    // assertion in this file still passes while nothing reaches the model.
    expect(arg.callOverrides).toEqual({ temperature: 0.3 })
    // Translation must keep working for a signed-out user on the built-in free model.
    expect(arg.utilityTask).toBe(true)
    expect(arg.signal).toBeInstanceOf(AbortSignal)

    translateStreams[0].push({ type: 'text-delta', id: 't1', text: '你好' })
    translateStreams[0].finish()
    await vi.waitFor(() => {
      expect(listeners[0].onDone).toHaveBeenCalledTimes(1)
    })
    expect(listeners[0].onChunk).toHaveBeenCalledWith({ type: 'text-delta', id: 't1', delta: '你好' }, 'openai::gpt-4o')
    expect(listeners[0].onDone).toHaveBeenCalledWith({
      status: 'success',
      modelId: 'openai::gpt-4o',
      isTopicDone: true
    })
    expect(translateService.abort(streamId)).toBe(false)
  })

  it('aborts an active stream and stops pumping once the sender dies', async () => {
    const streamId = 'translate:abort-id'
    translateService.open(fakeSender, {
      streamId,
      text: 'hello',
      targetLangCode: 'en-us'
    })
    const [{ signal }] = streamSingleStepMock.mock.calls[0] as unknown as [{ signal: AbortSignal }]

    expect(translateService.abort(streamId)).toBe(true)
    expect(signal.aborted).toBe(true)
    expect(signal.reason).toBe('user-requested')
    expect(translateService.abort(streamId)).toBe(false)

    translateStreams[0].finish()
    await vi.waitFor(() => {
      expect(listeners[0].onPaused).toHaveBeenCalledTimes(1)
    })

    const deadStreamId = 'translate:dead-sender'
    translateService.open(fakeSender, {
      streamId: deadStreamId,
      text: 'hello',
      targetLangCode: 'en-us'
    })
    listeners[1].isAlive.mockReturnValue(false)
    translateStreams[1].push({ type: 'text-delta', id: 't1', text: 'late' })
    const [{ signal: deadSignal }] = streamSingleStepMock.mock.calls[1] as unknown as [{ signal: AbortSignal }]
    await vi.waitFor(() => {
      expect(deadSignal.aborted).toBe(true)
    })
    expect(deadSignal.reason).toBe('translate-sender-destroyed')
    expect(listeners[1].onChunk).not.toHaveBeenCalled()
  })

  it('forwards stream errors to WebContentsListener.onError', async () => {
    const streamId = 'translate:error-id'
    translateService.open(fakeSender, {
      streamId,
      text: 'hello',
      targetLangCode: 'en-us'
    })
    translateStreams[0].push({ type: 'error', error: new Error('upstream boom') })

    await vi.waitFor(() => {
      expect(listeners[0].onError).toHaveBeenCalledTimes(1)
    })
    expect(listeners[0].onError).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'error',
        modelId: 'openai::gpt-4o',
        isTopicDone: true,
        error: expect.objectContaining({ message: 'upstream boom' })
      })
    )
  })

  it('rejects a streamId that does not carry the translate prefix', async () => {
    expect(() =>
      translateService.open(fakeSender, {
        streamId: 'agent-session:bogus',
        text: 'hello',
        targetLangCode: 'en-us'
      })
    ).toThrow(/translate:/)
    expect(getByLangCodeMock).not.toHaveBeenCalled()
    expect(streamSingleStepMock).not.toHaveBeenCalled()
  })

  it('throws for an invalid lang code without touching the DTO service or AiService', async () => {
    expect(() =>
      translateService.open(fakeSender, {
        streamId: 'translate:abc',
        text: 'hello',
        targetLangCode: 'not-a-real-code' as any
      })
    ).toThrow('Invalid target language: not-a-real-code')
    expect(getByLangCodeMock).not.toHaveBeenCalled()
    expect(streamSingleStepMock).not.toHaveBeenCalled()
  })

  it('throws for the "unknown" sentinel', async () => {
    expect(() =>
      translateService.open(fakeSender, {
        streamId: 'translate:abc',
        text: 'hello',
        targetLangCode: 'unknown' as any
      })
    ).toThrow('Invalid target language: unknown')
    expect(getByLangCodeMock).not.toHaveBeenCalled()
  })
})

describe('translateService.resolveRequestParameters', () => {
  const enableAll = () => {
    MockMainPreferenceServiceUtils.setMultiplePreferenceValues({
      'feature.translate.enable_temperature': true,
      'feature.translate.temperature': 0.3,
      'feature.translate.enable_top_p': true,
      'feature.translate.top_p': 0.8
    })
  }

  it('sends nothing while every parameter is off, leaving the model at its own defaults', () => {
    const params = translateService.resolveRequestParameters(makeModel())

    expect(params.reasoningEffort).toBe('none')
    expect(params.callOverrides).toEqual({})
  })

  it('sends each enabled parameter', () => {
    enableAll()

    const params = translateService.resolveRequestParameters(makeModel())

    expect(params.callOverrides).toEqual({ temperature: 0.3, topP: 0.8 })
  })

  it('drops a sampling parameter the model rejects and keeps the rest', () => {
    enableAll()
    // Claude 4.5 accepts temperature or topP, never both.
    const model = makeModel({ id: 'anthropic::claude-sonnet-4-5-20250101', providerId: 'anthropic' })

    const params = translateService.resolveRequestParameters(model)

    expect(params.callOverrides).toEqual({ temperature: 0.3 })
  })

  it('drops temperature once the stored effort turns Claude thinking on', () => {
    enableAll()
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.translate.reasoning_effort', 'high')
    const model = makeModel({
      id: 'anthropic::claude-sonnet-4-5-20250101',
      providerId: 'anthropic',
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: { controls: [{ kind: 'effort', values: ['low', 'high'] }], selectableEfforts: ['low', 'high'] }
    })

    const params = translateService.resolveRequestParameters(model)

    expect(params.reasoningEffort).toBe('high')
    expect(params.callOverrides.temperature).toBeUndefined()
  })

  it('keeps temperature when the model declares no effort the stored selection can reach', () => {
    // claude-sonnet-4-5 and four siblings declare only none/auto, so a stored 'high'
    // resolves to nothing and no thinking is sent — the temperature must survive it.
    enableAll()
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.translate.reasoning_effort', 'high')
    const model = makeModel({
      id: 'anthropic::claude-sonnet-4-5',
      providerId: 'anthropic',
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: { controls: [{ kind: 'toggle' }], selectableEfforts: ['none', 'auto'] }
    })

    expect(translateService.resolveRequestParameters(model).callOverrides.temperature).toBe(0.3)
  })

  it('gates sampling against the application default when a stored auto is unsupported', () => {
    enableAll()
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.translate.reasoning_effort', 'auto')
    const model = makeModel({
      id: 'anthropic::claude-sonnet-4-5',
      providerId: 'anthropic',
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: { controls: [{ kind: 'budget', min: 1024, max: 8192 }], selectableEfforts: ['low', 'medium', 'high'] }
    })

    const params = translateService.resolveRequestParameters(model)

    expect(params.reasoningEffort).toBe('medium')
    expect(params.callOverrides.temperature).toBeUndefined()
    expect(MockMainPreferenceServiceUtils.getPreferenceValue('feature.translate.reasoning_effort')).toBe('auto')
  })

  it('drops temperature when the stored effort resolves to a neighbour the model does declare', () => {
    enableAll()
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.translate.reasoning_effort', 'high')
    const model = makeModel({
      id: 'anthropic::claude-sonnet-4-5',
      providerId: 'anthropic',
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: { controls: [{ kind: 'effort', values: ['low', 'medium'] }], selectableEfforts: ['low', 'medium'] }
    })

    expect(translateService.resolveRequestParameters(model).callOverrides.temperature).toBeUndefined()
  })

  it("keeps temperature on the same model when the effort is left at the provider's default", () => {
    enableAll()
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.translate.reasoning_effort', 'default')
    const model = makeModel({
      id: 'anthropic::claude-sonnet-4-5-20250101',
      providerId: 'anthropic',
      capabilities: [MODEL_CAPABILITY.REASONING]
    })

    const params = translateService.resolveRequestParameters(model)

    expect(params.callOverrides.temperature).toBe(0.3)
  })
})
