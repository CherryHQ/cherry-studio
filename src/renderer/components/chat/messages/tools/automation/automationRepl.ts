import { CallToolResultSchema } from '@modelcontextprotocol/core'
import * as z from 'zod'

import type { ToolCallIdentity } from '../model/toolCallView'

export function getAutomationReplKind(
  identity: Pick<ToolCallIdentity, 'wireName' | 'displayName' | 'toolType' | 'mcp'>
): 'execute' | 'reset' | undefined {
  const name = identity.mcp?.toolName ?? identity.displayName
  if (
    name === 'automation_repl' ||
    name === 'mcp__automation__js' ||
    identity.wireName === 'automation_repl' ||
    identity.wireName === 'mcp__automation__js'
  ) {
    return 'execute'
  }
  if (
    name === 'automation_repl_reset' ||
    name === 'mcp__automation__reset' ||
    identity.wireName === 'automation_repl_reset' ||
    identity.wireName === 'mcp__automation__reset'
  ) {
    return 'reset'
  }
  if (identity.toolType === 'mcp' && identity.mcp?.serverId === 'automation') {
    if (name === 'js') return 'execute'
    if (name === 'reset') return 'reset'
  }
  return undefined
}

export function parseAutomationReplOutput(response: unknown): { text: string; isError: boolean } {
  const parsed = CallToolResultSchema.safeParse(Array.isArray(response) ? { content: response } : response)
  if (!parsed.success) return { text: typeof response === 'string' ? response : '', isError: false }
  const [only] = parsed.data.content
  // Failed results arrive as one text block holding the serialized tool result.
  if (parsed.data.isError && parsed.data.content.length === 1 && only.type === 'text') {
    const inner = parseAutomationReplOutput(parseJson(only.text))
    if (inner.text) return { text: inner.text, isError: true }
  }
  return {
    text: parsed.data.content
      .flatMap((part) =>
        part.type === 'text' &&
        !(part.annotations?.audience?.includes('assistant') && !part.annotations.audience.includes('user'))
          ? [part.text]
          : []
      )
      .join('\n'),
    isError: parsed.data.isError === true
  }
}

export function formatAutomationReplOutput(text: string): string {
  try {
    const value: unknown = JSON.parse(text.startsWith('Error: ') ? text.slice(7) : text)
    if (
      text.startsWith('Error: ') &&
      value &&
      typeof value === 'object' &&
      'message' in value &&
      typeof value.message === 'string'
    ) {
      return value.message
    }
    if (value && typeof value === 'object' && 'data' in value && 'text' in value) {
      const data = value.data
      if (data && typeof data === 'object' && 'snapshot' in data && typeof data.snapshot === 'string') {
        return data.snapshot
      }
      if (data && typeof data === 'object' && 'content' in data && typeof data.content === 'string') {
        return data.content
      }
      return JSON.stringify(data, null, 2) ?? text
    }
    return JSON.stringify(value, null, 2)
  } catch {
    return text
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const cellContextSchema = z.object({ cell: z.uuid() })

export function getAutomationCell(response: unknown): string | undefined {
  if (typeof response === 'string') {
    const footer = response.trimEnd().split('\n').at(-1)
    if (!footer?.startsWith('REPL_CONTEXT ')) return undefined
    const context = cellContextSchema.safeParse(parseJson(footer.slice('REPL_CONTEXT '.length)))
    return context.success ? context.data.cell : undefined
  }
  const parsed = CallToolResultSchema.safeParse(Array.isArray(response) ? { content: response } : response)
  if (!parsed.success) return undefined
  const structured = z.object({ replContext: cellContextSchema }).safeParse(parsed.data.structuredContent)
  if (structured.success) return structured.data.replContext.cell
  const [only] = parsed.data.content
  if (parsed.data.isError && parsed.data.content.length === 1 && only.type === 'text') {
    const cell = getAutomationCell(parseJson(only.text))
    if (cell) return cell
  }
  const last = parsed.data.content.at(-1)
  return last?.type === 'text' ? getAutomationCell(last.text) : undefined
}
