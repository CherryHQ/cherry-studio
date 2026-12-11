import { describe, expect, it } from 'vitest'

import {
  isNanoBanana3ModelId,
  isNanoBanana3Upscale8kTier,
  meetsNanoBanana3Upscale8kInputSize
} from '../nanoBanana3Upscale'

describe('meetsNanoBanana3Upscale8kInputSize', () => {
  it.each([
    [512, 512],
    [1024, 1024],
    [1408, 768],
    [1920, 1080],
    [1440, 1440],
    [2048, 1024],
    [2049, 1000],
    [2048, 1025],
    [2100, 999],
    [0, 0],
    [-1, 4096],
    [4096, NaN],
    [Infinity, 1]
  ])('rejects %s×%s', (width, height) => {
    expect(meetsNanoBanana3Upscale8kInputSize(width, height)).toBe(false)
  })

  it.each([
    [1472, 1472],
    [2100, 1000],
    [2048, 2048],
    [2752, 1536],
    [4096, 512],
    [512, 4096],
    [4096, 4096]
  ])('accepts %s×%s', (width, height) => {
    expect(meetsNanoBanana3Upscale8kInputSize(width, height)).toBe(true)
  })
})

describe('isNanoBanana3ModelId', () => {
  it.each([
    'gemini-nano-banana-3',
    'google/gemini-nano-banana-3',
    'models/gemini-nano-banana-3',
    'gemini-nano-banana-3-preview'
  ])('matches %s', (modelId) => {
    expect(isNanoBanana3ModelId(modelId)).toBe(true)
  })

  it.each(['gemini-nano-banana-2.1', undefined])('does not match %s', (modelId) => {
    expect(isNanoBanana3ModelId(modelId)).toBe(false)
  })
})

describe('isNanoBanana3Upscale8kTier', () => {
  it.each(['8K', ' 8k '])('matches %j', (tier) => {
    expect(isNanoBanana3Upscale8kTier(tier)).toBe(true)
  })

  it.each(['2K', '4K', 'auto', undefined])('does not match %j', (tier) => {
    expect(isNanoBanana3Upscale8kTier(tier)).toBe(false)
  })
})
