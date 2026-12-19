import { describe, expect, it } from 'vitest'

import { ModelListSchema } from '@cherrystudio/provider-registry'
import type { ImageGenerationSupport } from '@shared/data/types/model'

import modelCatalog from '../../../../../../packages/provider-registry/data/models.json'
import { type BaseConfigItem, isOptionsConfigItem, type OptionItem } from '../baseConfigItem'
import { imageGenerationToFields } from '../imageGenerationToFields'

function staticOptions(item: BaseConfigItem | undefined): OptionItem[] {
  if (!item || !isOptionsConfigItem(item) || !Array.isArray(item.options)) {
    throw new Error('Expected an option-based field with static options')
  }
  return item.options
}

/**
 * Locks the derivation contract under the unified schema: `modes[mode].supports`
 * is a `Record<string, SupportSpec>` where each spec's `type` arm dictates the
 * widget. Cases mirror the 5 archetypes populated in `models.json` so a
 * regression in the dispatcher fails here before reaching the painting page.
 */
describe('imageGenerationToFields', () => {
  it.each([
    { options: ['auto', '1024x1024'], expected: 'auto', render: 'chips' as const },
    { options: ['auto', '1024x1024'], expected: 'auto', render: undefined },
    { options: ['1024x1024'], expected: '1024x1024', render: 'chips' as const }
  ])('selects $expected by default for $options with render=$render', ({ options, expected, render }) => {
    const fields = imageGenerationToFields({
      modes: {
        generate: {
          supports: {
            size: { type: 'enum', options, default: '1024x1024', render },
            quality: { type: 'enum', options: ['auto', 'high'], default: 'high' }
          }
        }
      }
    })

    expect(fields.find(({ key }) => key === 'size')?.initialValue).toBe(expected)
    expect(fields.find(({ key }) => key === 'quality')?.initialValue).toBe('high')
  })

  it.each(['gpt-image-2-6-flare', 'gpt-image-2-6-sunburst'])(
    'renders actionable generation and edit controls from the bundled catalog for %s',
    (id) => {
      const support = ModelListSchema.parse(modelCatalog).models.find((model) => model.id === id)?.imageGeneration
      expect(support).toBeDefined()
      for (const mode of ['generate', 'edit'] as const) {
        const fields = imageGenerationToFields(support, { mode })
        const byKey = Object.fromEntries(fields.map((field) => [field.key, field]))
        expect(staticOptions(byKey.quality).map((option) => option.value)).toEqual(['auto', 'low', 'medium', 'high'])
        expect(staticOptions(byKey.size).map((option) => option.value)).toEqual([
          'auto',
          '1024x1024',
          '1536x1024',
          '1024x1536'
        ])
        expect(staticOptions(byKey.background).map((option) => option.value)).toEqual(['auto', 'transparent', 'opaque'])
        expect(byKey.numImages).toBeDefined()
      }
    }
  )

  it('emits nothing for undefined or empty descriptors', () => {
    expect(imageGenerationToFields(undefined)).toEqual([])
    expect(imageGenerationToFields({ modes: {} })).toEqual([])
  })

  it('gpt-image-1: size enum (chips) + numImages slider + quality/moderation/background selects', () => {
    const items = imageGenerationToFields({
      modes: {
        generate: {
          supports: {
            size: {
              type: 'enum',
              options: ['auto', '1024x1024', '1536x1024', '1024x1536'],
              default: 'auto',
              render: 'chips'
            },
            numImages: { type: 'range', min: 1, max: 10, default: 1 },
            quality: { type: 'enum', options: ['low', 'medium', 'high', 'auto'] },
            moderation: { type: 'enum', options: ['low', 'auto'] },
            background: { type: 'enum', options: ['transparent', 'opaque', 'auto'] }
          }
        }
      }
    })
    const byKey = Object.fromEntries(items.map((i) => [i.key, i]))
    expect(byKey.size?.type).toBe('sizeChips')
    expect(byKey.size?.initialValue).toBe('auto')
    expect(byKey.numImages?.type).toBe('slider')
    expect(byKey.numImages?.min).toBe(1)
    expect(byKey.numImages?.max).toBe(10)
    expect(byKey.quality?.type).toBe('select')
    expect(staticOptions(byKey.quality).map((o) => o.value)).toEqual(['low', 'medium', 'high', 'auto'])
    expect(byKey.moderation?.type).toBe('select')
    expect(byKey.background?.type).toBe('select')
  })

  it('i18n: semantic enum options carry a labelKey; literal enum options keep the raw value as label', () => {
    const items = imageGenerationToFields({
      modes: {
        generate: {
          supports: {
            quality: { type: 'enum', options: ['standard', 'hd'] },
            styleType: { type: 'enum', options: ['AUTO', 'REALISTIC'] },
            style: { type: 'enum', options: ['natural', '<photography>'] },
            function: { type: 'enum', options: ['expand', 'remove_watermark'] },
            aspectRatio: { type: 'enum', options: ['1:1', '16:9'] }
          }
        }
      }
    })
    const byKey = Object.fromEntries(items.map((i) => [i.key, i]))
    // Semantic enums → translatable i18n labelKey, no raw label.
    expect(staticOptions(byKey.quality)).toEqual([
      { labelKey: 'paintings.quality_options.standard', value: 'standard' },
      { labelKey: 'paintings.quality_options.hd', value: 'hd' }
    ])
    expect(staticOptions(byKey.styleType)).toEqual([
      { labelKey: 'paintings.style_type_options.auto', value: 'AUTO' },
      { labelKey: 'paintings.style_type_options.realistic', value: 'REALISTIC' }
    ])
    // style / function: label is localized, but the option value is preserved
    // verbatim (incl. the `<...>` form) — that raw value is what reaches the request body.
    expect(staticOptions(byKey.style)).toEqual([
      { labelKey: 'paintings.style_options.natural', value: 'natural' },
      { labelKey: 'paintings.style_options.photography', value: '<photography>' }
    ])
    expect(staticOptions(byKey.function)).toEqual([
      { labelKey: 'paintings.dashscope.function_options.expand', value: 'expand' },
      { labelKey: 'paintings.dashscope.function_options.remove_watermark', value: 'remove_watermark' }
    ])
    // Literal enum (ratios) → raw value as label, no labelKey (nothing to translate).
    expect(staticOptions(byKey.aspectRatio)).toEqual([
      { label: '1:1', value: '1:1' },
      { label: '16:9', value: '16:9' }
    ])
  })

  it('i18n: localizes the auto / layered-SVG output formats while literal file formats stay raw', () => {
    const items = imageGenerationToFields({
      modes: {
        generate: {
          supports: { outputFormat: { type: 'enum', options: ['auto', 'svg', 'png'], default: 'auto' } }
        }
      }
    })
    expect(staticOptions(items.find((item) => item.key === 'outputFormat'))).toEqual([
      { labelKey: 'paintings.output_format_options.auto', value: 'auto' },
      { labelKey: 'paintings.output_format_options.svg', value: 'svg' },
      { label: 'png', value: 'png' }
    ])
  })

  it('renders only the resolution chips for an upscale mode', () => {
    const chips = { type: 'enum', render: 'chips' } as const
    const support: ImageGenerationSupport = {
      modes: {
        generate: {
          supports: {
            aspectRatio: { type: 'enum', render: 'chips', options: ['ASPECT_1_1'], default: 'ASPECT_1_1' },
            imageResolution: { ...chips, options: ['1K', '2K', '4K', '8K'], default: '1K' },
            background: { type: 'enum', options: ['auto', 'transparent', 'opaque'], default: 'auto' },
            outputFormat: { type: 'enum', options: ['auto', 'svg'], default: 'auto' }
          }
        },
        upscale: {
          requirePrompt: false,
          supports: { imageResolution: { ...chips, options: ['2K', '4K', '8K'], default: '2K' } }
        }
      }
    }

    const items = imageGenerationToFields(support, { mode: 'upscale' })
    expect(items.map((item) => item.key)).toEqual(['imageResolution'])
    expect(staticOptions(items[0]).map((option) => option.value)).toEqual(['2K', '4K', '8K'])
    expect(items[0].initialValue).toBe('2K')
  })

  it('imagen-4-ultra: aspectRatio enum + numImages capped at 1 + personGeneration select', () => {
    const items = imageGenerationToFields({
      modes: {
        generate: {
          supports: {
            aspectRatio: { type: 'enum', options: ['1:1', '9:16', '16:9', '3:4', '4:3'], default: '1:1' },
            numImages: { type: 'range', min: 1, max: 1, default: 1 },
            seed: { type: 'text' },
            personGeneration: { type: 'enum', options: ['ALLOW_ADULT', 'ALLOW_ALL', 'DONT_ALLOW'] }
          }
        }
      }
    })
    const byKey = Object.fromEntries(items.map((i) => [i.key, i]))
    expect(byKey.aspectRatio?.type).toBe('select')
    expect(staticOptions(byKey.aspectRatio).map((o) => o.value)).toEqual(['1:1', '9:16', '16:9', '3:4', '4:3'])
    expect(byKey.numImages?.max).toBe(1)
    expect(byKey.seed?.type).toBe('input')
    expect(byKey.personGeneration?.type).toBe('select')
    expect(staticOptions(byKey.personGeneration).map((o) => o.value)).toContain('DONT_ALLOW')
  })

  it('flux-kontext-pro: safetyTolerance range slider with default 6', () => {
    const items = imageGenerationToFields({
      modes: {
        generate: {
          supports: {
            size: {
              type: 'enum',
              options: ['1024x1024', '1024x768'],
              default: '1024x1024',
              render: 'chips'
            },
            numImages: { type: 'range', min: 1, max: 4, default: 1 },
            seed: { type: 'text' },
            safetyTolerance: { type: 'range', min: 0, max: 6, default: 6 }
          }
        }
      }
    })
    const byKey = Object.fromEntries(items.map((i) => [i.key, i]))
    expect(byKey.size?.type).toBe('sizeChips')
    expect(byKey.safetyTolerance?.type).toBe('slider')
    expect(byKey.safetyTolerance?.min).toBe(0)
    expect(byKey.safetyTolerance?.max).toBe(6)
    expect(byKey.safetyTolerance?.initialValue).toBe(6)
  })

  it('ideogram-v2a: negativePrompt textarea + seed text + magicPromptOption switch + selects', () => {
    const items = imageGenerationToFields({
      modes: {
        generate: {
          supports: {
            negativePrompt: { type: 'text', multiline: true },
            seed: { type: 'text' },
            magicPromptOption: { type: 'switch' },
            styleType: { type: 'enum', options: ['AUTO', 'REALISTIC', 'ANIME'] },
            renderingSpeed: { type: 'enum', options: ['TURBO', 'DEFAULT', 'QUALITY'] }
          }
        }
      }
    })
    const byKey = Object.fromEntries(items.map((i) => [i.key, i]))
    expect(byKey.negativePrompt?.type).toBe('textarea')
    expect(byKey.seed?.type).toBe('input')
    expect(byKey.magicPromptOption?.type).toBe('switch')
    expect(byKey.styleType?.type).toBe('select')
    expect(byKey.renderingSpeed?.type).toBe('select')
  })

  it('flux.1-dev: numInferenceSteps + guidanceScale + promptEnhancement', () => {
    const items = imageGenerationToFields({
      modes: {
        generate: {
          supports: {
            negativePrompt: { type: 'text', multiline: true },
            seed: { type: 'text' },
            promptEnhancement: { type: 'switch' },
            numInferenceSteps: { type: 'range', min: 1, max: 50, default: 25 },
            guidanceScale: { type: 'range', min: 0, max: 20, default: 4.5, step: 0.1 }
          }
        }
      }
    })
    const byKey = Object.fromEntries(items.map((i) => [i.key, i]))
    expect(byKey.numInferenceSteps?.type).toBe('slider')
    expect(byKey.numInferenceSteps?.min).toBe(1)
    expect(byKey.numInferenceSteps?.max).toBe(50)
    expect(byKey.numInferenceSteps?.initialValue).toBe(25)
    expect(byKey.guidanceScale?.step).toBe(0.1)
    expect(byKey.guidanceScale?.initialValue).toBe(4.5)
    expect(byKey.promptEnhancement?.type).toBe('switch')
  })

  it('falls back to the first declared mode when the requested mode is absent', () => {
    // Edit-only models (PPIO qwen-image-edit, image-upscaler, …) declare only
    // `modes.edit`. The PPIO painting provider is single-tab with
    // `painting.mode === 'generate'`, so the lookup must fall back to the
    // model's actual mode (edit) instead of rendering nothing.
    const support: ImageGenerationSupport = {
      modes: {
        edit: { supports: { seed: { type: 'text' }, addWatermark: { type: 'switch' } } }
      }
    }
    const items = imageGenerationToFields(support, { mode: 'generate' })
    const keys = items.map((i) => i.key)
    expect(keys).toEqual(['seed', 'addWatermark'])
  })

  it('size + paired customSize: enum gains custom chip; customSize widget gates on size === custom', () => {
    const items = imageGenerationToFields({
      modes: {
        generate: {
          supports: {
            size: {
              type: 'enum',
              options: ['1024x1024', '768x1344'],
              default: '1024x1024',
              render: 'chips'
            },
            customSize: { type: 'size', minSide: 512, maxSide: 2048, pairedEnumKey: 'size' },
            seed: { type: 'text' }
          }
        }
      }
    })
    const byKey = Object.fromEntries(items.map((i) => [i.key, i]))
    expect(byKey.size?.type).toBe('sizeChips')
    const sizeValues = staticOptions(byKey.size).map((o) => o.value)
    expect(sizeValues).toContain('1024x1024')
    expect(sizeValues).toContain('custom')
    expect(byKey.customSize?.type).toBe('customSize')
    expect((byKey.customSize as unknown as { validation: { minWidth: number } }).validation.minWidth).toBe(512)
  })

  it('size + paired customSize: reuses an existing custom option with its localized label', () => {
    const items = imageGenerationToFields({
      modes: {
        generate: {
          supports: {
            size: { type: 'enum', options: ['custom'] },
            customSize: { type: 'size', minSide: 512, maxSide: 2048, pairedEnumKey: 'size' }
          }
        }
      }
    })
    const size = items.find((item) => item.key === 'size')

    expect(staticOptions(size)).toEqual([{ labelKey: 'paintings.custom_size', value: 'custom' }])
  })

  it('size without paired customSize: no custom chip', () => {
    const items = imageGenerationToFields({
      modes: {
        generate: {
          supports: {
            size: {
              type: 'enum',
              options: ['1024x1024'],
              default: '1024x1024',
              render: 'chips'
            }
          }
        }
      }
    })
    expect(items.find((i) => i.key === 'customSize')).toBeUndefined()
    const sizeValues = ((items[0].options ?? []) as { value: string }[]).map((o) => o.value)
    expect(sizeValues).not.toContain('custom')
  })

  it('per-mode declarations: remix carries imageWeight on top of the shared keys', () => {
    const support: ImageGenerationSupport = {
      modes: {
        generate: {
          supports: {
            aspectRatio: { type: 'enum', options: ['1:1', '16:9', '9:16'], default: '1:1' },
            negativePrompt: { type: 'text', multiline: true },
            seed: { type: 'text' },
            styleType: { type: 'enum', options: ['AUTO', 'REALISTIC'] }
          }
        },
        remix: {
          supports: {
            aspectRatio: { type: 'enum', options: ['1:1', '16:9', '9:16'], default: '1:1' },
            negativePrompt: { type: 'text', multiline: true },
            seed: { type: 'text' },
            styleType: { type: 'enum', options: ['AUTO', 'REALISTIC'] },
            imageWeight: { type: 'range', min: 1, max: 100, default: 50 }
          }
        },
        upscale: {
          supports: {
            resemblance: { type: 'range', min: 1, max: 100, default: 50 },
            detail: { type: 'range', min: 1, max: 100 }
          }
        }
      }
    }

    const generateKeys = imageGenerationToFields(support, { mode: 'generate' }).map((i) => i.key)
    expect(generateKeys).toContain('negativePrompt')
    expect(generateKeys).toContain('styleType')
    expect(generateKeys).not.toContain('imageWeight')
    expect(generateKeys).not.toContain('resemblance')

    const remixKeys = imageGenerationToFields(support, { mode: 'remix' }).map((i) => i.key)
    expect(remixKeys).toContain('imageWeight')
    expect(remixKeys).toContain('styleType')
    expect(remixKeys).not.toContain('resemblance')

    const upscaleKeys = imageGenerationToFields(support, { mode: 'upscale' }).map((i) => i.key)
    expect(upscaleKeys).toContain('resemblance')
    expect(upscaleKeys).toContain('detail')
    expect(upscaleKeys).not.toContain('imageWeight')
  })
  it('shows GIF timing only for animated output and offers complexity separately from quality', () => {
    const support = ModelListSchema.parse(modelCatalog).models.find(
      (model) => model.id === 'gpt-image-2-6-flare'
    )?.imageGeneration
    const fields = imageGenerationToFields(support)
    const byKey = Object.fromEntries(fields.map((field) => [field.key, field]))
    expect(staticOptions(byKey.complexity).map((option) => option.value)).toEqual(['low', 'medium', 'high'])
    expect(staticOptions(byKey.outputFormat).map((option) => option.value)).toContain('gif')
    expect(byKey.size?.condition?.({ outputFormat: 'gif' })).toBe(false)
    expect(byKey.size?.condition?.({ outputFormat: 'png' })).toBe(true)
    for (const key of ['frameCount', 'frameDurationMs']) {
      expect(byKey[key]?.condition?.({ outputFormat: 'png' })).toBe(false)
      expect(byKey[key]?.condition?.({ outputFormat: 'gif' })).toBe(true)
    }
  })
})

it.each(['image-01', 'image-01-live'])('marks %s response delivery choices in the form contract', (modelId) => {
  const support = ModelListSchema.parse(modelCatalog).models.find((model) => model.id === modelId)?.imageGeneration
  const field = imageGenerationToFields(support).find((item) => item.key === 'outputFormat')
  expect(field?.outputFormatKind).toBe('delivery')
  expect(staticOptions(field).map((option) => option.value)).toEqual(['url', 'base64'])
})
