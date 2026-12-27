/**
 * Unit tests for VENDOR_PATTERNS / matchVendor.
 * Patterns are anchored to the start of the (namespace-stripped) id, so a model resolves to at most
 * one vendor regardless of key insertion order.
 */
import { describe, expect, it } from 'vitest'

import { matchVendor } from '../patterns/vendor-patterns'

describe('matchVendor — anchored, order-independent (#5)', () => {
  it('resolves a cross-vendor id by its leading token, not insertion order', () => {
    expect(matchVendor('deepseek-grok')).toBe('deepseek')
    expect(matchVendor('kimi-grok')).toBe('kimi')
    expect(matchVendor('minimax-gemini')).toBe('minimax')
  })

  it('still resolves the straightforward vendor ids', () => {
    expect(matchVendor('claude-3-5-sonnet')).toBe('anthropic')
    expect(matchVendor('deepseek-r1')).toBe('deepseek')
    expect(matchVendor('grok-4')).toBe('grok')
    expect(matchVendor('mixtral-8x7b')).toBe('mistral')
    expect(matchVendor('k3')).toBe('kimi')
    expect(matchVendor('k3-256k')).toBe('kimi')
    expect(matchVendor('k3po')).toBeUndefined()
  })
})

describe('matchVendor — hunyuan `hy-` is anchored (#6)', () => {
  it('matches the real hunyuan ids', () => {
    expect(matchVendor('hunyuan-t1')).toBe('hunyuan')
    expect(matchVendor('hy-role')).toBe('hunyuan')
  })

  it('matches the versioned `hyN` namespace (hy3-preview)', () => {
    expect(matchVendor('hy3-preview')).toBe('hunyuan')
  })

  it('no longer false-positives on a mid-string `hy`', () => {
    expect(matchVendor('why-model')).toBeUndefined()
    expect(matchVendor('hybrid-model')).toBeUndefined()
  })
})

describe('matchVendor — gemma covers the Ollama-style tags (#7)', () => {
  it('matches gemma-, gemmaN, and gemma: forms', () => {
    expect(matchVendor('gemma-7b')).toBe('gemma')
    expect(matchVendor('gemma2:9b')).toBe('gemma')
    expect(matchVendor('gemma3:27b')).toBe('gemma')
    expect(matchVendor('gemma:2b')).toBe('gemma')
  })
})

describe('matchVendor — creator/runtime parity for doubao + zhipu (#8, #9)', () => {
  it('doubao claims skylark', () => {
    expect(matchVendor('skylark-pro')).toBe('doubao')
  })

  it('zhipu claims codegeex and chatglm', () => {
    expect(matchVendor('codegeex-6b')).toBe('zhipu')
    expect(matchVendor('chatglm-6b')).toBe('zhipu')
    expect(matchVendor('glm-4-6')).toBe('zhipu')
  })
})

describe('matchVendor — creator/runtime parity for openai, mistral, minimax', () => {
  it('openai claims chatgpt, codex, davinci/babbage, dall-e, moderation, and 3/ada embeddings', () => {
    expect(matchVendor('gpt-4o')).toBe('openai')
    expect(matchVendor('chatgpt-image-latest')).toBe('openai') // no \b inside "chatgpt" — needs its own branch
    expect(matchVendor('codex-mini-latest')).toBe('openai')
    expect(matchVendor('davinci-002')).toBe('openai')
    expect(matchVendor('babbage-002')).toBe('openai')
    expect(matchVendor('dall-e-3')).toBe('openai')
    expect(matchVendor('text-moderation-latest')).toBe('openai')
    expect(matchVendor('text-embedding-3-large')).toBe('openai')
    expect(matchVendor('text-embedding-ada-002')).toBe('openai')
  })

  it('openai does NOT steal Google text-embedding-0xx (flat regex set, no per-creator disambiguation)', () => {
    expect(matchVendor('text-embedding-004')).toBeUndefined()
    expect(matchVendor('text-embedding-005')).toBeUndefined()
  })

  it('mistral claims the open-weight / labs prefixes', () => {
    expect(matchVendor('open-mistral-7b')).toBe('mistral')
    expect(matchVendor('open-mixtral-8x22b')).toBe('mistral')
    expect(matchVendor('labs-devstral-small')).toBe('mistral')
    expect(matchVendor('mistral-large-3')).toBe('mistral')
  })

  it('the optional open-/labs- prefix does not over-match non-mistral ids', () => {
    expect(matchVendor('openrouter-auto')).toBeUndefined()
    expect(matchVendor('open-weights-llama')).toBeUndefined()
  })

  it('minimax claims the legacy abab SKUs', () => {
    expect(matchVendor('abab6-5s-chat')).toBe('minimax')
    expect(matchVendor('minimax-m2')).toBe('minimax')
  })
})

describe('matchVendor — AWS Bedrock cross-region Anthropic prefixes', () => {
  it.each([
    'global.anthropic.claude-sonnet-4-6',
    'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
    'eu.anthropic.claude-haiku-4-5-20251001-v1:0',
    'apac.anthropic.claude-3-7-sonnet-20250219-v1:0'
  ])('matches %s as anthropic', (modelId) => {
    expect(matchVendor(modelId)).toBe('anthropic')
  })

  it('does not classify non-Claude Bedrock IDs or cross-vendor IDs as anthropic', () => {
    expect(matchVendor('amazon.nova-pro-v1:0')).toBeUndefined()
    expect(matchVendor('deepseek.r1-v1:0')).toBe('deepseek')
    expect(matchVendor('global.meta.llama4-scout')).toBeUndefined()
    expect(matchVendor('deepseek.anthropic.claude')).toBe('deepseek')
  })
})
