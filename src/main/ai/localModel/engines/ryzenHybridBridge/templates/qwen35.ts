import Ajv from 'ajv'

import type { LlmGenerateEvent, LlmGenerateInput, LlmTool, LlmToolCall } from '../../../capabilities/llm/protocol'

const opening = '<tool_call>'

function quoted(value: unknown) {
  return (typeof value === 'string' ? value : (JSON.stringify(value) ?? 'null')).replaceAll('<', '\\u003c')
}

function historyCall({ name, params }: LlmToolCall) {
  const fields = Object.entries(params ?? {}).map(
    ([key, value]) => `<parameter=${quoted(key)}>\n${quoted(value)}\n</parameter>\n`
  )
  return `<tool_call>\n<function=${quoted(name)}>\n${fields.join('')}</function>\n</tool_call>`
}

export function qwenPrompt(input: LlmGenerateInput) {
  const messages = [...input.messages]
  let system = ''
  if (input.tools?.length) {
    const definitions = input.tools.map((tool) => quoted({ type: 'function', function: tool })).join('\n')
    const instructions = messages[0]?.role === 'system' ? messages.shift()!.text : ''
    system = `<|im_start|>system
# Tools

You have access to the following functions:

<tools>
${definitions}
</tools>

${input.requireTool ? 'You must call a function.' : 'If needed, call a function.'} Use this format with no suffix:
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
  for (const message of input.messages) {
    if (message.role === 'user' && message.parts?.length)
      throw new Error('The Qwen text template does not support attachments')
    if (/<\|im_(start|end)\|>/.test(message.text)) throw new Error('Unexpected ChatML delimiter')
  }
  const turns = messages.map((message, index) => {
    const start = `<|im_start|>${message.role}\n`
    if (message.role !== 'assistant' || !message.toolCalls?.length) return start + message.text + '<|im_end|>\n'
    const content = (index > lastUser ? '<think>\n\n</think>\n\n' : '') + (message.text ? message.text + '\n\n' : '')
    const calls = message.toolCalls.map(historyCall).join('\n')
    const results = message.toolCalls
      .map((call) => `<tool_response>\n${quoted(call.result)}\n</tool_response>`)
      .join('\n')
    return start + content + calls + '<|im_end|>\n<|im_start|>user\n' + results + '<|im_end|>\n'
  })
  return system + turns.join('') + '<|im_start|>assistant\n<think>\n' + (input.thinking ? '' : '\n</think>\n\n')
}

// Only a complete sequence of declared, schema-valid calls may leave the worker.
function parseCalls(source: string, tools: LlmTool[]): LlmToolCall[] | undefined {
  const calls: LlmToolCall[] = []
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
      const schema = tool.parameters.properties?.[key]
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
      if (!validator.validate(tool.parameters, params)) return
    } catch {
      return
    }
    calls.push({ name: tool.name, params })
    rest = rest.slice(end[0].length)
  }
  return calls.length ? calls : undefined
}

export function qwenOutput(tools: LlmTool[] | undefined, emit: (text: string) => void) {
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

export function qwenTemplate(input: LlmGenerateInput, emit: (event: LlmGenerateEvent) => void) {
  const output = qwenOutput(input.tools, (delta) => emit({ type: 'text', delta }))
  let reasoning = input.thinking
  let pending = ''
  const close = '</think>'

  return {
    prompt: qwenPrompt(input),
    thinkingBudget: input.thinking ? (input.tools?.length ? 1024 : 4096) : 0,
    push(delta: string) {
      if (!reasoning) {
        output.push(delta)
        return
      }
      pending += delta
      const end = pending.indexOf(close)
      if (end >= 0) {
        if (end) emit({ type: 'reasoning', delta: pending.slice(0, end) })
        reasoning = false
        const text = pending.slice(end + close.length)
        pending = ''
        output.push(text)
        return
      }
      // Hold only a possible split delimiter so the first reasoning token is delivered immediately.
      let keep = Math.min(pending.length, close.length - 1)
      while (keep && !pending.endsWith(close.slice(0, keep))) keep--
      if (pending.length > keep) emit({ type: 'reasoning', delta: pending.slice(0, pending.length - keep) })
      pending = pending.slice(pending.length - keep)
    },
    finish(truncated: boolean) {
      if (pending) emit({ type: 'reasoning', delta: pending })
      const toolCalls = output.finish(truncated)
      if (input.requireTool && !truncated && !toolCalls)
        throw new Error('Qwen did not return a valid required tool call')

      return toolCalls
    }
  }
}
