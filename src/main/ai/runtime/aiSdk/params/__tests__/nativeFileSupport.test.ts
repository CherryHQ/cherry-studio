import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE, MODEL_CAPABILITY } from '@shared/data/types/model'

import { makeModel } from '../../../../__tests__/fixtures/model'
import { makeProvider } from '../../../../__tests__/fixtures/provider'
import {
  DASHSCOPE_NATIVE_IMAGE_MIME_TYPES,
  GEMINI_NATIVE_IMAGE_MIME_TYPES,
  resolveNativeFileSupport,
  STANDARD_NATIVE_IMAGE_MIME_TYPES
} from '../nativeFileSupport'

describe('resolveNativeFileSupport', () => {
  it.each(['aihubmix', 'custom-aihubmix'])('preserves Astra audio but gates video for %s', (id) => {
    const result = resolveNativeFileSupport(
      makeProvider({ id, presetProviderId: 'aihubmix' }),
      makeModel({ apiModelId: 'gpt-6.3-astra', inputModalities: ['text', 'audio', 'video'] }),
      {
        aiSdkProviderId: 'aihubmix',
        runtimeProviderId: 'aihubmix',
        endpointType: ENDPOINT_TYPE.OPENAI_RESPONSES
      }
    )
    expect(result).toMatchObject({ audio: true, video: false, audioInputPolicy: 'openai-responses' })
  })

  it.each([
    ['openai', 'openai', 'gpt-6.3-astra', true],
    ['custom', 'openai', 'gpt-6.3-astra', true],
    ['openai-codex', 'openai', 'gpt-6.3-astra', false],
    ['openai', 'openai', 'gpt-6.2-astra', false],
    ['openai', 'openai-chat', 'gpt-6.3-astra', false]
  ] as const)('gates Astra media for %s via %s (%s)', (providerId, runtimeProviderId, apiModelId, supported) => {
    const result = resolveNativeFileSupport(
      makeProvider({ id: providerId }),
      makeModel({ apiModelId, inputModalities: ['text', 'audio', 'video'] }),
      { aiSdkProviderId: 'openai', runtimeProviderId, endpointType: ENDPOINT_TYPE.OPENAI_RESPONSES }
    )
    expect(result).toMatchObject({ audio: supported, video: supported })
  })

  it.each([
    ['openai', ENDPOINT_TYPE.OPENAI_RESPONSES, false, false],
    ['anthropic', ENDPOINT_TYPE.ANTHROPIC_MESSAGES, false, false],
    ['bedrock', ENDPOINT_TYPE.ANTHROPIC_MESSAGES, false, false],
    ['xai', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, false, false],
    ['mistral', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, false, false],
    ['groq', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, false, false],
    ['perplexity', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, false, false],
    ['openai-chat', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, true, false],
    ['openai-compatible', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, true, false],
    ['google', ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT, true, true],
    ['google-vertex', ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT, true, true],
    ['openrouter', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, true, true],
    ['local-llm', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, true, true]
  ])('intersects model media capability with the $0 converter', (aiSdkProviderId, endpointType, audio, video) => {
    const model = makeModel({
      id: 'provider::multimodal',
      apiModelId: 'multimodal',
      name: 'multimodal',
      capabilities: [MODEL_CAPABILITY.AUDIO_RECOGNITION, MODEL_CAPABILITY.VIDEO_RECOGNITION]
    })
    const ns = resolveNativeFileSupport(makeProvider({ id: aiSdkProviderId }), model, {
      aiSdkProviderId,
      runtimeProviderId: aiSdkProviderId,
      endpointType
    })

    expect(ns.audio).toBe(audio)
    expect(ns.video).toBe(video)
  })

  it.each([ENDPOINT_TYPE.ANTHROPIC_MESSAGES, ENDPOINT_TYPE.OPENAI_RESPONSES])(
    'lets the resolved %s protocol deny override OpenRouter media support',
    (endpointType) => {
      const ns = resolveNativeFileSupport(
        makeProvider({ id: 'openrouter' }),
        makeModel({
          id: 'openrouter::multimodal',
          apiModelId: 'multimodal',
          name: 'multimodal',
          capabilities: [MODEL_CAPABILITY.AUDIO_RECOGNITION, MODEL_CAPABILITY.VIDEO_RECOGNITION]
        }),
        { aiSdkProviderId: 'openrouter', runtimeProviderId: 'openrouter', endpointType }
      )

      expect(ns.audio).toBe(false)
      expect(ns.video).toBe(false)
    }
  )

  it.each([
    [ENDPOINT_TYPE.ANTHROPIC_MESSAGES, false, false],
    [ENDPOINT_TYPE.OPENAI_RESPONSES, false, false],
    [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, true, false],
    [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT, true, true]
  ])('uses the resolved $0 endpoint for a multi-backend provider', (endpointType, audio, video) => {
    const ns = resolveNativeFileSupport(
      makeProvider({ id: 'aihubmix' }),
      makeModel({
        id: 'aihubmix::multimodal',
        apiModelId: 'multimodal',
        name: 'multimodal',
        capabilities: [MODEL_CAPABILITY.AUDIO_RECOGNITION, MODEL_CAPABILITY.VIDEO_RECOGNITION]
      }),
      { aiSdkProviderId: 'aihubmix', runtimeProviderId: 'aihubmix', endpointType }
    )

    expect(ns.audio).toBe(audio)
    expect(ns.video).toBe(video)
  })

  it('uses the actual runtime converter when it differs from the resolved adapter family', () => {
    const ns = resolveNativeFileSupport(
      makeProvider({ id: 'google-vertex' }),
      makeModel({
        id: 'google-vertex::partner-model',
        apiModelId: 'partner-model',
        name: 'partner-model',
        capabilities: [MODEL_CAPABILITY.AUDIO_RECOGNITION, MODEL_CAPABILITY.VIDEO_RECOGNITION]
      }),
      {
        aiSdkProviderId: 'google-vertex',
        runtimeProviderId: 'google-vertex-maas',
        endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
      }
    )

    expect(ns.audio).toBe(true)
    expect(ns.video).toBe(false)
  })

  it('restricts imageMimeTypes to standard web formats except Gemini Google/Vertex endpoints', () => {
    const anthropic = resolveNativeFileSupport(
      makeProvider({ id: 'anthropic' }),
      makeModel({
        apiModelId: 'claude-sonnet-4-5',
        capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION]
      }),
      { aiSdkProviderId: 'anthropic', runtimeProviderId: 'anthropic', endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES }
    )
    expect(anthropic.imageMimeTypes).toBe(STANDARD_NATIVE_IMAGE_MIME_TYPES)

    const vertexAnthropic = resolveNativeFileSupport(
      makeProvider({ id: 'google-vertex-anthropic' }),
      makeModel({
        apiModelId: 'claude-sonnet-4-5',
        capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION]
      }),
      {
        aiSdkProviderId: 'google-vertex',
        runtimeProviderId: 'google-vertex-anthropic',
        endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
      }
    )
    expect(vertexAnthropic.imageMimeTypes).toBe(STANDARD_NATIVE_IMAGE_MIME_TYPES)

    const gemini = resolveNativeFileSupport(
      makeProvider({ id: 'google' }),
      makeModel({
        id: 'google::gemini-2.5-pro',
        apiModelId: 'gemini-2.5-pro',
        name: 'gemini-2.5-pro',
        capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION]
      }),
      {
        aiSdkProviderId: 'google',
        runtimeProviderId: 'google',
        endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
      }
    )
    expect(gemini.imageMimeTypes).toBe(GEMINI_NATIVE_IMAGE_MIME_TYPES)

    const vertexGemini = resolveNativeFileSupport(
      makeProvider({ id: 'google-vertex' }),
      makeModel({
        id: 'google-vertex::gemini-2.5-pro',
        apiModelId: 'gemini-2.5-pro',
        name: 'gemini-2.5-pro',
        capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION]
      }),
      {
        aiSdkProviderId: 'google-vertex',
        runtimeProviderId: 'google-vertex',
        endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
      }
    )
    expect(vertexGemini.imageMimeTypes).toBe(GEMINI_NATIVE_IMAGE_MIME_TYPES)

    const dashscope = resolveNativeFileSupport(
      makeProvider({ id: 'dashscope' }),
      makeModel({
        id: 'dashscope::qwen3-vl-plus',
        apiModelId: 'qwen3-vl-plus',
        capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION]
      }),
      {
        aiSdkProviderId: 'dashscope',
        runtimeProviderId: 'dashscope',
        endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      }
    )
    expect(dashscope.imageMimeTypes).toBe(DASHSCOPE_NATIVE_IMAGE_MIME_TYPES)
    expect(dashscope.imageMimeTypes?.has('image/bmp')).toBe(true)
    expect(dashscope.imageMimeTypes?.has('image/heic')).toBe(true)
    expect(dashscope.imageMimeTypes?.has('image/heif')).toBe(false)

    const clonedDashscope = resolveNativeFileSupport(
      makeProvider({ id: 'custom-dashscope', presetProviderId: 'dashscope' }),
      makeModel({ apiModelId: 'qwen3-vl-plus', capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION] }),
      {
        aiSdkProviderId: 'openai-compatible',
        runtimeProviderId: 'openai-compatible',
        endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      }
    )
    expect(clonedDashscope.imageMimeTypes).toBe(DASHSCOPE_NATIVE_IMAGE_MIME_TYPES)

    const dashscopeAnthropic = resolveNativeFileSupport(
      makeProvider({ id: 'dashscope' }),
      makeModel({ apiModelId: 'claude-sonnet', capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION] }),
      {
        aiSdkProviderId: 'anthropic',
        runtimeProviderId: 'anthropic',
        endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
      }
    )
    expect(dashscopeAnthropic.imageMimeTypes).toBe(STANDARD_NATIVE_IMAGE_MIME_TYPES)
  })
})
