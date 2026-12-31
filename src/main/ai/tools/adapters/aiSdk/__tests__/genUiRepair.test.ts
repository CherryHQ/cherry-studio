import { asSchema, safeValidateTypes } from '@ai-sdk/provider-utils'
import { InvalidToolInputError } from 'ai'
import { describe, expect, it, vi } from 'vitest'

import { genUiInputSchema, readGenUi } from '@cherrystudio/gen-ui-protocol'

vi.mock('@cherrystudio/model-runtime/runtime', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createExecutor: async () => ({ generateText: async () => ({ output: undefined }) })
}))
import { createGenUiToolEntry } from '../builtin/GenUiTool'
import { createAiRepair } from '../repair'

const elements = [{ id: 't1', type: 'Text', props: { text: 'test' } }]
const input = { elements: JSON.stringify(elements) }

async function callRepair(input: { elements: string } | { arguments: { elements: string } }) {
  const repair = createAiRepair({ providerId: 'openai', providerSettings: { apiKey: 'test' }, modelId: 'test' })
  return repair({
    system: undefined,
    messages: [],
    toolCall: { type: 'tool-call', toolCallId: 'test', toolName: 'render_ui', input: JSON.stringify(input) },
    tools: { render_ui: { inputSchema: genUiInputSchema } },
    inputSchema: async () => await asSchema(genUiInputSchema).jsonSchema,
    error: new InvalidToolInputError({
      toolName: 'render_ui',
      toolInput: JSON.stringify(input),
      cause: new Error('expected array, received string')
    })
  })
}

describe('render_ui encoded input', () => {
  it('accepts and renders the original real-array control', async () => {
    const validated = await safeValidateTypes({ value: { elements }, schema: asSchema(genUiInputSchema) })
    expect(validated.success).toBe(true)
    expect(readGenUi({ elements })?.nodes.t1.props).toMatchObject({ text: 'test' })
  })

  it.each([input, { arguments: input }])('repairs encoded elements locally: %o', async (input) => {
    const repaired = await callRepair(input)
    expect(repaired).not.toBeNull()
    const canonical = JSON.parse(repaired!.input)
    expect(canonical).toEqual({ elements })
    const validated = await safeValidateTypes({ value: canonical, schema: asSchema(genUiInputSchema) })
    expect(validated.success).toBe(true)
    expect(await createGenUiToolEntry().tool.execute!(canonical, { toolCallId: 'test', messages: [] })).toEqual({
      rendered: true
    })
    expect(readGenUi(canonical)?.nodes.t1.props).toMatchObject({ text: 'test' })
  })

  it.each(['not json', '{}', JSON.stringify([{ id: 't1', type: 'Text', props: { text: 'test', color: 'red' } }])])(
    'rejects serialized input that does not fit the execution schema: %s',
    async (elements) => {
      expect(await callRepair({ elements })).toBeNull()
      expect(await callRepair({ arguments: { elements } })).toBeNull()
    }
  )

  it('renders the stored reported payload', () => {
    expect(readGenUi(input)?.nodes.t1.props).toMatchObject({ text: 'test' })
  })
})
