import { describe, expect, it, vi } from 'vitest'

import { DEFAULT_DIFFUSION_REGISTRATION, WIRE_REGISTRY } from '../../provider/custom/wire/wireProfile'
import {
  createImageCustomParamsFetch,
  extractImageCustomParameters,
  mergeImageCustomCanonicalParams,
  mergeImageCustomProviderOptions,
  mergePassthroughImageCustomParams,
  selectImageCustomBodyParams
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
})
