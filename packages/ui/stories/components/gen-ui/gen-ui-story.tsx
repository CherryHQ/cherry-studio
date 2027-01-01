import type { ArgTypes, Meta } from '@storybook/react'
import { action } from 'storybook/actions'
import type * as z from 'zod'

import {
  genUiCatalog,
  type GenUiComponentName,
  type GenUiInputElement,
  type GenUiInputProps
} from '@cherrystudio/gen-ui-protocol'
import { GenUiRenderer } from '@cherrystudio/ui/gen-ui'

const STORY_PICTURE = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 675"><rect width="1200" height="675" fill="#bfd8e6"/>' +
    '<circle cx="930" cy="170" r="70" fill="#fbe3a6"/><path d="M0 520 330 230 640 520Z" fill="#7fa08c"/>' +
    '<path d="M360 560 760 180 1200 560Z" fill="#5d8273"/><path d="M0 500H1200V675H0Z" fill="#44665a"/></svg>'
)}`

/** Draws every file path as the same picture, since Storybook has no workspace to read from. */
export const storyImagePath = () => STORY_PICTURE

export type GenUiStoryArgs<T extends GenUiComponentName> = GenUiInputProps<T>

/** Strips `.default()` and `.optional()`, reporting what they said about the prop. */
function unwrap(schema: z.ZodType): { schema: z.ZodType; required: boolean; defaultValue?: unknown } {
  if (schema.def.type === 'default') {
    const inner = unwrap((schema as z.ZodDefault).unwrap() as z.ZodType)
    return { ...inner, required: false, defaultValue: (schema as z.ZodDefault).def.defaultValue }
  }
  if (schema.def.type === 'optional')
    return { ...unwrap((schema as z.ZodOptional).unwrap() as z.ZodType), required: false }
  return { schema, required: true }
}

// How the props table names a prop's type, such as `string[]` or `"sm" | "md"`.
function typeSummary(schema: z.ZodType): string {
  switch (schema.def.type) {
    case 'enum':
      return (schema as z.ZodEnum).options.map((option) => JSON.stringify(option)).join(' | ')
    case 'array':
      return `${typeSummary(unwrap((schema as z.ZodArray).element as z.ZodType).schema)}[]`
    case 'record':
      return 'object'
    default:
      return schema.def.type
  }
}

function argType(prop: z.ZodType): ArgTypes[string] {
  const { schema, required, defaultValue } = unwrap(prop)
  const table = {
    type: { summary: typeSummary(schema) },
    ...(defaultValue === undefined ? {} : { defaultValue: { summary: JSON.stringify(defaultValue) } })
  }
  const common = {
    description: schema.description,
    type: { name: 'other' as const, value: schema.def.type, required },
    table
  }
  switch (schema.def.type) {
    case 'enum': {
      const { options } = schema as z.ZodEnum
      return { ...common, control: options.length > 6 ? 'select' : 'inline-radio', options }
    }
    case 'boolean':
      return { ...common, control: 'boolean' }
    case 'string':
      return { ...common, control: 'text' }
    case 'number': {
      const { minValue, maxValue } = schema as z.ZodNumber
      return { ...common, control: { type: 'number', min: minValue ?? undefined, max: maxValue ?? undefined } }
    }
    default:
      return { ...common, control: 'object' }
  }
}

/** Controls for each protocol prop, generated from the catalog schema so they match what a model may send. */
export function genUiArgTypes(type: GenUiComponentName): ArgTypes {
  const shape = genUiCatalog[type].props.shape as Record<string, z.ZodType>
  return Object.fromEntries(Object.entries(shape).map(([key, prop]) => [key, argType(prop)]))
}

function genUiDefaults(type: GenUiComponentName): Record<string, unknown> {
  const shape = genUiCatalog[type].props.shape as Record<string, z.ZodType>
  return Object.fromEntries(
    Object.entries(shape).flatMap(([key, prop]) => {
      const { defaultValue } = unwrap(prop)
      return defaultValue === undefined ? [] : [[key, defaultValue]]
    })
  )
}

/**
 * Meta for one component's page. Stories render through the production renderer; `compose` places the
 * story element (ID `story`) among the elements it needs, such as children for a container.
 */
export function genUiMeta(
  type: GenUiComponentName,
  compose: (element: GenUiInputElement) => GenUiInputElement[] = (element) => [element]
): Omit<Meta, 'title'> {
  return {
    parameters: { docs: { description: { component: genUiCatalog[type].description } } },
    argTypes: genUiArgTypes(type),
    args: genUiDefaults(type),
    render: (args) => (
      <GenUiRenderer
        input={{ elements: compose({ id: 'story', type, props: args } as GenUiInputElement) }}
        interactive
        onSend={action('send')}
        resolveImagePath={storyImagePath}
      />
    )
  }
}
