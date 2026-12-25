import { renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE, type Model, MODEL_CAPABILITY } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { useAgentModelFilter } from '../useAgentModelFilter'

function model(capabilities: Model['capabilities'] = []): Model {
  return {
    id: 'openai::gpt-4o',
    providerId: 'openai',
    name: 'GPT-4o',
    contextWindow: 128_000,
    capabilities,
    supportsStreaming: true,
    isEnabled: true,
    isHidden: false
  }
}

const providers = {
  openai: { id: 'openai', defaultChatEndpoint: 'openai-chat-completions', authType: 'api-key' },
  anthropic: { id: 'anthropic', defaultChatEndpoint: 'anthropic-messages', authType: 'api-key' },
  gemini: { id: 'gemini', defaultChatEndpoint: 'google-generate-content', authType: 'api-key' },
  vertex: {
    id: 'vertex',
    defaultChatEndpoint: 'google-generate-content',
    endpointConfigs: { 'google-generate-content': { adapterFamily: 'google-vertex' } },
    authType: 'iam-gcp'
  }
} as const satisfies Record<string, Partial<Provider>>

describe('useAgentModelFilter', () => {
  it('allows Gemini provider models for Claude Code agents', () => {
    const { result } = renderHook(() => useAgentModelFilter('claude-code'))

    expect(result.current({ ...model(), providerId: 'gemini', id: 'gemini::gemini-2.5-pro' })).toBe(true)
    expect(result.current({ ...model(), providerId: 'google-custom', id: 'google-custom::gemini-2.5-pro' })).toBe(true)
  })

  it('continues to reject non-chat model classes for regular agents', () => {
    const { result } = renderHook(() => useAgentModelFilter(undefined))

    expect(result.current(model())).toBe(true)
    expect(result.current(model([MODEL_CAPABILITY.EMBEDDING]))).toBe(false)
  })

  describe.each(['pi-durable'] as const)('%s agents', (agentType) => {
    it('allows models on providers pi can drive', () => {
      const { result } = renderHook(() => useAgentModelFilter(agentType))

      expect(
        result.current({ ...model(), providerId: 'openai', id: 'openai::gpt-4o' }, providers.openai as Provider)
      ).toBe(true)
      expect(
        result.current(
          { ...model(), providerId: 'anthropic', id: 'anthropic::claude-sonnet' },
          providers.anthropic as Provider
        )
      ).toBe(true)
      expect(
        result.current({ ...model(), providerId: 'gemini', id: 'gemini::gemini-2.5-pro' }, providers.gemini as Provider)
      ).toBe(true)
    })

    it('keeps gateway-routable models available while filtering missing providers', () => {
      const { result } = renderHook(() => useAgentModelFilter(agentType))

      // Vertex retains its model through the local gateway.
      expect(
        result.current({ ...model(), providerId: 'vertex', id: 'vertex::gemini-2.5-pro' }, providers.vertex as Provider)
      ).toBe(true)
      // Unknown provider (no entry) cannot be resolved → filtered.
      expect(result.current({ ...model(), providerId: 'ghost', id: 'ghost::model' })).toBe(false)
    })

    it('still rejects non-chat model classes for pi', () => {
      const { result } = renderHook(() => useAgentModelFilter(agentType))

      expect(result.current({ ...model([MODEL_CAPABILITY.EMBEDDING]), providerId: 'openai' })).toBe(false)
    })

    it('rejects a native-compatible model whose provider id cannot be routed by the gateway', () => {
      const { result } = renderHook(() => useAgentModelFilter(agentType))
      const provider = { ...providers.anthropic, id: 'custom:anthropic' } as Provider

      expect(result.current({ ...model(), id: 'custom:anthropic::claude', providerId: provider.id }, provider)).toBe(
        false
      )
    })
  })

  it.each([undefined, 'claude-code', 'pi-durable'] as const)(
    'filters custom OpenAI-compatible video and image generation models while keeping chat models for %s',
    (agentType) => {
      const customProvider = {
        id: 'agnes-custom',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        authType: 'api-key'
      } as Provider
      const { result } = renderHook(() => useAgentModelFilter(agentType))

      const chatModel: Model = {
        ...model([]),
        id: 'agnes-custom::agnes-chat-2.5',
        providerId: 'agnes-custom',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
      }
      const videoModel: Model = {
        ...model([MODEL_CAPABILITY.VIDEO_GENERATION]),
        id: 'agnes-custom::agnes-video-2.5-flash',
        providerId: 'agnes-custom',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_VIDEO_GENERATION]
      }
      const imageModel: Model = {
        ...model([MODEL_CAPABILITY.IMAGE_GENERATION]),
        id: 'agnes-custom::agnes-image-2.5-flash',
        providerId: 'agnes-custom',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]
      }

      expect(result.current(chatModel, customProvider)).toBe(true)
      expect(result.current(videoModel, customProvider)).toBe(false)
      expect(result.current(imageModel, customProvider)).toBe(false)
    }
  )
})
