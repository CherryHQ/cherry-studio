import type { Meta } from '@storybook/react'
import { describe, expect, it } from 'vitest'
import * as z from 'zod'

// @vitest-environment jsdom
import { genUiCatalog } from '@cherrystudio/gen-ui-protocol'

const pages = Object.values(
  import.meta.glob<Meta>('../../../../../stories/components/gen-ui/*.stories.tsx', { eager: true, import: 'default' })
)

function token(schema: z.ZodType): { options?: readonly unknown[]; defaultValue?: unknown } {
  if (schema instanceof z.ZodDefault) {
    return { ...token(schema.unwrap() as z.ZodType), defaultValue: schema.def.defaultValue }
  }
  if (schema instanceof z.ZodOptional) return token(schema.unwrap() as z.ZodType)
  return schema instanceof z.ZodEnum ? { options: schema.options } : {}
}

describe('Gen UI Storybook pages', () => {
  it.each(Object.keys(genUiCatalog))('documents %s with controls matching its schema', (type) => {
    const page = pages.find((meta) => meta.title === `Gen UI/${type}`)
    expect(page, `missing page for ${type}`).toBeDefined()
    expect(page?.tags).toContain('autodocs')
    const shape = genUiCatalog[type as keyof typeof genUiCatalog].props.shape as Record<string, z.ZodType>
    expect(Object.keys(page?.argTypes ?? {}).sort()).toEqual(Object.keys(shape).sort())
    for (const [key, schema] of Object.entries(shape)) {
      const { options, defaultValue } = token(schema)
      expect(page?.argTypes?.[key]?.options, `${type}.${key}`).toEqual(options)
      expect(page?.args?.[key], `${type}.${key}`).toEqual(defaultValue)
    }
  })
})
