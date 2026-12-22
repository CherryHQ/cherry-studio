import {
  AGENT_DELEGATE_TOOL_NAME,
  SESSION_CREATE_TOOL_NAME,
  SESSION_READ_TOOL_NAME,
  SESSION_SEARCH_TOOL_NAME,
  SESSION_SEND_TOOL_NAME
} from '@shared/ai/agentSessionDelivery'
import {
  CHERRY_MCP_SERVER,
  LEGACY_CHERRY_MCP_SERVER,
  matchesCherryServer,
  stripCherryBuiltinPrefixes
} from '@shared/ai/tools/cherryToolIdentity'

import { projectToolCall } from '../model/projectToolCall'
import { getToolCallRawOutput, type ToolCallView } from '../model/toolCallView'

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
  deliveryStatus?: string
  outcome?: SessionSendResult['outcome']
  renderKey: string
  sessionId: string
  sessionName: string
}

/** session_search may return many matches; that many cards keep the reply readable. */
export const MAX_SESSION_SEARCH_RESULT_CARDS = 3

function isSessionCreateToolName(toolName: string | undefined): boolean {
  if (!toolName) return false
  const stripped = stripCherryBuiltinPrefixes(toolName)
  return stripped === SESSION_CREATE_TOOL_NAME || stripped === AGENT_DELEGATE_TOOL_NAME
}

function isSessionSendToolName(toolName: string | undefined): boolean {
  return toolName !== undefined && stripCherryBuiltinPrefixes(toolName) === SESSION_SEND_TOOL_NAME
}

function isSessionSearchToolName(toolName: string | undefined): boolean {
  return toolName !== undefined && stripCherryBuiltinPrefixes(toolName) === SESSION_SEARCH_TOOL_NAME
}

function isSessionReadToolName(toolName: string | undefined): boolean {
  return toolName !== undefined && stripCherryBuiltinPrefixes(toolName) === SESSION_READ_TOOL_NAME
}

export function isCherrySessionToolResponse(view: ToolCallView): boolean {
  const { wireName, mcp } = view.identity
  const isSessionTool =
    isSessionCreateToolName(wireName) ||
    isSessionSendToolName(wireName) ||
    isSessionSearchToolName(wireName) ||
    isSessionReadToolName(wireName)
  if (!isSessionTool) return false
  return (
    mcp === undefined ||
    matchesCherryServer(mcp.serverId, CHERRY_MCP_SERVER.WORKSPACE, [LEGACY_CHERRY_MCP_SERVER.CHERRY_TOOLS])
  )
}

export function hasSessionHeaderTarget(view: ToolCallView): boolean {
  const name = stripCherryBuiltinPrefixes(view.identity.wireName)
  return name === SESSION_CREATE_TOOL_NAME || name === SESSION_SEND_TOOL_NAME
}

export function isCherrySessionPart(part: Parameters<typeof projectToolCall>[0]): boolean {
  const view = projectToolCall(part)
  return view !== null && isCherrySessionToolResponse(view)
}

export interface SessionSendResult {
  senderLabel?: string
  outcome?: 'failed' | 'interrupted' | 'success'
  ok: true
  status?: string
  requestId?: string
  originSessionId?: string
  delivery?: {
    sender?: { agentId?: string; sessionId?: string }
    receiver?: { agentId?: string; sessionId?: string }
    receiverSnapshot?: { agentName?: string; sessionName?: string }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseJsonResult(value: unknown): unknown {
  if (isRecord(value) && Array.isArray(value.content)) {
    const text = value.content
      .map((item) => (isRecord(item) && typeof item.text === 'string' ? item.text : ''))
      .filter(Boolean)
      .join('\n')
    try {
      return JSON.parse(text)
    } catch {
      return undefined
    }
  }
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

export function parseSessionCreateResult(value: unknown): SessionCreateResult | undefined {
  const candidate = parseJsonResult(value)
  if (!isRecord(candidate) || candidate.ok !== true || typeof candidate.sessionId !== 'string') return undefined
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

export function parseSessionSendResult(value: unknown): SessionSendResult | undefined {
  const candidate = parseJsonResult(value)
  if (!isRecord(candidate) || candidate.ok !== true) return undefined

  const delivery = isRecord(candidate.delivery) ? candidate.delivery : undefined
  const sender = delivery && isRecord(delivery.sender) ? delivery.sender : undefined
  const senderSnapshot = delivery && isRecord(delivery.senderSnapshot) ? delivery.senderSnapshot : undefined
  const receiver = delivery && isRecord(delivery.receiver) ? delivery.receiver : undefined
  const receiverSnapshot = delivery && isRecord(delivery.receiverSnapshot) ? delivery.receiverSnapshot : undefined

  const outcome = delivery?.outcome
  return {
    ok: true,
    status:
      typeof delivery?.status === 'string'
        ? delivery.status
        : typeof candidate.status === 'string'
          ? candidate.status
          : undefined,
    outcome: outcome === 'success' || outcome === 'failed' || outcome === 'interrupted' ? outcome : undefined,
    senderLabel:
      [senderSnapshot?.agentName, senderSnapshot?.sessionName]
        .filter((name): name is string => typeof name === 'string' && !!name.trim())
        .join(' / ') || undefined,
    requestId: typeof candidate.requestId === 'string' ? candidate.requestId : undefined,
    originSessionId:
      typeof candidate.originSessionId === 'string'
        ? candidate.originSessionId
        : typeof sender?.sessionId === 'string'
          ? sender.sessionId
          : undefined,
    delivery: delivery
      ? {
          sender: sender
            ? {
                agentId: typeof sender.agentId === 'string' ? sender.agentId : undefined,
                sessionId: typeof sender.sessionId === 'string' ? sender.sessionId : undefined
              }
            : undefined,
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

export function parseSessionSearchResult(value: unknown): SessionSearchResultSession[] {
  const candidate = parseJsonResult(value)
  if (!isRecord(candidate) || !Array.isArray(candidate.sessions)) return []

  return candidate.sessions.filter(
    (session): session is SessionSearchResultSession =>
      isRecord(session) &&
      typeof session.sessionId === 'string' &&
      session.isCurrent !== true &&
      typeof session.sessionName === 'string'
  )
}

export interface SessionReadResult {
  conversationType: 'agent' | 'assistant'
  sessionId: string
}

export function parseSessionReadResult(value: unknown): SessionReadResult | undefined {
  const candidate = parseJsonResult(value)
  if (!isRecord(candidate) || typeof candidate.sessionId !== 'string') return undefined
  // Temporary conversations are ephemeral and have no addressable surface to open.
  if (candidate.source !== 'agent' && candidate.source !== 'topic') return undefined
  return { conversationType: candidate.source === 'topic' ? 'assistant' : 'agent', sessionId: candidate.sessionId }
}

export function getSessionToolTargets(view: ToolCallView): SessionToolTarget[] {
  if (!isCherrySessionToolResponse(view)) return []
  const toolName = view.identity.wireName
  const args = view.input
  const input = isRecord(args) ? args : undefined
  const renderKey = view.identity.toolCallId || view.id
  const rawOutput = getToolCallRawOutput(view)

  if (isSessionCreateToolName(toolName)) {
    const result = parseSessionCreateResult(rawOutput)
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
    const result = parseSessionSendResult(rawOutput)
    const sessionId = result?.delivery?.receiver?.sessionId
    if (!sessionId) return []
    return [
      {
        agentName: result.delivery?.receiverSnapshot?.agentName?.trim() || undefined,
        conversationType: 'agent',
        kind: 'send',
        deliveryStatus: result.status,
        outcome: result.outcome,
        renderKey,
        sessionId,
        sessionName: result.delivery?.receiverSnapshot?.sessionName?.trim() || ''
      }
    ]
  }

  if (isSessionSearchToolName(toolName)) {
    return parseSessionSearchResult(rawOutput)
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
  const result = parseSessionReadResult(rawOutput)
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
