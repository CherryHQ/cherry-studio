import type { McpTaskStatus } from '@cherrystudio/protocol/domain/mcp'

export interface DetachedMcpTaskRef {
  taskId: string
  serverName: string
  toolName: string
  status: McpTaskStatus
  statusMessage: string | null
}

const VALID_STATUSES = new Set<McpTaskStatus>(['working', 'input_required', 'completed', 'failed', 'cancelled'])

function extractTaskObj(candidate: unknown): DetachedMcpTaskRef | null {
  if (!candidate || typeof candidate !== 'object') return null
  const envelope = 'mcpTask' in candidate ? (candidate as { mcpTask?: unknown }).mcpTask : candidate
  if (!envelope || typeof envelope !== 'object') return null
  const obj = envelope as Record<string, unknown>
  if (obj.detached !== true || typeof obj.taskId !== 'string' || !obj.taskId) return null
  const status =
    typeof obj.status === 'string' && VALID_STATUSES.has(obj.status as McpTaskStatus)
      ? (obj.status as McpTaskStatus)
      : 'working'
  return {
    taskId: obj.taskId,
    serverName: typeof obj.serverName === 'string' ? obj.serverName : '',
    toolName: typeof obj.toolName === 'string' ? obj.toolName : '',
    status,
    statusMessage: typeof obj.statusMessage === 'string' ? obj.statusMessage : null
  }
}

function tryParseJsonText(text: unknown): DetachedMcpTaskRef | null {
  if (typeof text !== 'string' || !text.includes('mcpTask')) return null
  try {
    return extractTaskObj(JSON.parse(text))
  } catch {
    return null
  }
}

/** Detect a detached SEP-2663 MCP task payload from a tool call output across raw or unwrapped shapes. */
export function parseDetachedMcpTask(response: unknown): DetachedMcpTaskRef | null {
  if (!response) return null
  if (typeof response === 'string') return tryParseJsonText(response)

  if (Array.isArray(response)) {
    for (const part of response) {
      if (part && typeof part === 'object' && 'type' in part && (part as { type?: unknown }).type === 'text') {
        const parsed = tryParseJsonText((part as { text?: unknown }).text)
        if (parsed) return parsed
      }
    }
    return null
  }

  if (typeof response === 'object') {
    const direct = extractTaskObj(response)
    if (direct) return direct
    const content = (response as { content?: unknown }).content
    if (Array.isArray(content)) return parseDetachedMcpTask(content)
  }

  return null
}
