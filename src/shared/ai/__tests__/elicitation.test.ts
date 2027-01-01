import { describe, expect, it } from 'vitest'

import {
  ElicitationFormSchema,
  elicitationContent,
  elicitationQuestionSlots,
  elicitationValidator
} from '../elicitation'

const form = ElicitationFormSchema.parse({
  properties: {
    name: { type: 'string', minLength: 2, maxLength: 8, pattern: '^[a-z]+$' },
    count: { type: 'integer', minimum: 0, maximum: 5 },
    enabled: { type: 'boolean', default: false },
    tags: {
      type: 'array',
      minItems: 1,
      maxItems: 2,
      items: {
        anyOf: [
          { const: 'a', title: 'A' },
          { const: 'b', title: 'B' }
        ]
      }
    }
  },
  required: ['name', 'count', 'enabled', 'tags']
})
const valid = { name: 'hello', count: 0, enabled: false, tags: ['a'] }

describe('ACP elicitation values', () => {
  it('preserves typed false, zero and native enum IDs instead of display labels', () => {
    const content = elicitationContent(form, { 2: ['false'], 3: ['a'] }, { 0: 'hello', 1: '0' })
    expect(content).toEqual(valid)
    expect(elicitationValidator(form).safeParse(content).success).toBe(true)
  })

  it('pairs choice fields with optional _other free-form companions regardless of key order', () => {
    const pairedForm = ElicitationFormSchema.parse({
      properties: {
        q1: { type: 'string', title: 'Route style?', enum: ['relative', 'absolute'] },
        q10: {
          type: 'array',
          title: 'Targets?',
          minItems: 1,
          items: { type: 'string', enum: ['docs', 'readme'] }
        },
        q10_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Targets?' },
        q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Route style?' },
        required_choice: { type: 'string', enum: ['a', 'b'] },
        required_choice_other: { type: 'string', title: 'Required note' },
        formatted: { type: 'string', enum: ['a', 'b'] },
        formatted_other: { type: 'string', format: 'uri' },
        orphan_other: { type: 'string', title: 'Standalone' }
      },
      required: ['required_choice_other']
    })

    expect(
      elicitationQuestionSlots(pairedForm).map(({ id, otherId }) => ({ id, ...(otherId && { otherId }) }))
    ).toEqual([
      { id: 'q1', otherId: 'q1_other' },
      { id: 'q10', otherId: 'q10_other' },
      { id: 'required_choice' },
      { id: 'required_choice_other' },
      { id: 'formatted' },
      { id: 'formatted_other' },
      { id: 'orphan_other' }
    ])

    // Custom-only on q1, toggled-off multi-select + custom on q10 (must omit empty array so minItems passes).
    const customOnly = elicitationContent(
      pairedForm,
      { 1: [] },
      { 0: '  Keep hash links  ', 1: 'Only changelog', 3: 'needed' }
    )
    expect(customOnly).toEqual({
      q1_other: 'Keep hash links',
      q10_other: 'Only changelog',
      required_choice_other: 'needed'
    })
    expect(elicitationValidator(pairedForm).safeParse(customOnly).success).toBe(true)

    // Both option and custom note on q1, blank whitespace ignored on q10_other.
    const combined = elicitationContent(
      pairedForm,
      { 0: ['relative'], 1: ['docs', 'readme'] },
      { 0: 'Keep anchors', 1: '   ', 3: 'needed' }
    )
    expect(combined).toEqual({
      q1: 'relative',
      q1_other: 'Keep anchors',
      q10: ['docs', 'readme'],
      required_choice_other: 'needed'
    })
    expect(elicitationValidator(pairedForm).safeParse(combined).success).toBe(true)
  })

  it.each([
    { ...valid, name: 'x' },
    { ...valid, name: 'HELLO' },
    { ...valid, name: 'toolongname' },
    { ...valid, count: 1.5 },
    { ...valid, count: 6 },
    { ...valid, count: -1 },
    { ...valid, enabled: 'false' },
    { ...valid, tags: [] },
    { ...valid, tags: ['unknown'] },
    { ...valid, enabled: undefined }
  ])('rejects out-of-contract submitted content: %j', (value) => {
    expect(elicitationValidator(form).safeParse(value).success).toBe(false)
  })

  it('rejects nested unsupported forms and validates string formats', () => {
    expect(ElicitationFormSchema.safeParse({ properties: { nested: { type: 'object' } } }).success).toBe(false)
    expect(ElicitationFormSchema.safeParse({ properties: {}, required: ['missing'] }).success).toBe(false)
    const validator = elicitationValidator(
      ElicitationFormSchema.parse({ properties: { email: { type: 'string', format: 'email' } } })
    )
    expect(validator.safeParse({ email: 'not an email' }).success).toBe(false)
    expect(validator.safeParse({ email: 'user@example.com' }).success).toBe(true)
  })
})
