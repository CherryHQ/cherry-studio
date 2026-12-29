import * as z from 'zod'

const labels = { title: z.string().nullish(), description: z.string().nullish() }
const choice = z.object({ const: z.string(), title: z.string(), description: z.string().nullish() })
const bounds = { minimum: z.number().nullish(), maximum: z.number().nullish(), default: z.number().nullish() }
const FieldSchema = z.discriminatedUnion('type', [
  z.object({
    ...labels,
    type: z.literal('string'),
    minLength: z.number().int().nonnegative().nullish(),
    maxLength: z.number().int().nonnegative().nullish(),
    pattern: z.string().nullish(),
    format: z.enum(['email', 'uri', 'date', 'date-time']).nullish(),
    enum: z.array(z.string()).min(1).nullish(),
    oneOf: z.array(choice).min(1).nullish(),
    default: z.string().nullish()
  }),
  z.object({ ...labels, type: z.literal('number'), ...bounds }),
  z.object({ ...labels, type: z.literal('integer'), ...bounds }),
  z.object({ ...labels, type: z.literal('boolean'), default: z.boolean().nullish() }),
  z.object({
    ...labels,
    type: z.literal('array'),
    items: z.union([
      z.object({ type: z.literal('string'), enum: z.array(z.string()).min(1) }),
      z.object({ anyOf: z.array(choice).min(1) })
    ]),
    minItems: z.number().int().nonnegative().nullish(),
    maxItems: z.number().int().nonnegative().nullish(),
    default: z.array(z.string()).nullish()
  })
])

export const ElicitationFormSchema = z
  .object({
    type: z.literal('object').default('object'),
    ...labels,
    properties: z.record(z.string(), FieldSchema).default({}),
    required: z.array(z.string()).nullish()
  })
  .refine((form) => (form.required ?? []).every((id) => Object.hasOwn(form.properties, id)), {
    message: 'Unknown required field'
  })
export type ElicitationForm = z.infer<typeof ElicitationFormSchema>
export type ElicitationField = z.infer<typeof FieldSchema>
export type ElicitationContent = Record<string, string | number | boolean | string[]>
export type ElicitationQuestionSlot = {
  id: string
  field: ElicitationField
  otherId?: string
  otherField?: Extract<ElicitationField, { type: 'string' }>
}

export function elicitationChoices(field: ElicitationField) {
  if (field.type === 'boolean')
    return [
      { id: 'true', label: 'true' },
      { id: 'false', label: 'false' }
    ]
  const items = field.type === 'array' ? field.items : undefined
  const titled = field.type === 'string' ? field.oneOf : items && 'anyOf' in items ? items.anyOf : undefined
  const values = field.type === 'string' ? field.enum : items && 'enum' in items ? items.enum : undefined
  return (
    titled?.map((option) => ({
      id: option.const,
      label: option.title,
      description: option.description ?? undefined
    })) ??
    values?.map((value) => ({ id: value, label: value })) ??
    []
  )
}

/** Pairs choice fields with optional `<id>_other` free-form string companions into single question slots. */
export function elicitationQuestionSlots(form: ElicitationForm): ElicitationQuestionSlot[] {
  const required = new Set(form.required ?? [])
  const pairs = new Map<string, { otherId: string; otherField: Extract<ElicitationField, { type: 'string' }> }>()
  const consumed = new Set<string>()

  for (const [id, field] of Object.entries(form.properties)) {
    if ((field.type !== 'string' && field.type !== 'array') || !elicitationChoices(field).length) continue
    const otherId = `${id}_other`
    if (!Object.hasOwn(form.properties, otherId)) continue
    const otherField = form.properties[otherId]
    if (
      otherField.type !== 'string' ||
      elicitationChoices(otherField).length > 0 ||
      otherField.format != null ||
      required.has(otherId)
    )
      continue
    pairs.set(id, { otherId, otherField })
    consumed.add(otherId)
  }

  return Object.entries(form.properties).flatMap(([id, field]) => {
    if (consumed.has(id)) return []
    const pair = pairs.get(id)
    return [pair ? { id, field, ...pair } : { id, field }]
  })
}

function jsonSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(jsonSchema)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key, item]) => item != null && key !== 'default')
        .map(([key, item]) => [key, jsonSchema(item)])
    )
  return value
}

export function elicitationValidator(form: ElicitationForm) {
  return z.fromJSONSchema({
    type: 'object',
    properties: Object.fromEntries(Object.entries(form.properties).map(([id, field]) => [id, jsonSchema(field)])),
    required: form.required ?? [],
    additionalProperties: false
  } as z.core.JSONSchema.BaseSchema)
}

export function elicitationContent(
  form: ElicitationForm,
  selected: Record<number, string[]>,
  custom: Record<number, string>
): ElicitationContent {
  return Object.fromEntries(
    elicitationQuestionSlots(form).flatMap<[string, ElicitationContent[string]]>(({ id, field, otherId }, index) => {
      const entries: Array<[string, ElicitationContent[string]]> = []
      const values = selected[index] ?? []
      if (field.type === 'array') {
        if (values.length || (!otherId && selected[index] !== undefined)) entries.push([id, values])
      } else if (values.length) {
        entries.push([id, field.type === 'boolean' ? values[0] === 'true' : values[0]])
      } else if (!elicitationChoices(field).length && custom[index] !== undefined) {
        const value = custom[index]
        if (field.type === 'number' || field.type === 'integer') {
          if (value.trim()) entries.push([id, Number(value)])
        } else {
          entries.push([id, value])
        }
      }
      if (otherId) {
        const otherValue = custom[index]?.trim()
        if (otherValue) entries.push([otherId, otherValue])
      }
      return entries
    })
  )
}
