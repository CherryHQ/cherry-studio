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

describe('imageGenerationToFields', () => {
  it.each(['gpt-image-2-6-flare', 'gpt-image-2-6-sunburst'])(
    'renders actionable generation and edit controls from the bundled catalog for %s',
    (id) => {
      const support = ModelListSchema.parse(modelCatalog).models.find((model) => model.id === id)?.imageGeneration
      expect(support).toBeDefined()
      for (const mode of ['generate', 'edit'] as const) {
        const fields = imageGenerationToFields(support, { hasImages: mode === 'edit' })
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
    expect(
      imageGenerationToFields({
        supports: {},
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
        operations: {
          generate: null
        }
      })
    ).toEqual([])
  })

  it('gpt-image-1: size enum (chips) + numImages slider + quality/moderation/background selects', () => {
    const items = imageGenerationToFields({
      supports: {
        size: {
          type: 'enum',
          options: ['auto', '1024x1024', '1536x1024', '1024x1536'],
          default: 'auto',
          render: 'chips'
        },
        numImages: {
          type: 'range',
          min: 1,
          max: 10,
          default: 1
        },
        quality: {
          type: 'enum',
          options: ['low', 'medium', 'high', 'auto']
        },
        moderation: {
          type: 'enum',
          options: ['low', 'auto']
        },
        background: {
          type: 'enum',
          options: ['transparent', 'opaque', 'auto']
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
      supports: {
        quality: {
          type: 'enum',
          options: ['standard', 'hd']
        },
        styleType: {
          type: 'enum',
          options: ['AUTO', 'REALISTIC']
        },
        style: {
          type: 'enum',
          options: ['natural', '<photography>']
        },
        function: {
          type: 'enum',
          options: ['expand', 'remove_watermark']
        },
        aspectRatio: {
          type: 'enum',
          options: ['1:1', '16:9']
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

  it('imagen-4-ultra: aspectRatio enum + numImages capped at 1 + personGeneration select', () => {
    const items = imageGenerationToFields({
      supports: {
        aspectRatio: {
          type: 'enum',
          options: ['1:1', '9:16', '16:9', '3:4', '4:3'],
          default: '1:1'
        },
        numImages: {
          type: 'range',
          min: 1,
          max: 1,
          default: 1
        },
        seed: {
          type: 'text'
        },
        personGeneration: {
          type: 'enum',
          options: ['ALLOW_ADULT', 'ALLOW_ALL', 'DONT_ALLOW']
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
      supports: {
        size: {
          type: 'enum',
          options: ['1024x1024', '1024x768'],
          default: '1024x1024',
          render: 'chips'
        },
        numImages: {
          type: 'range',
          min: 1,
          max: 4,
          default: 1
        },
        seed: {
          type: 'text'
        },
        safetyTolerance: {
          type: 'range',
          min: 0,
          max: 6,
          default: 6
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
      supports: {
        negativePrompt: {
          type: 'text',
          multiline: true
        },
        seed: {
          type: 'text'
        },
        magicPromptOption: {
          type: 'switch'
        },
        styleType: {
          type: 'enum',
          options: ['AUTO', 'REALISTIC', 'ANIME']
        },
        renderingSpeed: {
          type: 'enum',
          options: ['TURBO', 'DEFAULT', 'QUALITY']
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
      supports: {
        negativePrompt: {
          type: 'text',
          multiline: true
        },
        seed: {
          type: 'text'
        },
        promptEnhancement: {
          type: 'switch'
        },
        numInferenceSteps: {
          type: 'range',
          min: 1,
          max: 50,
          default: 25
        },
        guidanceScale: {
          type: 'range',
          min: 0,
          max: 20,
          default: 4.5,
          step: 0.1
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
      supports: {
        seed: {
          type: 'text'
        },
        addWatermark: {
          type: 'switch'
        }
      },
      inputs: {
        images: {
          min: 1,
          max: {
            kind: 'unknown'
          }
        },
        prompt: 'required',
        mask: 'unknown',
        mediaTypes: {
          kind: 'unknown'
        }
      }
    }
    const items = imageGenerationToFields(support, { operation: 'generate' })
    const keys = items.map((i) => i.key)
    expect(keys).toEqual(['seed', 'addWatermark'])
  })

  it('size + paired customSize: enum gains custom chip; customSize widget gates on size === custom', () => {
    const items = imageGenerationToFields({
      supports: {
        size: {
          type: 'enum',
          options: ['1024x1024', '768x1344'],
          default: '1024x1024',
          render: 'chips'
        },
        customSize: {
          type: 'size',
          minSide: 512,
          maxSide: 2048,
          pairedEnumKey: 'size'
        },
        seed: {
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
      supports: {
        size: {
          type: 'enum',
          options: ['custom']
        },
        customSize: {
          type: 'size',
          minSide: 512,
          maxSide: 2048,
          pairedEnumKey: 'size'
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
      }
    })
    const size = items.find((item) => item.key === 'size')

    expect(staticOptions(size)).toEqual([{ labelKey: 'paintings.custom_size', value: 'custom' }])
  })

  it('size without paired customSize: no custom chip', () => {
    const items = imageGenerationToFields({
      supports: {
        size: {
          type: 'enum',
          options: ['1024x1024'],
          default: '1024x1024',
          render: 'chips'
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
      }
    })
    expect(items.find((i) => i.key === 'customSize')).toBeUndefined()
    const sizeValues = ((items[0].options ?? []) as { value: string }[]).map((o) => o.value)
    expect(sizeValues).not.toContain('custom')
  })

  it('per-mode declarations: remix carries imageWeight on top of the shared keys', () => {
    const support: ImageGenerationSupport = {
      supports: {
        aspectRatio: {
          type: 'enum',
          options: ['1:1', '16:9', '9:16'],
          default: '1:1'
        },
        negativePrompt: {
          type: 'text',
          multiline: true
        },
        seed: {
          type: 'text'
        },
        styleType: {
          type: 'enum',
          options: ['AUTO', 'REALISTIC']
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
      operations: {
        remix: {
          supports: {
            imageWeight: {
              type: 'range',
              min: 1,
              max: 100,
              default: 50
            }
          },
          inputs: {
            images: {
              min: 1,
              max: {
                kind: 'unknown'
              }
            },
            prompt: 'required'
          }
        },
        upscale: {
          supports: {
            resemblance: {
              type: 'range',
              min: 1,
              max: 100,
              default: 50
            },
            detail: {
              type: 'range',
              min: 1,
              max: 100
            },
            aspectRatio: null,
            negativePrompt: null,
            seed: null,
            styleType: null
          },
          inputs: {
            images: {
              min: 1,
              max: {
                kind: 'unknown'
              }
            },
            prompt: 'required'
          }
        }
      }
    }

    const generateKeys = imageGenerationToFields(support, { operation: 'generate' }).map((i) => i.key)
    expect(generateKeys).toContain('negativePrompt')
    expect(generateKeys).toContain('styleType')
    expect(generateKeys).not.toContain('imageWeight')
    expect(generateKeys).not.toContain('resemblance')

    const remixKeys = imageGenerationToFields(support, { operation: 'remix' }).map((i) => i.key)
    expect(remixKeys).toContain('imageWeight')
    expect(remixKeys).toContain('styleType')
    expect(remixKeys).not.toContain('resemblance')

    const upscaleKeys = imageGenerationToFields(support, { operation: 'upscale' }).map((i) => i.key)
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
