import type { CherryIpState } from './presets'

export type CherryIpMessageStatus = 'pending' | 'paused' | 'success' | 'error' | (string & {})

export interface CherryIpMessagePartLike {
  type?: string
  state?: string
  toolName?: string
  text?: string
  data?: unknown
}

const SEARCH_TOOL_PATTERN = /search|retriev|knowledge|fetch|browse|grep|glob|read|lookup|web|memory|find|list/i

/**
 * Platform-independent mapping from a message's live status, activity state,
 * and streaming parts to the corresponding Cherry IP animation state.
 */
export function deriveCherryIpStateFromMessage(
  status: CherryIpMessageStatus | undefined,
  parts: readonly CherryIpMessagePartLike[] | undefined,
  justCompleted = false,
  isProcessing = false
): CherryIpState {
  const list = parts ?? []
  const isLive = isProcessing || status === 'pending'

  if (!isLive) {
    if (status === 'error') return 'error'
    if (status === 'paused') return 'paused'
    if (status === 'success') return justCompleted ? 'success' : 'idle'
    return 'idle'
  }

  // Any tool awaiting user confirmation or user question puts the avatar in paused state.
  for (let i = list.length - 1; i >= 0; i--) {
    const part = list[i]
    const type = typeof part.type === 'string' ? part.type : ''
    if (part.state === 'approval-requested') return 'paused'
    if (type === 'data-permission-request' || type === 'data-ask-user-question') {
      const data = typeof part.data === 'object' && part.data !== null ? (part.data as { status?: unknown }) : undefined
      if (!data?.status || data.status === 'pending') return 'paused'
    }
  }

  // Inspect the most recent meaningful part to distinguish thinking / searching / running.
  for (let i = list.length - 1; i >= 0; i--) {
    const part = list[i]
    const type = typeof part.type === 'string' ? part.type : ''

    if (type === 'data-error') return 'error'
    if (type === 'reasoning') {
      return part.state === 'done' ? 'running' : 'thinking'
    }
    if (type === 'data-websearch' || type === 'data-knowledge' || type === 'data-citation') {
      return 'searching'
    }
    if (type.startsWith('tool-') || type === 'dynamic-tool') {
      const toolName = typeof part.toolName === 'string' ? part.toolName : type.startsWith('tool-') ? type.slice(5) : ''
      if (part.state === 'output-error') return 'error'
      if (SEARCH_TOOL_PATTERN.test(toolName)) return 'searching'
      return 'running'
    }
    if (type === 'text') {
      const text = typeof part.text === 'string' ? part.text : ''
      return text.trim().length > 0 ? 'running' : 'thinking'
    }
  }

  return 'thinking'
}
