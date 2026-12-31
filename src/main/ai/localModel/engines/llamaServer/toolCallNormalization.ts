import type { LanguageModelV3FunctionTool } from '@ai-sdk/provider'

interface ServerPropsLike {
  chat_template?: unknown
  chat_template_caps?: {
    supports_tool_calls?: unknown
    supports_tools?: unknown
  }
}

interface ToolCallChunk {
  index?: number
  id?: string
  function?: {
    name?: string
    arguments?: string
  }
}

interface AccumulatedToolCall {
  index: number
  seq: number
  id?: string
  name: string
  args: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Detect Jinja chat templates (like LFM2.5) that inject tool definitions into the prompt
 * but ignore assistant `tool_calls` arrays when rendering history.
 */
export function shouldInlineLfmToolCalls(props: ServerPropsLike): boolean {
  if (props.chat_template_caps?.supports_tool_calls === true) return false
  if (typeof props.chat_template !== 'string') return false
  const injectsTools =
    props.chat_template.includes('List of tools: [') || props.chat_template.includes('<|tool_list_start|>')
  return injectsTools && !props.chat_template.includes('tool_calls')
}

function parseToolInputObject(input: unknown): Record<string, unknown> {
  if (isPlainObject(input)) return input
  if (typeof input === 'string') {
    try {
      const parsed: unknown = JSON.parse(input)
      if (isPlainObject(parsed)) return parsed
    } catch {
      return {}
    }
  }
  return {}
}

function formatPythonicValue(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'None'
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(formatPythonicValue).join(', ')}]`
  if (isPlainObject(value)) {
    const entries = Object.entries(value).filter(([, item]) => item !== undefined)
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}: ${formatPythonicValue(item)}`).join(', ')}}`
  }
  return 'None'
}

export function formatLfmPythonicToolCalls(calls: Array<{ toolName: string; input: unknown }>): string {
  const rendered = calls.map((call) => {
    const args = parseToolInputObject(call.input)
    const pairs = Object.entries(args)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => `${key}=${formatPythonicValue(value)}`)
    return `${call.toolName}(${pairs.join(', ')})`
  })
  return `<|tool_call_start|>[${rendered.join(', ')}]<|tool_call_end|>`
}

/**
 * Strip a `.paramName...` suffix emitted through llama-server's permissive Pythonic
 * `tool-undeclared-ident` rule only when it matches a unique registered tool and declared property.
 */
export function normalizeToolCallName(rawName: string, tools?: LanguageModelV3FunctionTool[]): string {
  const name = rawName.trim()
  if (!name || !tools?.length) return name
  if (tools.some((tool) => tool.name === name)) return name

  const matches: string[] = []
  for (const tool of tools) {
    if (!name.startsWith(`${tool.name}.`)) continue
    const suffix = name.slice(tool.name.length + 1)
    if (!suffix) continue
    const properties = isPlainObject(tool.inputSchema) ? tool.inputSchema.properties : undefined
    if (!isPlainObject(properties)) continue
    const keys = Object.keys(properties)
    if (keys.length === 0) continue
    if (keys.some((key) => key.length > 0 && suffix.startsWith(key))) {
      matches.push(tool.name)
    }
  }
  return matches.length === 1 ? matches[0] : name
}

/**
 * Aggregate streamed SSE tool-call deltas while splitting slots if an upstream server
 * reuses the same index with a distinct non-empty call id.
 */
export function createToolCallAccumulator() {
  const entries: AccumulatedToolCall[] = []
  const activeByIndex = new Map<number, AccumulatedToolCall>()

  return {
    push(part: ToolCallChunk) {
      const index = typeof part.index === 'number' && Number.isInteger(part.index) ? part.index : entries.length
      const current = activeByIndex.get(index)
      const incomingId = part.id || undefined
      if (!current || (incomingId && current.id && incomingId !== current.id)) {
        const entry: AccumulatedToolCall = {
          index,
          seq: entries.length,
          id: incomingId,
          name: part.function?.name ?? '',
          args: part.function?.arguments ?? ''
        }
        entries.push(entry)
        activeByIndex.set(index, entry)
        return
      }
      if (incomingId && !current.id) current.id = incomingId
      current.name += part.function?.name ?? ''
      current.args += part.function?.arguments ?? ''
    },
    get size() {
      return entries.length
    },
    finalize(): AccumulatedToolCall[] {
      return [...entries].sort((a, b) => a.index - b.index || a.seq - b.seq)
    }
  }
}
