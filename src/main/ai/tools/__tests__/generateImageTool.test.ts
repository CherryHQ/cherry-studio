import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'
import * as z from 'zod'

import {
  buildImageRequestParamsSchema,
  buildParamsSchema,
  resolveImageCapability,
  resolveImageGenerationSupport
} from '@cherrystudio/provider-registry'
import { readModelRegistry, readProviderModelRegistry } from '@cherrystudio/provider-registry/node'

import { buildGenerateImageToolSchema, generateImageInputSchema } from '../generateImageTool'

function registrySupport(providerId: string, apiModelId: string) {
  const registry = readProviderModelRegistry(
    resolve(process.cwd(), 'packages/provider-registry/data/provider-models.json')
  )
  const row = registry.overrides.find((entry) => entry.providerId === providerId && entry.apiModelId === apiModelId)
  if (!row) throw new Error('Missing producer fixture')
  const models = readModelRegistry(resolve(process.cwd(), 'packages/provider-registry/data/models.json'))
  const support = resolveImageGenerationSupport(models.models.find((model) => model.id === row.modelId) ?? null, row)
  if (!support) throw new Error('Missing capability')
  return support
}

describe('generate_image input contract', () => {
  it.each([true, false, [], [42], '42'])('does not coerce a non-number Tool seed into a valid request: %j', (seed) => {
    const schema = buildGenerateImageToolSchema(registrySupport('tokenhub', 'hy-image-v3'))
    expect(schema.safeParse({ prompt: 'a fox', seed }).success).toBe(false)
  })

  // https://help.aliyun.com/zh/model-studio/text-to-image-api-reference; retrieved 2026-10-08.
  it('uses the declared numeric range, not the control step, at both request boundaries', () => {
    const support = registrySupport('dashscope', 'wanx-v1')
    const resolved = resolveImageCapability(support, 'generate', false)
    if (resolved.kind !== 'supported') throw new Error('Missing capability')
    const tool = buildGenerateImageToolSchema(support)
    const main = buildImageRequestParamsSchema(resolved.capability)
    const draft = buildParamsSchema(support)
    for (const params of [{ refStrength: 0.53 }, { seed: 0 }]) {
      expect(tool.parse({ prompt: 'a fox', ...params })).toMatchObject(params)
      expect(main.parse(params)).toStrictEqual(params)
      expect(draft.parse(params)).toMatchObject(params)
    }
    for (const refStrength of [-0.01, 1.01, true, []]) {
      expect(tool.safeParse({ prompt: 'a fox', refStrength }).success).toBe(false)
      expect(main.safeParse({ refStrength }).success).toBe(false)
      expect(draft.parse({ refStrength }).refStrength).toBeUndefined()
    }
    const json = z.toJSONSchema(tool, { io: 'input' })
    expect(json.properties?.refStrength).toMatchObject({ type: 'number', minimum: 0, maximum: 1 })
    expect(json.properties?.refStrength).not.toHaveProperty('multipleOf')
    expect(json.properties?.seed).toMatchObject({ type: 'integer' })
    expect(tool.safeParse({ prompt: 'a fox', seed: 0.5 }).success).toBe(false)
    expect(main.safeParse({ seed: 0.5 }).success).toBe(false)
    expect(tool.parse({ prompt: 'a fox' })).not.toHaveProperty('refStrength')
    expect(main.parse({})).not.toHaveProperty('refStrength')
  })
  it('keeps the unconfigured tool prompt-required and rejects undeclared parameters', () => {
    expect(generateImageInputSchema.safeParse({ prompt: 'a cat' }).success).toBe(true)
    expect(generateImageInputSchema.safeParse({ prompt: '', n: 2 }).success).toBe(false)
    expect(z.toJSONSchema(generateImageInputSchema).type).toBe('object')
  })

  // https://cloud.tencent.com/document/product/1823/135745 (retrieved 2026-09-09).
  it('exposes optional references on ordinary TokenHub generation and enforces its input limit', () => {
    const registry = readProviderModelRegistry(
      resolve(process.cwd(), 'packages/provider-registry/data/provider-models.json')
    )
    const row = registry.overrides.find(
      (entry) => entry.providerId === 'tokenhub' && entry.apiModelId === 'hy-image-v3'
    )
    if (!row?.imageGeneration) throw new Error('TokenHub producer fixture missing')
    const models = readModelRegistry(resolve(process.cwd(), 'packages/provider-registry/data/models.json'))
    const base = models.models.find((model) => model.id === row.modelId)
    const support = resolveImageGenerationSupport(base ?? null, row)
    const schema = buildGenerateImageToolSchema(support)
    expect(schema.safeParse({ prompt: 'a cat' }).success).toBe(true)
    expect(schema.safeParse({ prompt: 'a cat', image_ids: ['one', 'two', 'three'] }).success).toBe(true)
    expect(schema.safeParse({ prompt: 'a cat', image_ids: ['one', 'two', 'three', 'four'] }).success).toBe(false)
  })

  it('does not union input-specific parameters into the ordinary tool subset', () => {
    const schema = buildGenerateImageToolSchema({
      supports: {
        seed: {
          type: 'range',
          min: 0,
          max: 10
        },
        size: {
          type: 'text'
        }
      },
      inputs: {
        images: {
          min: 0,
          max: {
            kind: 'unknown'
          }
        },
        prompt: 'required',
        mask: 'unknown',
        mediaTypes: {
          kind: 'unknown'
        }
      },
      withImages: {
        supports: {
          strength: {
            type: 'range',
            min: 0,
            max: 1
          },
          size: null
        }
      }
    })
    expect(schema.safeParse({ prompt: 'edit', image_ids: ['f1'], seed: 0 }).success).toBe(true)
    expect(schema.safeParse({ prompt: 'edit', image_ids: ['f1'], size: '1024x1024' }).success).toBe(false)
    expect(schema.safeParse({ prompt: 'draw', strength: 0.5 }).success).toBe(false)
  })

  it('requires images and permits an empty prompt only when the capability declares it', () => {
    const schema = buildGenerateImageToolSchema({
      supports: {},
      inputs: {
        images: {
          min: 1,
          max: {
            kind: 'known',
            value: 1
          }
        },
        prompt: 'optional',
        mask: 'unknown',
        mediaTypes: {
          kind: 'unknown'
        }
      }
    })
    expect(schema.safeParse({ prompt: '', image_ids: ['f1'] }).success).toBe(true)
    expect(schema.safeParse({ prompt: '' }).success).toBe(false)
  })

  it('omits image_ids when max input images is explicitly zero', () => {
    const schema = buildGenerateImageToolSchema(registrySupport('ollama', 'x/z-image-turbo'))
    expect(schema.shape).not.toHaveProperty('image_ids')
    expect(schema.safeParse({ prompt: 'a cat' }).success).toBe(true)
    expect(schema.safeParse({ prompt: 'a cat', image_ids: ['f1'] }).success).toBe(false)
  })

  it('uses the withImages branch image bounds when narrower than text-to-image defaults', () => {
    const schema = buildGenerateImageToolSchema({
      supports: {},
      inputs: {
        images: { min: 0, max: { kind: 'unknown' } },
        prompt: 'required',
        mask: 'unknown',
        mediaTypes: { kind: 'unknown' }
      },
      withImages: {
        inputs: {
          images: { min: 1, max: { kind: 'known', value: 2 } }
        }
      }
    })
    expect(schema.safeParse({ prompt: 'a cat', image_ids: ['f1', 'f2'] }).success).toBe(true)
    expect(schema.safeParse({ prompt: 'a cat', image_ids: ['f1', 'f2', 'f3'] }).success).toBe(false)
  })

  it.each([
    ['dashscope', 'qwen-image-2.0', 3],
    ['openrouter', 'openai/gpt-image-1', 16]
  ] as const)(
    'keeps image_ids optional for %s %s while capping supplied references at %d',
    (providerId, apiModelId, maxImages) => {
      const schema = buildGenerateImageToolSchema(registrySupport(providerId, apiModelId))
      expect(schema.safeParse({ prompt: 'a sunlit courtyard' }).success).toBe(true)
      expect(schema.safeParse({ prompt: 'a sunlit courtyard', image_ids: [] }).success).toBe(false)
      expect(
        schema.safeParse({
          prompt: 'a sunlit courtyard',
          image_ids: Array.from({ length: maxImages }, (_, idx) => `file-${idx + 1}`)
        }).success
      ).toBe(true)
      expect(
        schema.safeParse({
          prompt: 'a sunlit courtyard',
          image_ids: Array.from({ length: maxImages + 1 }, (_, idx) => `file-${idx + 1}`)
        }).success
      ).toBe(false)
    }
  )
})
