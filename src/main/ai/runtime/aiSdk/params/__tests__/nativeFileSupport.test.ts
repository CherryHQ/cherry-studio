import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE, MODEL_CAPABILITY } from '@shared/data/types/model'

import { makeModel } from '../../../../__tests__/fixtures/model'
import { makeProvider } from '../../../../__tests__/fixtures/provider'
import { resolveNativeFileSupport } from '../nativeFileSupport'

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

  it.each([
    ['google-vertex-anthropic', ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 'claude-sonnet-4-5', true],
    ['google-vertex-anthropic', ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 'deepseek-chat', false],
    ['azure-anthropic', ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 'claude-sonnet-4-5', true],
    ['azure-anthropic', ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 'my-claude-deployment', true],
    ['openai-compatible', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'deepseek-chat', false]
  ] as const)(
    'resolves native pdf support for %s (%s) -> %s',
    (aiSdkProviderId, endpointType, apiModelId, expected) => {
      const ns = resolveNativeFileSupport(
        makeProvider({ id: aiSdkProviderId }),
        makeModel({ id: `${aiSdkProviderId}::${apiModelId}`, apiModelId, name: apiModelId }),
        { aiSdkProviderId, runtimeProviderId: aiSdkProviderId, endpointType }
      )

      expect(ns.pdf).toBe(expected)
    }
  )

  it.each([
    ['azure', 'azure-anthropic', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'claude-sonnet-4-5', true],
    ['azure-responses', 'azure-responses', ENDPOINT_TYPE.OPENAI_RESPONSES, 'production', true],
    ['azure-responses', 'azure-responses', ENDPOINT_TYPE.OPENAI_RESPONSES, 'gpt-4o-image-analysis', true],
    ['azure', 'azure', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, 'deepseek-r1', false],
    ['google-vertex', 'google-vertex-anthropic', ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT, 'claude-sonnet-4-5', true],
    ['google-vertex', 'google-vertex-maas', ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT, 'meta/llama-4-scout-maas', false],
    ['bedrock', 'bedrock', ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 'global.anthropic.claude-sonnet-4-6', false],
    ['bedrock', 'bedrock', ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 'amazon.nova-lite-v1:0', false],
    ['bedrock', 'bedrock', ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 'amazon.nova-pro-v1:0', false]
  ] as const)(
    'resolves native pdf support using runtimeProviderId (%s -> %s, %s, %s)',
    (aiSdkProviderId, runtimeProviderId, endpointType, apiModelId, expected) => {
      const ns = resolveNativeFileSupport(
        makeProvider({ id: aiSdkProviderId }),
        makeModel({ id: `${aiSdkProviderId}::${apiModelId}`, apiModelId, name: apiModelId }),
        { aiSdkProviderId, runtimeProviderId, endpointType }
      )

      expect(ns.pdf).toBe(expected)
    }
  )
})
