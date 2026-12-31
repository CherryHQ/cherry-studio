import { describe, expect, it, vi } from 'vitest'

import { DEFAULT_DIFFUSION_REGISTRATION, WIRE_REGISTRY } from '../../provider/custom/wire/wireProfile'
import {
  createImageCustomParamsFetch,
  extractImageCustomParameters,
  hasExplicitLogicalSize,
  isEffectiveGifOutput,
  mergeImageCustomCanonicalParams,
  mergeImageCustomProviderOptions,
  mergePassthroughImageCustomParams,
  selectImageCustomBodyParams,
  stripDisallowedGifBodyParams,
  stripDisallowedGifCanonicalParams,
  stripDisallowedGifProviderOptions,
  stripSeedreamBlockedBodyParams,
  stripSeedreamBlockedProviderOptions
} from '../imageCustomParameters'

describe('imageCustomParameters', () => {
  it('extracts safe custom parameters and drops forbidden and skeleton keys', () => {
    const extracted = extractImageCustomParameters({
      customParameters: [
        { name: 'quality', type: 'string', value: 'low' },
        { name: 'size', type: 'string', value: '1024x1024' },
        { name: 'n', type: 'number', value: 2 },
        { name: 'meta', type: 'json', value: '{"tag":"deck","__proto__":{"polluted":true}}' },
        { name: 'empty', type: 'json', value: 'undefined' },
        { name: '__proto__', type: 'string', value: 'bad' },
        { name: 'constructor', type: 'string', value: 'bad' },
        { name: 'prototype', type: 'string', value: 'bad' },
        { name: 'model', type: 'string', value: 'hijack' },
        { name: 'prompt', type: 'string', value: 'hijack' },
        { name: 'image', type: 'string', value: 'hijack' },
        { name: 'images', type: 'json', value: '[]' },
        { name: 'mask', type: 'string', value: 'hijack' }
      ]
    })

    expect(extracted).toEqual({
      quality: 'low',
      size: '1024x1024',
      n: 2,
      meta: { tag: 'deck' }
    })
    expect(Object.hasOwn(extracted, 'model')).toBe(false)
    expect(Object.hasOwn(extracted, 'prompt')).toBe(false)
  })

  it('maps canonical keys and aliases without letting imageResolution shadow size', () => {
    const custom = { quality: 'low', size: '1024x1024', n: 2, output_format: 'webp' }

    const diffusion = mergeImageCustomCanonicalParams({ size: 'auto' }, custom, {
      registration: DEFAULT_DIFFUSION_REGISTRATION
    })
    expect(diffusion.params).toEqual({
      quality: 'low',
      size: '1024x1024',
      numImages: 2
    })
    expect(diffusion.handledKeys).toEqual(new Set(['quality', 'size', 'n']))

    const openai = mergeImageCustomCanonicalParams({ size: 'auto' }, custom, {
      registration: WIRE_REGISTRY.openai
    })
    expect(openai.params).toEqual({
      quality: 'low',
      size: '1024x1024',
      numImages: 2,
      outputFormat: 'webp'
    })
    expect(openai.handledKeys).toEqual(new Set(['quality', 'size', 'n', 'output_format']))
  })

  it('keeps unmapped canonical-named custom params in body params for non-passthrough providers', () => {
    const custom = { quality: 'low', resolution: '2K' }
    const result = mergeImageCustomCanonicalParams({}, custom, {
      registration: WIRE_REGISTRY.openai
    })
    expect(result.params).toEqual({ quality: 'low' })
    expect(result.handledKeys).toEqual(new Set(['quality']))
    expect(selectImageCustomBodyParams(custom, result.handledKeys, new Set())).toEqual({
      resolution: '2K'
    })
  })

  it('lets explicit single-request values override custom parameters', () => {
    const custom = { quality: 'low', size: '1024x1024', n: 2, output_format: 'webp' }
    const result = mergeImageCustomCanonicalParams(
      { quality: 'high', size: '1536x1024', numImages: 1, outputFormat: 'png' },
      custom,
      { registration: DEFAULT_DIFFUSION_REGISTRATION }
    )
    expect(result.params).toEqual({
      quality: 'high',
      size: '1536x1024',
      numImages: 1,
      outputFormat: 'png'
    })
    // Explicit outputFormat suppresses the unmapped snake_case custom param.
    expect(result.handledKeys.has('output_format')).toBe(true)
  })

  it('deep-merges provider namespace bags with existing explicit leaf keys winning', () => {
    const { providerOptions, namespaceKeys } = mergeImageCustomProviderOptions(
      {
        google: { imageConfig: { aspectRatio: '16:9' } },
        openai: { quality: 'high' }
      },
      {
        google: { imageConfig: { aspectRatio: '1:1', imageSize: '2K' } },
        openai: { quality: 'low', background: 'transparent' },
        unrelated: { foo: 'bar' }
      },
      {
        providerId: 'openai',
        deliveryKey: 'openai',
        registration: WIRE_REGISTRY.openai
      }
    )

    expect(namespaceKeys).toEqual(new Set(['google', 'openai']))
    expect(providerOptions).toEqual({
      google: { imageConfig: { aspectRatio: '16:9', imageSize: '2K' } },
      openai: { quality: 'high', background: 'transparent' }
    })
  })

  it('selects remaining flat body params and exposes them on passthrough without clobbering', () => {
    const bodyParams = selectImageCustomBodyParams(
      { quality: 'low', output_format: 'webp', user: 'ppt-team', openai: { a: 1 }, model: 'bad' },
      new Set(['quality']),
      new Set(['openai'])
    )
    expect(bodyParams).toEqual({ output_format: 'webp', user: 'ppt-team' })

    const merged = mergePassthroughImageCustomParams(
      { custom: { quality: 'high', user: 'explicit' } },
      bodyParams,
      'custom'
    )
    expect(merged).toEqual({
      custom: { quality: 'high', user: 'explicit', output_format: 'webp' }
    })
  })

  it('injects flat custom params into JSON POST and FormData POST bodies without overriding SDK fields', async () => {
    const innerFetch = vi.fn<typeof globalThis.fetch>(async () => new Response('ok'))
    const wrapped = createImageCustomParamsFetch(innerFetch, {
      user: 'ppt-team',
      output_format: 'webp',
      quality: 'low',
      model: 'evil'
    })

    await wrapped('https://example.test/v1/images/generations', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-image-2.6-flare', prompt: 'sun', quality: 'high' })
    })
    expect(JSON.parse(String(innerFetch.mock.calls[0]?.[1]?.body))).toEqual({
      model: 'gpt-image-2.6-flare',
      prompt: 'sun',
      quality: 'high',
      user: 'ppt-team',
      output_format: 'webp'
    })

    const form = new FormData()
    form.append('model', 'gpt-image-2.6-flare')
    form.append('prompt', 'edit sun')
    form.append('quality', 'high')
    form.append('image', new File([new Uint8Array([1, 2, 3])], 'input.png', { type: 'image/png' }))
    await wrapped('https://example.test/v1/images/edits', {
      method: 'POST',
      body: form
    })

    const sentForm = innerFetch.mock.calls[1]?.[1]?.body
    expect(sentForm).toBeInstanceOf(FormData)
    if (!(sentForm instanceof FormData)) throw new Error('Expected FormData')
    expect(sentForm.get('model')).toBe('gpt-image-2.6-flare')
    expect(sentForm.get('prompt')).toBe('edit sun')
    expect(sentForm.get('quality')).toBe('high')
    expect(sentForm.get('user')).toBe('ppt-team')
    expect(sentForm.get('output_format')).toBe('webp')
    const uploaded = sentForm.get('image')
    expect(uploaded).toBeInstanceOf(File)
    if (!(uploaded instanceof File)) throw new Error('Expected File')
    expect(uploaded.name).toBe('input.png')
    expect(new Uint8Array(await uploaded.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]))
  })

  it('blocks skeleton keys, namespace counts, and conflicting explicit fields inside provider namespaces', () => {
    const { providerOptions, namespaceKeys } = mergeImageCustomProviderOptions(
      {
        'custom-openai': { quality: 'high' }
      },
      {
        'custom-openai': {
          n: 4,
          numImages: 4,
          num_images: 4,
          size: '1024x1024',
          imageResolution: '2K',
          image_resolution: '2K',
          resolution: '2K',
          model: 'hijack',
          prompt: 'hijack',
          image: 'hijack',
          images: ['hijack'],
          mask: 'hijack',
          seed: 99,
          aspectRatio: '1:1',
          aspect_ratio: '1:1',
          output_format: 'webp',
          imageConfig: { imageSize: '4K', aspectRatio: '1:1', background: 'TRANSPARENT' },
          user: 'team-a'
        },
        openai: {
          model: 'hijack',
          n: 4
        }
      },
      {
        providerId: 'custom-openai',
        deliveryKey: 'custom-openai',
        registration: { ...DEFAULT_DIFFUSION_REGISTRATION, dualOpenAI: true },
        params: { size: '1536x1024', outputFormat: 'png', seed: 7, aspectRatio: '16:9' },
        structured: { n: 1, size: '1536x1024', seed: 7, aspectRatio: '16:9' }
      }
    )

    expect(namespaceKeys).toEqual(new Set(['custom-openai', 'openai']))
    expect(providerOptions['custom-openai']).toEqual({
      quality: 'high',
      imageConfig: { background: 'TRANSPARENT' },
      user: 'team-a'
    })
    // dualOpenAI mirrors only the sanitized primary fields — blocked openai keys never survive.
    expect(providerOptions.openai).toEqual({
      imageConfig: { background: 'TRANSPARENT' },
      user: 'team-a'
    })

    const filteredEmpty = mergeImageCustomProviderOptions(
      {},
      { 'custom-openai': { model: 'hijack', prompt: 'hijack', n: 4, size: '1024x1024' } },
      {
        providerId: 'custom-openai',
        deliveryKey: 'custom-openai',
        registration: DEFAULT_DIFFUSION_REGISTRATION,
        params: { size: '1536x1024' },
        structured: { n: 1, size: '1536x1024' }
      }
    )
    expect(filteredEmpty.namespaceKeys).toEqual(new Set(['custom-openai']))
    expect(filteredEmpty.providerOptions).toEqual({})
  })

  it('treats size, imageResolution, and resolution as mutually exclusive while keeping aspectRatio orthogonal', () => {
    expect(hasExplicitLogicalSize({ size: '1024x1024' })).toBe(true)
    expect(hasExplicitLogicalSize({ size: 'auto' }, false)).toBe(false)
    expect(hasExplicitLogicalSize({ size: 'auto' }, true)).toBe(true)

    const sizeWins = mergeImageCustomCanonicalParams(
      { size: '1024x1024' },
      { imageResolution: '2K', resolution: '4K', aspectRatio: '16:9' },
      { registration: DEFAULT_DIFFUSION_REGISTRATION }
    )
    expect(sizeWins.params).toEqual({ size: '1024x1024', aspectRatio: '16:9' })
    expect(sizeWins.handledKeys.has('imageResolution')).toBe(true)
    expect(sizeWins.handledKeys.has('resolution')).toBe(true)

    const tierWins = mergeImageCustomCanonicalParams(
      { imageResolution: '2K' },
      { size: '1024x1024', aspectRatio: '16:9' },
      { registration: DEFAULT_DIFFUSION_REGISTRATION }
    )
    expect(tierWins.params).toEqual({ imageResolution: '2K', aspectRatio: '16:9' })
    expect(tierWins.handledKeys.has('size')).toBe(true)

    const lockedAuto = mergeImageCustomCanonicalParams(
      { size: 'auto', outputFormat: 'gif' },
      { size: '1024x1024', imageResolution: '2K' },
      { registration: WIRE_REGISTRY.openai, lockAutoSize: true }
    )
    expect(lockedAuto.params).toEqual({ size: 'auto', outputFormat: 'gif' })
    expect(lockedAuto.handledKeys.has('size')).toBe(true)
    expect(lockedAuto.handledKeys.has('imageResolution')).toBe(true)

    const autoAcceptsTier = mergeImageCustomCanonicalParams(
      { size: 'auto' },
      { imageResolution: '2K', size: '1024x1024' },
      { registration: WIRE_REGISTRY.doubao }
    )
    expect(autoAcceptsTier.params).toEqual({ imageResolution: '2K' })
  })

  it('strips disallowed GIF fields and Seedream 5.5 blocked fields across all channels', () => {
    expect(
      isEffectiveGifOutput(
        {},
        { openai: { outputFormat: 'gif' } },
        {
          providerId: 'openai',
          deliveryKey: 'openai',
          registration: WIRE_REGISTRY.openai
        }
      )
    ).toBe(true)

    const handled = new Set<string>()
    const strippedCanonical = stripDisallowedGifCanonicalParams(
      { outputFormat: 'gif', frameCount: 9, frameDurationMs: 200, quality: 'low' },
      { output_format: 'gif', frame_count: 9 },
      handled
    )
    expect(strippedCanonical).toEqual({ quality: 'low' })
    expect(handled.has('output_format')).toBe(true)
    expect(handled.has('frame_count')).toBe(true)

    expect(
      stripDisallowedGifBodyParams({ output_format: 'gif', frame_count: 9, frame_duration_ms: 200, user: 'a' })
    ).toEqual({ user: 'a' })
    expect(stripDisallowedGifBodyParams({ output_format: 'webp', user: 'a' })).toEqual({
      output_format: 'webp',
      user: 'a'
    })
    expect(
      stripDisallowedGifProviderOptions({
        openai: { outputFormat: 'gif', frameCount: 9, quality: 'low' },
        empty: { output_format: 'GIF', frame_duration_ms: 200 }
      })
    ).toEqual({ openai: { quality: 'low' } })

    expect(
      stripSeedreamBlockedBodyParams({
        stream: true,
        tools: [{ type: 'web_search' }],
        sequential_image_generation: 'auto',
        max_images: 4,
        web_search: true,
        n: 4,
        user: 'ok'
      })
    ).toEqual({ user: 'ok' })
    expect(
      stripSeedreamBlockedProviderOptions({
        bytedance: {
          stream: true,
          tools: [],
          sequentialImageGeneration: 'auto',
          maxImages: 4,
          webSearch: true,
          n: 4,
          watermark: false
        },
        dropped: { stream: true }
      })
    ).toEqual({ bytedance: { watermark: false } })
  })
})
