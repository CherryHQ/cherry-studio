import * as z from 'zod'

import { GEN_UI_ICON_NAMES, genUiCatalog } from './catalog'

function typeOf(schema: z.ZodType): string {
  if (schema instanceof z.ZodDefault || schema instanceof z.ZodOptional) return typeOf(schema.unwrap() as z.ZodType)
  if (schema instanceof z.ZodEnum) {
    const options: readonly unknown[] = schema.options
    return GEN_UI_ICON_NAMES.every((name) => options.includes(name))
      ? 'IconName'
      : options.map((option) => JSON.stringify(option)).join('|')
  }
  if (schema instanceof z.ZodArray) return `${typeOf(schema.element as z.ZodType)}[]`
  if (schema instanceof z.ZodObject) return `{${signature(schema)}}`
  if (schema instanceof z.ZodRecord) return `Record<string, ${typeOf(schema.valueType as z.ZodType)}>`
  if (schema instanceof z.ZodUnion) return (schema.options as z.ZodType[]).map(typeOf).join('|')
  return schema.def.type
}

function signature(props: z.ZodObject): string {
  return Object.entries(props.shape)
    .map(([key, schema]) => {
      const optional = schema instanceof z.ZodOptional || schema instanceof z.ZodDefault
      return `${key}${optional ? '?' : ''}: ${typeOf(schema as z.ZodType)}`
    })
    .join(', ')
}

/**
 * One line per component for a prompt: its name, whether it takes children, its props with their types, and
 * its description. Icon names follow on a line of their own.
 */
export function genUiCatalogIndex(): string {
  const lines = Object.entries(genUiCatalog).map(
    ([name, { container, props, description }]) =>
      `- ${name}${container ? ' [children]' : ''} {${signature(props)}} — ${description}`
  )
  return [...lines, `IconName: ${GEN_UI_ICON_NAMES.join(', ')}`].join('\n')
}
