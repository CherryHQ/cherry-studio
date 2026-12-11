import * as z from 'zod'

export const ExternalContentPartDataSchema = z.object({
  content: z.unknown(),
  reasoning: z.boolean(),
  messageId: z.string().optional(),
  parentToolCallId: z.string().optional()
})
export type ExternalContentPartData = z.infer<typeof ExternalContentPartDataSchema>

export const AgentSessionMessagePartDataSchema = z.object({
  messageId: z.string(),
  senderSessionId: z.string().optional(),
  senderTitle: z.string().optional(),
  recipientSessionId: z.string().optional(),
  recipientTitle: z.string().optional(),
  content: z.array(z.unknown()),
  parentToolCallId: z.string().optional()
})
export type AgentSessionMessagePartData = z.infer<typeof AgentSessionMessagePartDataSchema>

/** @deprecated Read-only legacy alias of `AgentSessionMessagePartDataSchema`. */
export const LocalAcpSessionMessageSchema = AgentSessionMessagePartDataSchema
/** @deprecated Read-only legacy alias of `AgentSessionMessagePartData`. */
export type LocalAcpSessionMessage = AgentSessionMessagePartData

export const EXTERNAL_CONTENT_PART_TYPES = ['data-external-content', 'data-acp-content'] as const
export type ExternalContentPartType = (typeof EXTERNAL_CONTENT_PART_TYPES)[number]

export const AGENT_SESSION_MESSAGE_PART_TYPES = ['data-agent-session-message', 'data-acp-session-message'] as const
export type AgentSessionMessagePartType = (typeof AGENT_SESSION_MESSAGE_PART_TYPES)[number]

export function isExternalContentPartType(type: string): type is ExternalContentPartType {
  return type === 'data-external-content' || type === 'data-acp-content'
}

export function isAgentSessionMessagePartType(type: string): type is AgentSessionMessagePartType {
  return type === 'data-agent-session-message' || type === 'data-acp-session-message'
}

export function readExternalContentPart(part: { type: string; data?: unknown }): ExternalContentPartData | undefined {
  if (!isExternalContentPartType(part.type)) return undefined
  switch (part.type) {
    case 'data-external-content':
    case 'data-acp-content': {
      const parsed = ExternalContentPartDataSchema.safeParse(part.data)
      return parsed.success ? parsed.data : undefined
    }
    default: {
      const exhaustive: never = part.type
      return exhaustive
    }
  }
}

export function coalesceExternalContentBlocks(blocks: readonly unknown[]): unknown[] {
  const merged: unknown[] = []
  for (const block of blocks) {
    const previous = merged.at(-1)
    if (
      previous &&
      typeof previous === 'object' &&
      'type' in previous &&
      previous.type === 'text' &&
      'text' in previous &&
      typeof previous.text === 'string' &&
      block &&
      typeof block === 'object' &&
      'type' in block &&
      block.type === 'text' &&
      'text' in block &&
      typeof block.text === 'string'
    ) {
      merged[merged.length - 1] = { ...previous, text: previous.text + block.text }
      continue
    }
    merged.push(block)
  }
  return merged
}

export function readAgentSessionMessagePart(part: {
  type: string
  data?: unknown
}): AgentSessionMessagePartData | undefined {
  if (!isAgentSessionMessagePartType(part.type)) return undefined
  switch (part.type) {
    case 'data-agent-session-message':
    case 'data-acp-session-message': {
      const parsed = AgentSessionMessagePartDataSchema.safeParse(part.data)
      return parsed.success ? parsed.data : undefined
    }
    default: {
      const exhaustive: never = part.type
      return exhaustive
    }
  }
}
