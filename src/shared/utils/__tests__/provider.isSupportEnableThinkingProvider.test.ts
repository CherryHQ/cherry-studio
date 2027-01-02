import { describe, expect, it } from 'vitest'

import type { Provider } from '@shared/data/types/provider'

import { isSupportEnableThinkingProvider } from '../provider'

const provider = (id: string, presetProviderId?: string): Provider =>
  ({ id, presetProviderId, defaultChatEndpoint: 'openai-chat-completions' }) as Provider

describe('isSupportEnableThinkingProvider', () => {
  it.each(['ollama', 'lmstudio', 'nvidia', 'gpustack'])(
    'rejects a copied %s provider through its preset identity',
    (preset) => {
      expect(isSupportEnableThinkingProvider(provider(`${preset}-copy`, preset))).toBe(false)
    }
  )

  it('keeps enable_thinking for providers without an excluded preset', () => {
    expect(isSupportEnableThinkingProvider(provider('my-vllm'))).toBe(true)
  })
})
