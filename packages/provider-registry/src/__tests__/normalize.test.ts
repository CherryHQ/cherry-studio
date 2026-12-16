/**
 * Unit tests for normalizeModelId and its sub-steps.
 * Pure functions — no mocking required.
 */

import { describe, expect, it } from 'vitest'

import {
  colonVariantTagToHyphen,
  expandKnownPrefixes,
  normalizeModelId,
  normalizeVersionSeparators,
  stripBedrockRevision,
  stripBedrockVendorPrefix,
  stripDateSnapshot,
  stripQuantization,
  stripVariantSuffixes
} from '../utils/normalize'

describe('stripQuantization', () => {
  it('strips a trailing quantization marker', () => {
    expect(stripQuantization('glm-4-5-fp8')).toBe('glm-4-5')
    expect(stripQuantization('llama-3-3-instruct-bf16')).toBe('llama-3-3-instruct')
    expect(stripQuantization('qwen3-a22b-int4')).toBe('qwen3-a22b')
  })

  it.each(['fp8', 'FP8', 'fp16', 'bf16'])('strips a trailing :%s quantization marker', (tag) => {
    expect(stripQuantization(`x/z-image-turbo:${tag}`)).toBe('x/z-image-turbo')
  })

  it.each([
    ':fp8',
    '-fp8',
    'x/z-image-turbo:fp80',
    'x/z-image-turbo:fp8-extra',
    'qwen2.5:7b',
    'gpt-oss:20b',
    'gpt-4o:free',
    'us.anthropic.claude-sonnet-4-5-v1:0',
    'gemma3:q8_0',
    'gemma3:q4_K_M',
    'vidu-image-q2'
  ])('preserves %s when there is no terminal quantization marker after a stem', (modelId) => {
    expect(stripQuantization(modelId)).toBe(modelId)
  })

  it('leaves non-quantized ids untouched', () => {
    expect(stripQuantization('gpt-4o')).toBe('gpt-4o')
    expect(stripQuantization('claude-3-5-sonnet')).toBe('claude-3-5-sonnet')
  })
})

describe('stripDateSnapshot', () => {
  it('strips full trailing date stamps (YYYY[-]MM[-]DD, YYMMDD)', () => {
    expect(stripDateSnapshot('claude-sonnet-4-5-20250929')).toBe('claude-sonnet-4-5')
    expect(stripDateSnapshot('gpt-4o-2024-08-06')).toBe('gpt-4o')
    expect(stripDateSnapshot('kimi-k2-250905')).toBe('kimi-k2')
  })

  it('strips the short MMDD / YYMM stamps too (shared with the build canonicalizer)', () => {
    expect(stripDateSnapshot('deepseek-v3-0324')).toBe('deepseek-v3') // MMDD
    expect(stripDateSnapshot('qwen3-a22b-instruct-2507')).toBe('qwen3-a22b-instruct') // YYMM
  })

  it('drops a trailing @tag', () => {
    expect(stripDateSnapshot('gemini-2-0-flash@001')).toBe('gemini-2-0-flash')
  })

  it('does NOT strip sizes, versions, or a date that is not at the end', () => {
    expect(stripDateSnapshot('glm-4-9b')).toBe('glm-4-9b')
    expect(stripDateSnapshot('qwen3-235b')).toBe('qwen3-235b')
    expect(stripDateSnapshot('gpt-4-0125-preview')).toBe('gpt-4-0125-preview') // date not at end
  })

  it('does NOT strip a 6/8-digit suffix with an invalid month/day', () => {
    expect(stripDateSnapshot('foo-202413')).toBe('foo-202413') // month 24/13 invalid
    expect(stripDateSnapshot('foo-250001')).toBe('foo-250001') // month 00 invalid
  })

  it('build canonicalizer and runtime resolver agree on dated ids', () => {
    // The two used to fork (build stripped MMDD/YYMM, runtime did not) — now one shared helper.
    expect(normalizeModelId('gpt-4-0125')).toBe(normalizeModelId('gpt-4'))
  })
})

describe('stripVariantSuffixes — protected compound prefixes are token-bounded', () => {
  it('still strips a variant when the prefix is only a substring of the last word', () => {
    expect(stripVariantSuffixes('volcano-free')).toBe('volcano')
    expect(stripVariantSuffixes('inferno-search')).toBe('inferno')
  })

  it('still treats `-no` as a real token: routes to the full `-no-think` strip, not a dangling `-no`', () => {
    expect(stripVariantSuffixes('qwen-no-think')).toBe('qwen')
  })
})

describe('normalizeVersionSeparators', () => {
  it('treats _ , . p between digits as version separators', () => {
    expect(normalizeVersionSeparators('glm-4_5')).toBe('glm-4-5')
    expect(normalizeVersionSeparators('claude-3.5-sonnet')).toBe('claude-3-5-sonnet')
    expect(normalizeVersionSeparators('deepseek-v3_1')).toBe('deepseek-v3-1')
  })

  it('only fires between digits', () => {
    expect(normalizeVersionSeparators('gpt_oss')).toBe('gpt_oss')
  })
})

describe('stripBedrockVendorPrefix', () => {
  it('strips a region(s)+vendor dotted prefix from a bedrock arn', () => {
    expect(stripBedrockVendorPrefix('us.anthropic.claude-sonnet-4-5')).toBe('claude-sonnet-4-5')
    expect(stripBedrockVendorPrefix('global.meta.llama4-scout')).toBe('llama4-scout')
    expect(stripBedrockVendorPrefix('anthropic.claude-3-5-haiku')).toBe('claude-3-5-haiku')
    expect(stripBedrockVendorPrefix('qwen.qwen3-coder-480b-a35b')).toBe('qwen3-coder-480b-a35b')
    expect(stripBedrockVendorPrefix('writer.palmyra-x4')).toBe('palmyra-x4')
  })

  it('strips a vendor dash prefix', () => {
    expect(stripBedrockVendorPrefix('meta-llama-3-70b')).toBe('llama-3-70b')
    expect(stripBedrockVendorPrefix('cohere-command-r')).toBe('command-r')
  })

  it('leaves native dotted model ids untouched', () => {
    expect(stripBedrockVendorPrefix('flux.2-pro')).toBe('flux.2-pro')
    expect(stripBedrockVendorPrefix('qwen3.7')).toBe('qwen3.7')
  })
})

describe('stripBedrockRevision', () => {
  it('strips a bedrock arn model revision', () => {
    expect(stripBedrockRevision('claude-sonnet-4-5-v1:0')).toBe('claude-sonnet-4-5')
    expect(stripBedrockRevision('claude-3-5-haiku:0')).toBe('claude-3-5-haiku')
  })

  it('leaves a real version suffix without a colon untouched', () => {
    expect(stripBedrockRevision('whisper-large-v3')).toBe('whisper-large-v3')
  })
})

describe('expandKnownPrefixes', () => {
  it('expands the minimax shorthand (no aggregator-prefix strip swallows mm-)', () => {
    expect(expandKnownPrefixes('mm-m2-1')).toBe('minimax-m2-1')
  })
})

describe('normalizeModelId — spelling variants collapse to one canonical', () => {
  it('folds a bedrock cross-vendor arn to the bare canonical id', () => {
    expect(normalizeModelId('us.anthropic.claude-sonnet-4-5-v1:0')).toBe(normalizeModelId('claude-sonnet-4-5'))
    expect(normalizeModelId('anthropic.claude-3-5-haiku-20241022:0')).toBe(normalizeModelId('claude-3-5-haiku'))
  })

  it('expands mm- → minimax- (the aggregator-prefix pass no longer swallows it)', () => {
    expect(normalizeModelId('mm-m2-1')).toBe('minimax-m2-1')
  })

  it('quantization + underscore + base all normalize to the same id', () => {
    const canonical = normalizeModelId('glm-4-5')
    expect(normalizeModelId('glm-4-5-fp8')).toBe(canonical)
    expect(normalizeModelId('glm-4_5')).toBe(canonical)
  })

  it('folds non-version underscores so HF-style ids resolve (mirrors the catalog)', () => {
    // `bce-embedding-base_v1` (served by netease-youdao/maidalun) must match the dash-only base id.
    expect(normalizeModelId('netease-youdao/bce-embedding-base_v1')).toBe('bce-embedding-base-v1')
    expect(normalizeModelId('maidalun1020/bce-reranker-base_v1')).toBe('bce-reranker-base-v1')
  })

  it('llama instruct quantization/separator spellings collapse', () => {
    const canonical = normalizeModelId('llama-3-3-instruct')
    expect(normalizeModelId('llama-3-3-instruct-fp8')).toBe(canonical)
    expect(normalizeModelId('llama-3_3-instruct')).toBe(canonical)
  })

  it('does NOT collapse host-marker -maas (can carry a size/price distinction)', () => {
    expect(normalizeModelId('gpt-oss-maas')).not.toBe(normalizeModelId('gpt-oss'))
  })

  it('collapses dated snapshots of a line to one bare canonical', () => {
    const canonical = normalizeModelId('hunyuan-turbos')
    expect(normalizeModelId('hunyuan-turbos-20250226')).toBe(canonical)
    expect(normalizeModelId('hunyuan-turbos-20250716')).toBe(canonical)
    expect(normalizeModelId('claude-sonnet-4-5-20250929')).toBe(normalizeModelId('claude-sonnet-4-5'))
  })

  it('the default (size-agnostic) key still collapses sizes for fuzzy matching', () => {
    // This collapse is exactly why colon-tagged ids need the size-preserving key below: `gpt-oss:20b`
    // must not resolve through here (it would land on whichever `gpt-oss` sibling was indexed first).
    expect(normalizeModelId('gpt-oss-20b')).toBe('gpt-oss')
    expect(normalizeModelId('gpt-oss-120b')).toBe('gpt-oss')
  })
})

describe('registry-tag colon size/quant tags — size-preserving normalization', () => {
  it.each([
    ['x/z-image-turbo:fp8', 'x/z-image-turbo-fp8'],
    ['x/z-image-turbo:fp80', 'x/z-image-turbo:fp80'],
    ['x/z-image-turbo:fp8-extra', 'x/z-image-turbo-fp8-extra'],
    [':fp8', ':fp8']
  ])('realigns %s only when the precision tag has a stem and a token boundary', (modelId, expected) => {
    expect(colonVariantTagToHyphen(modelId)).toBe(expected)
  })

  it.each([
    ['x/z-image-turbo:fp8', 'z-image-turbo', 'z-image-turbo'],
    ['x/z-image-turbo:FP8', 'z-image-turbo', 'z-image-turbo'],
    ['x/z-image-turbo:fp16', 'z-image-turbo', 'z-image-turbo'],
    ['x/z-image-turbo:bf16', 'z-image-turbo', 'z-image-turbo'],
    ['x/z-image-turbo:latest', 'z-image-turbo', 'z-image-turbo'],
    ['x/flux2-klein:fp8', 'flux2-klein', 'flux2-klein'],
    ['x/z-image-turbo:fp80', 'z-image-turbo:fp80', 'z-image-turbo:fp80'],
    ['x/z-image-turbo:fp8-extra', 'z-image-turbo:fp8-extra', 'z-image-turbo-fp8-extra'],
    ['qwen2.5:7b-fp8', 'qwen2-5:7b', 'qwen2-5-7b'],
    ['gpt-oss:20b-fp8', 'gpt-oss:20b', 'gpt-oss-20b'],
    ['gpt-oss:9b-fp8', 'gpt-oss:9b', 'gpt-oss-9b'],
    ['gemma3:q8_0', 'gemma3:q8-0', 'gemma3-q8-0']
  ])('normalizes %s in both size modes', (modelId, defaultId, sizedId) => {
    expect.soft(normalizeModelId(modelId)).toBe(defaultId)
    expect(normalizeModelId(modelId, { keepParameterSize: true })).toBe(sizedId)
  })

  it('realigns a colon size/quant tag to the catalog hyphen spelling', () => {
    // Local runners such as Ollama spell a variant with a `:tag` (`qwen2.5:7b`, `gpt-oss:20b`); the rule
    // is provider-agnostic. Only a size/quant LEADER is realigned.
    expect(colonVariantTagToHyphen('gpt-oss:20b')).toBe('gpt-oss-20b')
    expect(colonVariantTagToHyphen('qwen2.5:7b')).toBe('qwen2.5-7b')
    expect(colonVariantTagToHyphen('mixtral:8x7b')).toBe('mixtral-8x7b')
    expect(colonVariantTagToHyphen('llama3.2:30b-a3b-q4_K_M')).toBe('llama3.2-30b-a3b-q4_K_M')
    expect(colonVariantTagToHyphen('gemma3:q8_0')).toBe('gemma3-q8_0')
    // a word tag (allowlist) and a Bedrock revision are NOT size/quant leaders — left untouched here
    expect(colonVariantTagToHyphen('some-model:free')).toBe('some-model:free')
    expect(colonVariantTagToHyphen('some-model:0')).toBe('some-model:0')
  })

  it('keepParameterSize keeps distinct sizes distinct instead of collapsing them', () => {
    // `:20b` and `:120b` must produce DIFFERENT keys (the default key collapses both to `gpt-oss`).
    expect(normalizeModelId('gpt-oss:20b', { keepParameterSize: true })).toBe('gpt-oss-20b')
    expect(normalizeModelId('gpt-oss:120b', { keepParameterSize: true })).toBe('gpt-oss-120b')
    // a colon-tagged pull and the catalog's hyphen-sized id share one size-preserving key
    expect(normalizeModelId('gpt-oss:20b', { keepParameterSize: true })).toBe(
      normalizeModelId('gpt-oss-20b', { keepParameterSize: true })
    )
    // dots still fold to the catalog dash spelling, size retained
    expect(normalizeModelId('qwen2.5:7b', { keepParameterSize: true })).toBe('qwen2-5-7b')
  })
})
