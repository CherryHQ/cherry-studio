import {
  AGENT_DELEGATE_TOOL_NAME,
  SESSION_CREATE_TOOL_NAME,
  SESSION_READ_TOOL_NAME,
  SESSION_SEARCH_TOOL_NAME,
  SESSION_SEND_TOOL_NAME
} from '@shared/ai/agentSessionDelivery'

import type { ToolResponseLike } from '../toolResponse'

export interface SessionCreateResult {
  ok: true
  sessionId: string
  agentId?: string
  requestId?: string
  originSessionId?: string
  delivery?: {
    status?: string
    sender?: { agentId?: string; sessionId?: string }
    receiver?: { agentId?: string }
    receiverSnapshot?: { agentName?: string }
  }
}

export interface SessionToolTarget {
  agentName?: string
  /** Which surface the session opens on: `agent` via sessionId, `assistant` via topicId. */
  conversationType: 'agent' | 'assistant'
  kind: 'create' | 'send' | 'search' | 'read'
  renderKey: string
  sessionId: string
  sessionName: string
}

/** session_search may return many matches; that many cards keep the reply readable. */
export const MAX_SESSION_SEARCH_RESULT_CARDS = 3

function isSessionCreateToolName(toolName: string | undefined): boolean {
  return (
    toolName === SESSION_CREATE_TOOL_NAME ||
    toolName === `mcp__cherry-tools__${SESSION_CREATE_TOOL_NAME}` ||
    toolName === AGENT_DELEGATE_TOOL_NAME ||
    toolName === `mcp__cherry-tools__${AGENT_DELEGATE_TOOL_NAME}`
  )
}

function isSessionSendToolName(toolName: string | undefined): boolean {
  return toolName === SESSION_SEND_TOOL_NAME || toolName === `mcp__cherry-tools__${SESSION_SEND_TOOL_NAME}`
}

function isSessionSearchToolName(toolName: string | undefined): boolean {
  return toolName === SESSION_SEARCH_TOOL_NAME || toolName === `mcp__cherry-tools__${SESSION_SEARCH_TOOL_NAME}`
}

function isSessionReadToolName(toolName: string | undefined): boolean {
  return toolName === SESSION_READ_TOOL_NAME || toolName === `mcp__cherry-tools__${SESSION_READ_TOOL_NAME}`
}

export function isCherrySessionToolResponse(toolResponse: ToolResponseLike): boolean {
  const { tool } = toolResponse

  const isSessionTool =
    isSessionCreateToolName(tool.name) ||
    isSessionSendToolName(tool.name) ||
    isSessionSearchToolName(tool.name) ||
    isSessionReadToolName(tool.name)

  if (!isSessionTool) return false

  return tool.type !== 'mcp' || ('serverId' in tool && tool.serverId === 'cherry-tools')
}

export interface SessionSendResult {
  ok: true
  status?: string
  delivery?: {
    receiver?: { agentId?: string; sessionId?: string }
    receiverSnapshot?: { agentName?: string; sessionName?: string }
  }
}

// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- This guard checks only the object container; each receipt reader validates the fields it consumes.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// oxlint-disable-next-line quality/no-unknown-parameters -- Tool responses arrive as direct objects, JSON strings or MCP text-content envelopes; decode text and require an object before receipt validation.
function parseJsonResult(value: unknown) {
  const text =
    isRecord(value) && Array.isArray(value.content)
      ? value.content
          .map((item) => (isRecord(item) && typeof item.text === 'string' ? item.text : ''))
          .filter(Boolean)
          .join('\n')
      : typeof value === 'string'
        ? value
        : undefined

  if (text === undefined) return isRecord(value) ? value : undefined

  try {
    const parsed: unknown = JSON.parse(text)

    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

// oxlint-disable-next-line quality/no-unknown-parameters -- session_create output comes from tool-response transport; validate success, session ID and nested delivery strings before creating a card.
export function parseSessionCreateResult(value: unknown): SessionCreateResult | undefined {
  const candidate = parseJsonResult(value)

  if (!candidate || candidate.ok !== true || typeof candidate.sessionId !== 'string') return undefined
  const delivery = isRecord(candidate.delivery) ? candidate.delivery : undefined
  const sender = delivery && isRecord(delivery.sender) ? delivery.sender : undefined
  const receiver = delivery && isRecord(delivery.receiver) ? delivery.receiver : undefined
  const receiverSnapshot = delivery && isRecord(delivery.receiverSnapshot) ? delivery.receiverSnapshot : undefined

  return {
    ok: true,
    sessionId: candidate.sessionId,
    agentId: typeof candidate.agentId === 'string' ? candidate.agentId : undefined,
    requestId: typeof candidate.requestId === 'string' ? candidate.requestId : undefined,
    originSessionId: typeof candidate.originSessionId === 'string' ? candidate.originSessionId : undefined,
    delivery: delivery
      ? {
          status: typeof delivery.status === 'string' ? delivery.status : undefined,
          sender: sender
            ? {
                agentId: typeof sender.agentId === 'string' ? sender.agentId : undefined,
                sessionId: typeof sender.sessionId === 'string' ? sender.sessionId : undefined
              }
            : undefined,
          receiver: receiver
            ? { agentId: typeof receiver.agentId === 'string' ? receiver.agentId : undefined }
            : undefined,
          receiverSnapshot: receiverSnapshot
            ? {
                agentName: typeof receiverSnapshot.agentName === 'string' ? receiverSnapshot.agentName : undefined
              }
            : undefined
        }
      : undefined
  }
}

/**
 * The card may only claim "this agent" when the tool result proves the new session stayed with the caller.
 * @param result Parsed session_create payload
 * @returns Target Agent name when the new session lives under a different Agent, else undefined
 */
export function getSessionCreateTargetAgentName(result: SessionCreateResult | undefined): string | undefined {
  const receiverId = result?.delivery?.receiver?.agentId ?? result?.agentId
  const senderId = result?.delivery?.sender?.agentId

  if (!receiverId || !senderId || receiverId === senderId) return undefined

  return result?.delivery?.receiverSnapshot?.agentName?.trim() || undefined
}

// oxlint-disable-next-line quality/no-unknown-parameters -- session_send output comes from tool-response transport; validate success and nested receiver/snapshot strings before creating a navigation target.
export function parseSessionSendResult(value: unknown): SessionSendResult | undefined {
  const candidate = parseJsonResult(value)

  if (!candidate || candidate.ok !== true) return undefined

  const delivery = isRecord(candidate.delivery) ? candidate.delivery : undefined
  const receiver = delivery && isRecord(delivery.receiver) ? delivery.receiver : undefined
  const receiverSnapshot = delivery && isRecord(delivery.receiverSnapshot) ? delivery.receiverSnapshot : undefined

  return {
    ok: true,
    status: typeof candidate.status === 'string' ? candidate.status : undefined,
    delivery: delivery
      ? {
          receiver: receiver
            ? {
                agentId: typeof receiver.agentId === 'string' ? receiver.agentId : undefined,
                sessionId: typeof receiver.sessionId === 'string' ? receiver.sessionId : undefined
              }
            : undefined,
          receiverSnapshot: receiverSnapshot
            ? {
                agentName: typeof receiverSnapshot.agentName === 'string' ? receiverSnapshot.agentName : undefined,
                sessionName: typeof receiverSnapshot.sessionName === 'string' ? receiverSnapshot.sessionName : undefined
              }
            : undefined
        }
      : undefined
  }
}

export interface SessionSearchResultSession {
  agentName?: string
  isCurrent: boolean
  sessionId: string
  sessionName: string
}

// oxlint-disable-next-line quality/no-unknown-parameters -- session_search output may be JSON or an MCP envelope; validate session entries and optional agent names before rendering openable cards.
export function parseSessionSearchResult(value: unknown): SessionSearchResultSession[] {
  const candidate = parseJsonResult(value)

  if (!candidate || !Array.isArray(candidate.sessions)) return []

  // oxlint-disable-next-line quality/no-unknown-parameters -- Search arrays can contain malformed entries; validate every field used by navigation before constructing a target.
  return candidate.sessions.flatMap((session: unknown): SessionSearchResultSession[] => {
    if (
      !isRecord(session) ||
      typeof session.sessionId !== 'string' ||
      session.isCurrent === true ||
      typeof session.sessionName !== 'string'
    ) {
      return []
    }

    return [
      {
        sessionId: session.sessionId,
        sessionName: session.sessionName,
        isCurrent: false,
        agentName: typeof session.agentName === 'string' ? session.agentName : undefined
      }
    ]
  })
}

export interface SessionReadResult {
  conversationType: 'agent' | 'assistant'
  sessionId: string
}

// oxlint-disable-next-line quality/no-unknown-parameters -- session_read output may be JSON or an MCP envelope; require a session ID and an addressable agent/topic source before navigation.
export function parseSessionReadResult(value: unknown): SessionReadResult | undefined {
  const candidate = parseJsonResult(value)

  if (!candidate || typeof candidate.sessionId !== 'string') return undefined

  // Temporary conversations are ephemeral and have no addressable surface to open.
  if (candidate.source !== 'agent' && candidate.source !== 'topic') return undefined

  return { conversationType: candidate.source === 'topic' ? 'assistant' : 'agent', sessionId: candidate.sessionId }
}

export function getSessionToolTargets(toolResponse: ToolResponseLike): SessionToolTarget[] {
  if (!isCherrySessionToolResponse(toolResponse)) return []
  const toolName = toolResponse.tool.name
  const args = toolResponse.arguments
  const input = isRecord(args) ? args : undefined
  const renderKey = toolResponse.toolCallId ?? toolResponse.id

  if (isSessionCreateToolName(toolName)) {
    const result = parseSessionCreateResult(toolResponse.response)

    if (!result) return []
    const title = typeof input?.title === 'string' ? input.title.trim() : ''

    return [
      {
        agentName: getSessionCreateTargetAgentName(result),
        conversationType: 'agent',
        kind: 'create',
        renderKey,
        sessionId: result.sessionId,
        sessionName: title
      }
    ]
  }

  if (isSessionSendToolName(toolName)) {
    const result = parseSessionSendResult(toolResponse.response)
    const sessionId = result?.delivery?.receiver?.sessionId

    if (!sessionId) return []

    return [
      {
        agentName: result.delivery?.receiverSnapshot?.agentName?.trim() || undefined,
        conversationType: 'agent',
        kind: 'send',
        renderKey,
        sessionId,
        sessionName: result.delivery?.receiverSnapshot?.sessionName?.trim() || ''
      }
    ]
  }

  if (isSessionSearchToolName(toolName)) {
    return parseSessionSearchResult(toolResponse.response)
      .slice(0, MAX_SESSION_SEARCH_RESULT_CARDS)
      .map((session) => ({
        agentName: session.agentName?.trim() || undefined,
        conversationType: 'agent' as const,
        kind: 'search' as const,
        renderKey: `${renderKey}:${session.sessionId}`,
        sessionId: session.sessionId,
        sessionName: session.sessionName.trim()
      }))
  }

  if (!isSessionReadToolName(toolName)) return []
  const result = parseSessionReadResult(toolResponse.response)

  if (!result) return []

  return [
    {
      conversationType: result.conversationType,
      kind: 'read',
      renderKey,
      sessionId: result.sessionId,
      sessionName: ''
    }
  ]
}
