import { describe, expect, it } from 'vitest'

import { resolveIconRef, resolveModelIconRef, resolveModelToProviderIconRef, resolveProviderIconRef } from '../registry'

describe('resolveProviderIconRef', () => {
  it('resolves the Rapid-MLX provider icon', () => {
    expect(resolveProviderIconRef('rapid-mlx')).toEqual(expect.objectContaining({ kind: 'provider', key: 'rapid-mlx' }))
  })

  it('resolves the SteadyRouter provider icon', () => {
    expect(resolveProviderIconRef('steadyrouter')).toEqual(
      expect.objectContaining({ kind: 'provider', key: 'steadyrouter' })
    )
  })

  it('falls back to the model catalog for provider IDs that only exist there', () => {
    // `claude` is a model-catalog key with no provider-catalog entry
    expect(resolveProviderIconRef('claude')).toEqual(expect.objectContaining({ kind: 'model', key: 'claude' }))
  })

  it('returns undefined for unknown provider IDs', () => {
    expect(resolveProviderIconRef('definitely-not-a-provider')).toBeUndefined()
    expect(resolveProviderIconRef('')).toBeUndefined()
  })
})

describe('resolveModelIconRef — pattern boundaries (#10, #11, #12)', () => {
  it('resolves MiniCPM release IDs and display names to the same model mark', () => {
    expect(resolveModelIconRef('minicpm5-15b-a2.5b-q4_k_m')?.key).toBe('minicpm')
    expect(resolveModelIconRef('MiniCPM5 15B A2.5B')?.key).toBe('minicpm')
  })

  it('sensenova is not preempted by the broader nova pattern (#10)', () => {
    expect(resolveModelIconRef('sensenova-v6')?.key).toBe('sensenova')
    expect(resolveModelIconRef('nova-pro')?.key).toBe('nova')
  })

  it('ling/ring only match as delimited tokens (#11)', () => {
    expect(resolveModelIconRef('ling-1t')?.key).toBe('ling')
    expect(resolveModelIconRef('spring-1t')?.key).not.toBe('ling')
    expect(resolveModelIconRef('ringo-v1')?.key).not.toBe('ling')
    expect(resolveModelIconRef('bge-multilingual-embedding')?.key).not.toBe('ling')
  })

  it('wan is delimiter-bounded; bare/dashed sora resolves (#12)', () => {
    expect(resolveModelIconRef('wan-2-1')?.key).toBe('qwen')
    expect(resolveModelIconRef('taiwan-llm')?.key).not.toBe('qwen')
    expect(resolveModelIconRef('sora')?.key).toBe('sora')
    expect(resolveModelIconRef('sora-2')?.key).toBe('sora')
  })
})

describe('resolveModelIconRef — dedicated model marks', () => {
  it.each([
    ['meta/muse-spark-1.3', 'meta'],
    ['muse-spark-1.2-contributor', 'meta'],
    ['meta-models/Muse-Spark-Open-816B-A42B-NVFP4', 'meta'],
    ['meta/muse-image', 'meta'],
    ['muse-image-1.0', 'meta'],
    ['thinkingmachines/inkling:free', 'inkling'],
    ['thinkingmachines/Inkling-Small', 'inkling'],
    ['accounts/fireworks/models/inkling-2-mini', 'inkling'],
    ['inkling-2-small', 'inkling'],
    ['microsoft/mai-image-2.7-flash', 'mai'],
    ['mai-image-2-6', 'mai'],
    ['microsoft/mai-code-2-flash', 'mai'],
    ['MAI Voice 2.1', 'mai'],
    ['recursive/flint-v1.0', 'recursive'],
    ['reflection/beam', 'reflection'],
    ['sakana/fugu-max', 'sakana'],
    ['fugu-ultra-v2', 'sakana'],
    ['namazu', 'sakana'],
    ['scaledown/scaledown-extract-1', 'scaledown'],
    ['scaledown/scaledown-summarize-1', 'scaledown']
  ])('shows the model family logo for %s across providers', (modelId, key) => {
    expect(resolveIconRef(modelId, 'openrouter')).toMatchObject({ kind: 'model', key })
  })

  it('keeps broad family names token-bounded', () => {
    expect(resolveModelIconRef('metadata-embedding')?.key).not.toBe('meta')
    expect(resolveModelIconRef('influxdb-query')?.key).not.toBe('flux')
    expect(resolveModelIconRef('sonarqube-code')?.key).not.toBe('perplexity')
    expect(resolveModelIconRef('sparkling-image')?.key).not.toBe('kling')
    expect(resolveModelIconRef('waimai-image')?.key).not.toBe('mai')
    expect(resolveModelIconRef('k3po')?.key).not.toBe('kimi')
  })
})

describe('vendor-pattern parity with VENDOR_PATTERNS (icon routing drift)', () => {
  it('bare ByteDance seed ids route to the Doubao icon (delimiter-bounded)', () => {
    expect(resolveModelIconRef('seed-2.0-lite')?.key).toBe('doubao')
    expect(resolveModelIconRef('seed-1.6-flash')?.key).toBe('doubao')
    expect(resolveModelIconRef('seedream-4-5')?.key).toBe('doubao')
    expect(resolveModelIconRef('seedance-1-0')?.key).toBe('doubao')
    // guard: `seed` embedded in another word must not misfire
    expect(resolveModelIconRef('linseed-embedding')?.key).not.toBe('doubao')
  })

  it('Hunyuan hy-* and hyN ids route to the Hunyuan icon without matching embedded fragments', () => {
    expect(resolveModelIconRef('hy-role')?.key).toBe('hunyuan')
    expect(resolveModelIconRef('hy-mt2-pro')?.key).toBe('hunyuan')
    expect(resolveModelIconRef('hy-image-v3-0')?.key).toBe('hunyuan')
    expect(resolveModelIconRef('hy3-preview')?.key).toBe('hunyuan')
    expect(resolveModelIconRef('myhy3-model')?.key).not.toBe('hunyuan')
    expect(resolveModelIconRef('hybrid-model')?.key).not.toBe('hunyuan')
  })

  it('bare/namespaced o-series ids route to the OpenAI provider icon', () => {
    expect(resolveIconRef('openai/o3', 'openrouter')).toEqual(
      expect.objectContaining({ kind: 'provider', key: 'openai' })
    )
    expect(resolveModelToProviderIconRef('o3')?.key).toBe('openai')
    expect(resolveModelToProviderIconRef('o1')?.key).toBe('openai')
    expect(resolveModelToProviderIconRef('o3-mini')?.key).toBe('openai')
    // guard: not matched inside another word
    expect(resolveModelToProviderIconRef('mano3')?.key).not.toBe('openai')
  })

  it('Liquid lfm-* and lfm2.5-* ids route to the Liquid provider icon', () => {
    expect(resolveModelToProviderIconRef('lfm-40b')?.key).toBe('liquid')
    expect(resolveModelToProviderIconRef('lfm2.5-1.2b-q4_k_m')?.key).toBe('liquid')
    expect(resolveIconRef('LFM2.5-1.2B-Instruct', 'local-llm')).toEqual(
      expect.objectContaining({ kind: 'provider', key: 'liquid' })
    )
  })
})

describe('resolveIconRef — full fallback chain', () => {
  it('falls back to the provider id', () => {
    expect(resolveIconRef('some-unmatched-model', 'openai')).toEqual(
      expect.objectContaining({ kind: 'provider', key: 'openai' })
    )
  })
})

// New OpenAI model IDs must resolve to their own artwork instead of an older family fallback.
describe('latest OpenAI model artwork', () => {
  it.each([
    ['gpt-6.3-astra', 'gpt-6-3-astra'],
    ['gpt-6-astra', 'gpt-6-astra'],
    ['gpt-6.2-astra', 'gpt-6-2-astra'],
    ['gpt-6.2-sol', 'gpt-6-2-sol'],
    ['gpt-6.1-sol', 'gpt-6-1-sol'],
    ['gpt-6.1-terra', 'gpt-6-1-terra'],
    ['gpt-6-luna', 'gpt-6-luna'],
    ['gpt-6-sol', 'gpt-6-sol'],
    ['gpt-6-cyber', 'gpt-6-cyber'],
    ['gpt-5.6-cyber', 'gpt-5-6-cyber'],
    ['gpt-image-2.6-sunburst', 'gpt-image-2-6-sunburst'],
    ['gpt-image-2.6-flare', 'gpt-image-2-6-flare'],
    ['gpt-image-2.5-sunburst', 'gpt-image-2-5-sunburst'],
    ['gpt-image-2.5-flare', 'gpt-image-2-5-flare'],
    ['gpt-live-1', 'gpt-live-1'],
    ['gpt-live-transcribe', 'gpt-live-transcribe'],
    ['gpt-transcribe', 'gpt-transcribe'],
    ['gpt-rosalind-research', 'gpt-rosalind-research'],
    ['chat-latest', 'chat-latest'],
    ['chatgpt-image-latest', 'chatgpt-image-latest'],
    ['gpt-daybreak-red-latest', 'gpt-daybreak-red-latest'],
    ['gpt-daybreak-blue-latest', 'gpt-daybreak-blue-latest']
  ])('resolves %s without falling back to unrelated artwork', (modelId, key) => {
    for (const id of [modelId, modelId.replaceAll('.', '-'), `openai/${modelId}`]) {
      expect(resolveIconRef(id, 'openai')).toEqual(expect.objectContaining({ kind: 'model', key }))
    }
  })
})

describe('GPT-6 model icon boundaries', () => {
  it.each([
    ['openai/gpt-6-3-astra', 'gpt-6-3-astra'],
    ['openai/gpt-6.3-astra:free', 'gpt-6-3-astra'],
    ['gpt-6-3-astra-healthcare', 'gpt-6-3-astra'],
    ['gpt-6.2-astra-pro', 'gpt-6-2-astra'],
    ['gpt-6-astra-pro', 'gpt-6-astra']
  ])('keeps dedicated artwork for %s', (id, key) => {
    expect(resolveModelIconRef(id)).toMatchObject({ kind: 'model', key })
  })

  it.each([
    'gpt-6.3-astral',
    'gpt-6-3-astral',
    'openai/gpt-6.3-astral',
    'gpt-6.3-astral-mini',
    'gpt-6.3-astra2',
    'gpt-6.2-astral',
    'gpt-6.2-solstice',
    'gpt-6.1-solstice',
    'gpt-6.1-terrain',
    'gpt-6-astral',
    'gpt-6-solstice',
    'gpt-6-lunar',
    'gpt-6-cyberpunk'
  ])('falls back to generic OpenAI artwork for %s', (id) => {
    expect(resolveModelIconRef(id)).toBeUndefined()
    expect(resolveIconRef(id, 'custom-openai')).toMatchObject({ kind: 'provider', key: 'openai' })
  })

  it.each(['gpt-6-solar', 'gpt-6.1-solar', 'gpt-6.2-solar'])('does not treat %s as GPT-6 Sol', (id) => {
    expect(resolveModelIconRef(id)).not.toEqual(expect.objectContaining({ key: expect.stringMatching(/^gpt-6/) }))
  })

  it('rejects an embedded GPT-6 ID without a leading separator', () => {
    expect(resolveModelIconRef('mygpt-6.3-astra')).toBeUndefined()
    expect(resolveIconRef('mygpt-6.3-astra', 'custom-openai')).toBeUndefined()
  })
})
