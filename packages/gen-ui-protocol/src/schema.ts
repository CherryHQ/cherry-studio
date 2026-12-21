import * as z from 'zod'

import {
  type GenUiCatalog,
  genUiCatalog,
  type GenUiComponentDefinition,
  type GenUiComponentName,
  type GenUiInputProps
} from './catalog'

/** An element as the model writes it and the conversation stores it. */
export type GenUiInputElement = {
  [T in GenUiComponentName]: {
    id: string
    type: T
    when?: string
    props: GenUiInputProps<T>
  } & (GenUiCatalog[T]['container'] extends true ? { children?: string[] } : unknown)
}[GenUiComponentName]

export interface GenUiInput {
  state?: Record<string, unknown>
  elements: GenUiInputElement[]
}

// PROTOTYPE: with state declared, any number may be written as "{expression}" instead.
const numberExpression = z.string().regex(/^\{[^{}]+\}$/)

function loosenNumbers(schema: z.ZodType): z.ZodType {
  if (schema instanceof z.ZodNumber) return z.union([schema, numberExpression])
  if (schema instanceof z.ZodOptional) return loosenNumbers(schema.unwrap() as z.ZodType).optional()
  if (schema instanceof z.ZodArray)
    return schema.clone({ ...schema.def, element: loosenNumbers(schema.element as z.ZodType) })
  if (schema instanceof z.ZodObject) {
    const shape = Object.fromEntries(
      Object.entries(schema.shape).map(([key, item]) => [key, loosenNumbers(item as z.ZodType)])
    )
    return schema.clone({ ...schema.def, shape })
  }
  if (schema instanceof z.ZodRecord)
    return schema.clone({ ...schema.def, valueType: loosenNumbers(schema.valueType as z.ZodType) })
  if (schema instanceof z.ZodUnion) {
    return schema.clone({ ...schema.def, options: schema.options.map((item) => loosenNumbers(item as z.ZodType)) })
  }
  return schema
}

// Defaults stay out of the written schema, so the stored input is exactly what the model sent.
function writtenProps(props: z.ZodObject): z.ZodObject {
  const shape = Object.entries(props.shape).map(([key, schema]) => [
    key,
    loosenNumbers(schema instanceof z.ZodDefault ? (schema.unwrap() as z.ZodType).optional() : schema)
  ])
  return z.strictObject(Object.fromEntries(shape))
}

const when = z
  .string()
  .min(1)
  .optional()
  .describe('Expression over state; the element and its children show only while it is true.')

function writtenElement(type: string, { container, description, props }: GenUiComponentDefinition) {
  const shape = { id: z.string().min(1), type: z.literal(type), when, props: writtenProps(props) }
  const children = z.array(z.string()).optional().describe('IDs of child elements, in display order.')
  return z.strictObject(container ? { ...shape, children } : shape).describe(`${type}: ${description}`)
}

const elementSchemas = Object.entries(genUiCatalog).map(([type, definition]) => writtenElement(type, definition))

/** One element of the strict write schema; only the current catalog is admitted. */
export const genUiElementSchema = z.discriminatedUnion(
  'type',
  elementSchemas as [(typeof elementSchemas)[number], ...typeof elementSchemas]
) as unknown as z.ZodType<GenUiInputElement>

/** The `render_ui` tool input. Writes are strict, so a model mistake comes back as an error it can fix. */
export const genUiInputSchema = z.strictObject({
  state: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'Initial values of local UI state, written before elements. Declaring it lets elements use `when`, ' +
        '{expression} in any string or number prop, and Button `set`, so the UI responds without a new message.'
    ),
  elements: z
    .array(genUiElementSchema)
    .min(1)
    .describe(
      'Flat list of UI elements. Elements that no other element lists as a child are top-level and stack ' +
        'vertically in order. List every parent before its children, and reference children by ID. The user ' +
        'watches the UI grow as you write, so write the props of each element in the order the schema lists them.'
    )
})

export function decodeGenUiElements(encoded: string): unknown[] | undefined {
  try {
    const elements: unknown = JSON.parse(encoded)
    return Array.isArray(elements) ? elements : undefined
  } catch {
    return undefined
  }
}

/** Decode a JSON-encoded elements array only when the complete input satisfies the strict write schema. */
export function repairGenUiInput(input: unknown): GenUiInput | undefined {
  if (typeof input !== 'object' || input === null || !('elements' in input) || typeof input.elements !== 'string') {
    return undefined
  }
  const elements = decodeGenUiElements(input.elements)
  if (!elements) return undefined
  const result = genUiInputSchema.safeParse({ ...input, elements })
  return result.success ? result.data : undefined
}
