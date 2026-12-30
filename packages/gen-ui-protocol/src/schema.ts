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
    props: GenUiInputProps<T>
  } & (GenUiCatalog[T]['container'] extends true ? { children?: string[] } : unknown)
}[GenUiComponentName]

export interface GenUiInput {
  elements: GenUiInputElement[]
}

// Defaults stay out of the written schema, so the stored input is exactly what the model sent.
function writtenProps(props: z.ZodObject): z.ZodObject {
  const shape = Object.entries(props.shape).map(([key, schema]) => [
    key,
    schema instanceof z.ZodDefault ? (schema.unwrap() as z.ZodType).optional() : schema
  ])
  return z.strictObject(Object.fromEntries(shape))
}

function writtenElement(type: string, { container, description, props }: GenUiComponentDefinition) {
  const shape = { id: z.string().min(1), type: z.literal(type), props: writtenProps(props) }
  const children = z
    .array(z.string().min(1))
    .max(MAX_ELEMENTS)
    .optional()
    .describe('IDs of child elements, in display order.')
  return z.strictObject(container ? { ...shape, children } : shape).describe(`${type}: ${description}`)
}

export const MAX_ELEMENTS = 1024
export const MAX_DEPTH = 48

const elementSchemas = Object.entries(genUiCatalog).map(([type, definition]) => writtenElement(type, definition))

/** One element of the strict write schema; only the current catalog is admitted. */
const written = z.discriminatedUnion(
  'type',
  elementSchemas as [(typeof elementSchemas)[number], ...typeof elementSchemas]
) as unknown as z.ZodType<GenUiInputElement>

export const genUiElementSchema = written.refine(
  (element) => {
    switch (element.type) {
      case 'List':
        return (
          (element.props.items !== undefined) !== (element.children !== undefined) && element.children?.length !== 0
        )
      case 'Table':
        return (element.props.rows !== undefined) !== (element.children !== undefined)
      case 'Button':
        return (element.props.message !== undefined) !== (element.props.actionRef !== undefined)
      case 'Popover':
      case 'Menu':
        return !!element.children?.length
      case 'Text':
        return !element.props.truncate || element.props.lineClamp === undefined
      case 'Grid':
        return !element.props.widths || element.props.widths.length === element.props.columns
      default:
        return true
    }
  },
  { message: 'Check collection format, Button effect, Popover or Menu children, Text truncation and Grid widths.' }
)

/** The `render_ui` tool input. Writes are strict, so a model mistake comes back as an error it can fix. */
export const genUiInputSchema = z.strictObject({
  elements: z
    .array(genUiElementSchema)
    .min(1)
    .max(MAX_ELEMENTS)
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
