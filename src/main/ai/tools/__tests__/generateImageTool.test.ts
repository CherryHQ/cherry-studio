import { describe, expect, it } from 'vitest'
import * as z from 'zod'

import type { ImageGenerationSupport } from '@shared/data/types/model'

import { buildGenerateImageToolSchema, editInputImageLimit, generateImageInputSchema } from '../generateImageTool'

describe('generate_image input contract', () => {
  it('keeps the fallback schema object-only and prompt-required', () => {
    const json = z.toJSONSchema(generateImageInputSchema) as { required?: unknown }

    expect(Array.isArray(json.required)).toBe(true)
    expect(json.required).toEqual(['prompt'])
    expect(generateImageInputSchema.safeParse({ prompt: 'a cat' }).success).toBe(true)
    expect(generateImageInputSchema.safeParse({ prompt: 'a cat', n: 2 }).success).toBe(false)
  })

  it('derives provider-accurate optional generation params', () => {
    const support = {
      modes: {
        generate: {
          supports: {
            size: { type: 'enum', options: ['1024x1024', '1792x1024'] },
            numImages: { type: 'range', min: 1, max: 3 }
          }
        }
      }
    } satisfies ImageGenerationSupport
    const inputSchema = buildGenerateImageToolSchema(support)
    const json = z.toJSONSchema(inputSchema) as { required?: string[]; properties?: Record<string, unknown> }

    expect(json.required).toEqual(['prompt'])
    expect(json.properties).not.toHaveProperty('image_ids')
    expect(inputSchema.safeParse({ prompt: 'a cat', size: '1792x1024', numImages: 2 }).success).toBe(true)
    expect(inputSchema.safeParse({ prompt: 'a cat', size: '2048x2048' }).success).toBe(false)
  })

  it('allows uncapped edit references independently from the maxImages output parameter', () => {
    const support = {
      modes: {
        generate: { supports: { size: { type: 'enum', options: ['1024x1024'] } } },
        edit: {
          supports: {
            maxImages: { type: 'range', min: 1, max: 4 },
            quality: { type: 'enum', options: ['low', 'high'] }
          }
        }
      }
    } satisfies ImageGenerationSupport
    const inputSchema = buildGenerateImageToolSchema(support)

    expect(inputSchema.safeParse({ prompt: 'edit', image_ids: ['f1'], quality: 'high' }).success).toBe(true)
    expect(inputSchema.safeParse({ prompt: 'edit', image_ids: ['f1', 'f2', 'f3'], quality: 'high' }).success).toBe(true)
  })

  it('lifts the edit reference cap to the model-declared maxInputImages', () => {
    const support = {
      modes: {
        edit: {
          maxInputImages: 3,
          supports: { quality: { type: 'enum', options: ['low', 'high'] } }
        }
      }
    } satisfies ImageGenerationSupport
    const inputSchema = buildGenerateImageToolSchema(support)

    expect(inputSchema.safeParse({ prompt: 'edit', image_ids: ['f1', 'f2', 'f3'] }).success).toBe(true)
    expect(inputSchema.safeParse({ prompt: 'edit', image_ids: ['f1', 'f2', 'f3', 'f4'] }).success).toBe(false)
    expect(editInputImageLimit(support)).toBe(3)
  })

  it('applies the generate reference limit unless edit declares its own', () => {
    const generate = { supports: {}, maxInputImages: 2 }
    const input = { prompt: 'combine', image_ids: ['a', 'b'] }
    const schema = buildGenerateImageToolSchema({ modes: { generate } })
    expect(schema.safeParse(input).success).toBe(true)
    expect(schema.safeParse({ ...input, image_ids: ['a', 'b', 'c'] }).success).toBe(false)
    expect(editInputImageLimit({ modes: { generate, edit: { supports: {}, maxInputImages: 1 } } })).toBe(1)
    expect(editInputImageLimit({ modes: { generate, edit: { supports: {} } } })).toBe(2)
    expect(editInputImageLimit(null)).toBeUndefined()
  })

  it('keeps reference validation live across reconfiguration even without an initial model', () => {
    for (const support of [null, { modes: { edit: { supports: {}, maxInputImages: 1 } } }]) {
      const schema = buildGenerateImageToolSchema(support, { reconfigurable: true })
      expect(schema.safeParse({ prompt: 'generate' }).success).toBe(true)
      expect(schema.safeParse({ prompt: 'combine', image_ids: ['a', 'b'] }).success).toBe(true)
    }
  })

  it('honors explicit file support ahead of modality and registry signals', () => {
    const input = { prompt: 'edit', image_ids: ['a'] }
    expect(buildGenerateImageToolSchema(null, { acceptsImageInputs: true }).safeParse(input).success).toBe(true)
    expect(
      buildGenerateImageToolSchema({
        modes: { generate: { supports: {} } },
        inputCapabilities: { files: true }
      }).safeParse(input).success
    ).toBe(true)
    expect(
      buildGenerateImageToolSchema(
        { modes: { edit: { supports: {} } }, inputCapabilities: { files: false } },
        { acceptsImageInputs: true }
      ).safeParse(input).success
    ).toBe(false)
  })
})
