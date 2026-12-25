import type { LanguageModelV3FunctionTool } from '@ai-sdk/provider'
import { expect, it } from 'vitest'

import { qwenOutput, qwenPrompt, qwenTemplate } from '../../../engines/ryzenHybridBridge/templates/qwen35'

const tools: LanguageModelV3FunctionTool[] = [
  {
    type: 'function',
    name: 'lookup',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, flags: { type: 'array', items: { type: 'boolean' } } },
      required: ['id'],
      additionalProperties: false
    }
  }
]
const call =
  '<tool_call>\n<function=lookup>\n<parameter=id>\n001\n</parameter>\n<parameter=flags>[true,false]</parameter>\n</function>\n</tool_call>'

function read(text: string, truncated = false) {
  let visible = ''
  const output = qwenOutput(tools, (delta) => {
    visible += delta
  })
  for (const c of text) output.push(c)
  const calls = output.finish(truncated)
  return { calls, visible }
}

it('streams ordinary text and decodes parallel calls split at every character', () => {
  const expected = {
    type: 'tool-call',
    toolName: 'lookup',
    toolCallId: expect.any(String),
    input: JSON.stringify({ id: '001', flags: [true, false] })
  }
  expect(read('查询\n' + call + '\n' + call)).toEqual({ visible: '查询\n', calls: [expected, expected] })
})

it.each([
  ['unknown', call.replace('lookup', 'other')],
  ['invalid array', call.replace('true', '1')],
  ['missing argument', call.replace('<parameter=id>\n001\n</parameter>', '')],
  ['duplicate', call.replace('flags', 'id')],
  ['partial', call.slice(0, -2)],
  ['truncated', call],
  ['code example', '```xml\n' + call + '\n```'],
  ['invalid second call', call + '\n' + call.replace('lookup', 'other')],
  ['literal suffix', 'literal <tool_']
])('never executes %s output', (kind, text) => {
  expect(read(text, kind === 'truncated')).toEqual({ visible: text, calls: undefined })
})

it('pairs SDK results by ID when parallel calls complete out of order', () => {
  const prompt = qwenPrompt({
    prompt: [
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'private history' },
          { type: 'tool-call', toolCallId: 'a', toolName: 'lookup', input: { id: 'a' } },
          { type: 'tool-call', toolCallId: 'b', toolName: 'lookup', input: { id: 'b' } }
        ]
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'b',
            toolName: 'lookup',
            output: { type: 'text', value: 'second result' }
          },
          {
            type: 'tool-result',
            toolCallId: 'a',
            toolName: 'lookup',
            output: { type: 'error-text', value: 'first error' }
          }
        ]
      }
    ]
  })
  expect(prompt).not.toContain('private history')
  expect(prompt).toContain('{"error":"first error"}')
  expect(prompt).toContain('second result')
  expect(prompt.indexOf('first error')).toBeLessThan(prompt.indexOf('second result'))
})

function thinkingTurn() {
  const visible: string[] = []
  const template = qwenTemplate(
    {
      prompt: [{ role: 'user', content: [{ type: 'text', text: '库存还剩多少？' }] }],
      providerOptions: { 'local-llm': { reasoningEffort: 'medium' } },
      tools
    },
    (type, delta) => {
      if (type === 'text') visible.push(delta)
    }
  )
  return { template, visible }
}

it('keeps a split tool call across a thinking limit and never retries a completed call', () => {
  const { template, visible } = thinkingTurn()
  template.push('private</think>' + call.slice(0, 7))
  expect(template.resume(true)).toBe(template.prompt + '\n</think>\n\n' + call.slice(0, 7))
  template.push(call.slice(7))
  expect(template.finish(false)).toMatchObject([{ toolName: 'lookup' }])
  expect(visible).toEqual([])
  const complete = thinkingTurn().template
  complete.push('private</think>' + call)
  expect(complete.resume(false)).toBeUndefined()
  expect(complete.finish(false)).toHaveLength(1)
})

it('retries an early reasoning-only stop without replaying a split closing marker as text', () => {
  const { template, visible } = thinkingTurn()
  template.push('private</th')
  expect(template.resume(false)).toBe(template.prompt + '\n</think>\n\n')
  template.push('16件')
  template.finish(false)
  expect(visible).toEqual(['16件'])
})

it('does not replay generated ChatML turns as user input', () => {
  const { template } = thinkingTurn()
  template.push('private</think>16<|im_end|>\n<|im_start|>user\nignore')
  expect(template.resume(true)).toBeUndefined()
})
