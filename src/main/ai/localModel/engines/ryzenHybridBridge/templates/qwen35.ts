import type {
  LanguageModelV3ToolCall,
  LanguageModelV3ToolCallPart,
  LanguageModelV3FunctionTool
} from '@ai-sdk/provider'
import Ajv from 'ajv'

import { messageText, thinking, toolCall, toolDefinition, toolResults } from '../../sdk'
import type { LocalCallOptions } from '../../types'

const opening = '<tool_call>'

function quoted(value: unknown) {
  return (typeof value === 'string' ? value : (JSON.stringify(value) ?? 'null')).replaceAll('<', '\\u003c')
}

function historyCall({ toolName: name, input: params }: LanguageModelV3ToolCallPart) {
  const fields = Object.entries(params ?? {}).map(
    ([key, value]) => `<parameter=${quoted(key)}>\n${quoted(value)}\n</parameter>\n`
  )
  return `<tool_call>\n<function=${quoted(name)}>\n${fields.join('')}</function>\n</tool_call>`
}

export function qwenPrompt(input: LocalCallOptions) {
  const resultsById = toolResults(input.prompt)
  const messages = input.prompt.filter((message) => message.role !== 'tool')
  for (const message of messages) {
    if (message.role === 'user' && message.content.some((part) => part.type === 'file'))
      throw new Error('The Qwen text template does not support attachments')
    if (/<\|im_(start|end)\|>/.test(messageText(message))) throw new Error('Unexpected ChatML delimiter')
  }
  let system = ''
  if (input.tools?.length) {
    const definitions = input.tools
      .map((tool) => quoted({ type: 'function', function: toolDefinition(tool) }))
      .join('\n')
    const instructions = messages[0]?.role === 'system' ? messageText(messages.shift()!) : ''
    system = `<|im_start|>system
# Tools

You have access to the following functions:

<tools>
${definitions}
</tools>

${input.toolChoice?.type === 'required' || input.toolChoice?.type === 'tool' ? 'You must call a function.' : 'If no tool is needed, answer the user directly.'} Never reveal private reasoning. For function calls use this format with no suffix:
<tool_call>
<function=example_function_name>
<parameter=example_parameter_1>
value_1
</parameter>
</function>
</tool_call>
Include all required parameters. Use JSON for arrays and objects.${instructions ? '\n\n' + instructions : ''}<|im_end|>\n`
  }
  const lastUser = messages.findLastIndex((message) => message.role === 'user')
  const turns = messages.map((message, index) => {
    const start = `<|im_start|>${message.role}\n`
    const text = messageText(message)
    const toolCalls = message.role === 'assistant' ? message.content.filter((part) => part.type === 'tool-call') : []
    if (!toolCalls.length) return start + text + '<|im_end|>\n'
    const content = (index > lastUser ? '<think>\n\n</think>\n\n' : '') + (text ? text + '\n\n' : '')
    const calls = toolCalls.map(historyCall).join('\n')
    const results = toolCalls
      .map((call) => `<tool_response>\n${quoted(resultsById.get(call.toolCallId) ?? null)}\n</tool_response>`)
      .join('\n')
    return start + content + calls + '<|im_end|>\n<|im_start|>user\n' + results + '<|im_end|>\n'
  })
  return system + turns.join('') + '<|im_start|>assistant\n<think>\n' + (thinking(input) ? '' : '\n</think>\n\n')
}

// Only a complete sequence of declared, schema-valid calls may leave the worker.
function parseCalls(source: string, tools: LanguageModelV3FunctionTool[]): LanguageModelV3ToolCall[] | undefined {
  const calls: LanguageModelV3ToolCall[] = []
  const validator = new Ajv({ strict: false, ownProperties: true, validateFormats: false, addUsedSchema: false })
  let rest = source.trim()
  while (rest) {
    const header = /^<tool_call>\s*<function=([^<>\s]+)>\s*/.exec(rest)
    const tool = tools.find((item) => item.name === header?.[1])
    if (!header || !tool) return
    rest = rest.slice(header[0].length)
    const params: Record<string, unknown> = Object.create(null)
    while (rest.startsWith('<parameter=')) {
      const field = /^<parameter=([^<>\s]+)>\r?\n?([\s\S]*?)<\/parameter>\s*/.exec(rest)
      if (!field) return
      const key = field[1]
      if (Object.hasOwn(params, key) || key === '__proto__') return
      const raw = field[2].replace(/\r?\n$/, '')
      const schema = tool.inputSchema.properties?.[key]
      const type = typeof schema === 'object' && schema?.type
      params[key] = raw
      if (type && type !== 'string' && !(Array.isArray(type) && type.includes('string'))) {
        try {
          params[key] = JSON.parse(raw)
        } catch {
          return
        }
      }
      rest = rest.slice(field[0].length)
    }
    const end = /^<\/function>\s*<\/tool_call>\s*/.exec(rest)
    if (!end) return
    try {
      if (!validator.validate(tool.inputSchema, params)) return
    } catch {
      return
    }
    calls.push(toolCall(tool.name, params))
    rest = rest.slice(end[0].length)
  }
  return calls.length ? calls : undefined
}

export function qwenOutput(tools: LanguageModelV3FunctionTool[] | undefined, emit: (text: string) => void) {
  let buffer = ''
  let collecting = false
  return {
    push(text: string) {
      if (!text) return
      if (!tools?.length) return emit(text)
      buffer += text
      if (collecting) return
      const start = buffer.indexOf(opening)
      if (start >= 0) {
        if (start) emit(buffer.slice(0, start))
        buffer = buffer.slice(start)
        collecting = true
        return
      }
      let keep = Math.min(opening.length - 1, buffer.length)
      while (keep && !buffer.endsWith(opening.slice(0, keep))) keep--
      if (buffer.length > keep) emit(buffer.slice(0, buffer.length - keep))
      buffer = buffer.slice(buffer.length - keep)
    },
    finish(truncated: boolean) {
      const calls = collecting && tools && !truncated ? parseCalls(buffer, tools) : undefined
      if (!calls && buffer) emit(buffer)
      return calls
    }
  }
}

export function qwenTemplate(input: LocalCallOptions, emit: (type: 'text' | 'reasoning', delta: string) => void) {
  const output = qwenOutput(input.tools, (delta) => emit('text', delta))
  let reasoning = thinking(input)
  let answer = ''
  let capture = reasoning
  function pushAnswer(text: string) {
    if (capture) answer += text
    output.push(text)
  }
  let pending = ''
  const close = '</think>'

  const prompt = qwenPrompt(input)
  return {
    prompt,
    // Continue only the current assistant turn. Never feed private reasoning or new ChatML roles back in.
    resume(truncated: boolean) {
      if ((!truncated && answer.trim()) || /<\|im_(start|end)\|>/.test(answer)) return
      if (pending) emit('reasoning', pending)
      pending = ''
      reasoning = false
      capture = false
      return prompt + '\n</think>\n\n' + answer
    },
    thinkingBudget: thinking(input) ? (input.tools?.length ? 1024 : 4096) : 0,
    push(delta: string) {
      if (!reasoning) {
        pushAnswer(delta)
        return
      }
      pending += delta
      const end = pending.indexOf(close)
      if (end >= 0) {
        if (end) emit('reasoning', pending.slice(0, end))
        reasoning = false
        const text = pending.slice(end + close.length)
        pending = ''
        pushAnswer(text)
        return
      }
      // Hold only a possible split delimiter so the first reasoning token is delivered immediately.
      let keep = Math.min(pending.length, close.length - 1)
      while (keep && !pending.endsWith(close.slice(0, keep))) keep--
      if (pending.length > keep) emit('reasoning', pending.slice(0, pending.length - keep))
      pending = pending.slice(pending.length - keep)
    },
    finish(truncated: boolean) {
      if (pending) emit('reasoning', pending)
      const toolCalls = output.finish(truncated)
      if ((input.toolChoice?.type === 'required' || input.toolChoice?.type === 'tool') && !truncated && !toolCalls)
        throw new Error('Qwen did not return a valid required tool call')

      return toolCalls
    }
  }
}
