import * as z from 'zod'

import type {
  AcpHarnessAdapter,
  AcpSessionNotification,
  AcpSessionUpdate,
  AcpSubagentState
} from '@cherrystudio/agent-runtime-acp/v1'

type AcpRequester = Parameters<NonNullable<AcpHarnessAdapter['bind']>>[0]['agent']

type EmitUpdate = (notification: AcpSessionNotification) => void

interface GrokSubagentRecord {
  childSessionId: string
  subagentId: string
  parentSessionId: string
  parentToolCallId?: string
  title: string
  description?: string
  contextWindowTokens?: number
  linkedParent: boolean
  promptSent: boolean
  hasAssistantText: boolean
  finished: boolean
}

interface GrokParentToolEntry {
  toolCallId: string
  description?: string
  subagentType?: string
  prompt?: string
  linkedChildId?: string
}

const subagentSpawnedUpdate = z.looseObject({
  sessionUpdate: z.literal('subagent_spawned'),
  subagent_id: z.string().nullish(),
  parent_session_id: z.string().nullish(),
  child_session_id: z.string().nullish(),
  subagent_type: z.string().nullish(),
  description: z.string().nullish(),
  model: z.string().nullish()
})

const subagentProgressUpdate = z.looseObject({
  sessionUpdate: z.literal('subagent_progress'),
  subagent_id: z.string().nullish(),
  child_session_id: z.string().nullish(),
  context_window_tokens: z.number().nullish(),
  tokens_used: z.number().nullish()
})

const subagentFinishedUpdate = z.looseObject({
  sessionUpdate: z.literal('subagent_finished'),
  subagent_id: z.string().nullish(),
  child_session_id: z.string().nullish(),
  status: z.string().nullish(),
  tokens_used: z.number().nullish(),
  output: z.string().nullish()
})

const cancelSubagentResponse = z.union([
  z.object({ result: z.object({ cancelled: z.boolean() }) }).transform(({ result }) => result.cancelled),
  z.object({ cancelled: z.boolean() }).transform(({ cancelled }) => cancelled)
])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
}

function isGrokSubagentTool(
  update: Extract<AcpSessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>
): boolean {
  const meta = isPlainRecord(update._meta) ? update._meta['x.ai/tool'] : undefined
  if (isPlainRecord(meta) && (meta.name === 'spawn_subagent' || meta.kind === 'task')) return true
  return isPlainRecord(update.rawInput) && update.rawInput.variant === 'Task'
}

function mapGrokStopReason(
  status: string | null | undefined
): Extract<NonNullable<AcpSubagentState['state']>, { state: 'idle' }>['stopReason'] {
  switch (status?.trim().toLowerCase()) {
    case 'cancelled':
    case 'canceled':
    case 'stopped':
      return 'cancelled'
    case 'failed':
    case 'error':
      return 'refusal'
    default:
      return 'end_turn'
  }
}

function isRpcMethodNotFound(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === -32601
}

/**
 * Translates Grok Build 2.x `_x.ai/session_notification` subagent events, child `session/update`
 * streams, and `_x.ai/subagent/cancel` into standard Cherry Studio ACP subagent notifications.
 */
export class GrokSubagentBridge {
  private readonly subagents = new Map<string, GrokSubagentRecord>()
  private readonly parentTools = new Map<string, GrokParentToolEntry[]>()
  private emitUpdate?: EmitUpdate
  private messageSeq = 0

  attachEmitter(emitUpdate: EmitUpdate): void {
    this.emitUpdate = emitUpdate
  }

  handleNotification(sessionId: string, update: Record<string, unknown>, meta?: Record<string, unknown>): void {
    if (meta?.isReplay === true) return
    const kind = update.sessionUpdate
    if (kind === 'subagent_spawned') {
      const parsed = subagentSpawnedUpdate.safeParse(update)
      if (!parsed.success) return
      const childSessionId = nonEmptyString(parsed.data.child_session_id) ?? nonEmptyString(parsed.data.subagent_id)
      if (!childSessionId) return
      const subagentId = nonEmptyString(parsed.data.subagent_id) ?? childSessionId
      const parentSessionId = nonEmptyString(parsed.data.parent_session_id) ?? sessionId
      const rawDescription = nonEmptyString(parsed.data.description)
      const subagentType = nonEmptyString(parsed.data.subagent_type)
      const title = rawDescription ?? subagentType ?? 'Subagent'
      const modelName = nonEmptyString(meta?.['x.ai/subagentModelName']) ?? nonEmptyString(parsed.data.model)
      const descriptionParts = [subagentType && subagentType !== title ? subagentType : undefined, modelName].filter(
        (part): part is string => Boolean(part)
      )
      const description = descriptionParts.length ? descriptionParts.join(' · ') : undefined

      const existing = this.subagents.get(childSessionId)
      const record: GrokSubagentRecord = existing ?? {
        childSessionId,
        subagentId,
        parentSessionId,
        title,
        ...(description && { description }),
        linkedParent: false,
        promptSent: false,
        hasAssistantText: false,
        finished: false
      }
      record.subagentId = subagentId
      record.parentSessionId = parentSessionId
      record.title = title
      record.description = description
      this.subagents.set(childSessionId, record)

      this.emitUpdate?.({
        sessionId: parentSessionId,
        update: {
          sessionUpdate: 'subagent_update',
          sessionId: childSessionId,
          title,
          ...(description && { description }),
          state: { state: 'running' },
          capabilities: { cancel: {} }
        }
      })

      this.tryFallbackLink(record, rawDescription, subagentType)
      return
    }

    if (kind === 'subagent_progress') {
      const parsed = subagentProgressUpdate.safeParse(update)
      if (!parsed.success) return
      const childSessionId = nonEmptyString(parsed.data.child_session_id) ?? nonEmptyString(parsed.data.subagent_id)
      if (!childSessionId) return
      const record = this.subagents.get(childSessionId)
      const contextWindowTokens = nonNegativeInt(parsed.data.context_window_tokens)
      if (record && contextWindowTokens !== undefined && contextWindowTokens > 0) {
        record.contextWindowTokens = contextWindowTokens
      }
      const tokensUsed = nonNegativeInt(parsed.data.tokens_used)
      if (tokensUsed !== undefined) {
        this.emitUpdate?.({
          sessionId: childSessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: tokensUsed,
            size: contextWindowTokens ?? record?.contextWindowTokens ?? 0
          }
        })
      }
      return
    }

    if (kind === 'subagent_finished') {
      const parsed = subagentFinishedUpdate.safeParse(update)
      if (!parsed.success) return
      const childSessionId = nonEmptyString(parsed.data.child_session_id) ?? nonEmptyString(parsed.data.subagent_id)
      if (!childSessionId) return
      const record = this.subagents.get(childSessionId) ?? {
        childSessionId,
        subagentId: nonEmptyString(parsed.data.subagent_id) ?? childSessionId,
        parentSessionId: sessionId,
        title: 'Subagent',
        linkedParent: false,
        promptSent: false,
        hasAssistantText: false,
        finished: false
      }
      this.subagents.set(childSessionId, record)

      const tokensUsed = nonNegativeInt(parsed.data.tokens_used)
      if (tokensUsed !== undefined && tokensUsed > 0) {
        this.emitUpdate?.({
          sessionId: childSessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: tokensUsed,
            size: record.contextWindowTokens ?? 0
          }
        })
      }

      const fallbackOutput = nonEmptyString(parsed.data.output)
      if (!record.hasAssistantText && fallbackOutput) {
        record.hasAssistantText = true
        this.emitUpdate?.({
          sessionId: childSessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: fallbackOutput }
          }
        })
      }

      record.finished = true
      this.emitUpdate?.({
        sessionId: record.parentSessionId,
        update: {
          sessionUpdate: 'subagent_update',
          sessionId: childSessionId,
          title: record.title,
          ...(record.description && { description: record.description }),
          state: { state: 'idle', stopReason: mapGrokStopReason(parsed.data.status) }
        }
      })
    }
  }

  observeUpdate(update: AcpSessionUpdate, sessionId: string): void {
    const child = this.subagents.get(sessionId)
    if (child) {
      if (update.sessionUpdate === 'agent_message_chunk') {
        child.hasAssistantText = true
      } else if (update.sessionUpdate === 'user_message_chunk') {
        const taskCallId = isPlainRecord(update._meta) ? nonEmptyString(update._meta.taskCallId) : undefined
        if (taskCallId && (!child.linkedParent || child.parentToolCallId !== taskCallId)) {
          this.linkParentTool(child, taskCallId)
        }
        if (!child.promptSent && update.content.type === 'text') {
          const text = nonEmptyString(update.content.text)
          if (text) this.emitPromptMessage(child, text)
        }
      }
    }

    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      if (!isGrokSubagentTool(update)) return
      const entries = this.parentTools.get(sessionId) ?? []
      let entry = entries.find((item) => item.toolCallId === update.toolCallId)
      if (!entry) {
        entry = { toolCallId: update.toolCallId }
        entries.push(entry)
        this.parentTools.set(sessionId, entries)
      }
      if (isPlainRecord(update.rawInput)) {
        entry.description = nonEmptyString(update.rawInput.description) ?? entry.description
        entry.subagentType = nonEmptyString(update.rawInput.subagent_type) ?? entry.subagentType
        entry.prompt = nonEmptyString(update.rawInput.prompt) ?? entry.prompt
      }
      const rawOutputSubagentId = isPlainRecord(update.rawOutput)
        ? nonEmptyString(update.rawOutput.subagent_id)
        : undefined
      if (rawOutputSubagentId) {
        const matched = this.findBySubagentId(rawOutputSubagentId)
        if (matched && (!matched.linkedParent || matched.parentToolCallId !== update.toolCallId)) {
          this.linkParentTool(matched, update.toolCallId)
        }
      }
    }
  }

  async cancelSubagent(agent: Pick<AcpRequester, 'request'>, childSessionId: string): Promise<boolean> {
    const subagentId = this.subagents.get(childSessionId)?.subagentId ?? childSessionId
    try {
      const response = await agent.request('_x.ai/subagent/cancel', { subagentId })
      const parsed = cancelSubagentResponse.safeParse(response)
      return parsed.success ? parsed.data : false
    } catch (error) {
      if (isRpcMethodNotFound(error)) return false
      throw error
    }
  }

  clearSession(rootSessionId: string): void {
    const scopeIds = new Set([rootSessionId])
    let expanded = true
    while (expanded) {
      expanded = false
      for (const record of this.subagents.values()) {
        if (scopeIds.has(record.parentSessionId) && !scopeIds.has(record.childSessionId)) {
          scopeIds.add(record.childSessionId)
          expanded = true
        }
      }
    }
    for (const id of scopeIds) {
      this.parentTools.delete(id)
      this.subagents.delete(id)
    }
  }

  private findBySubagentId(subagentId: string): GrokSubagentRecord | undefined {
    const direct = this.subagents.get(subagentId)
    if (direct) return direct
    for (const record of this.subagents.values()) {
      if (record.subagentId === subagentId) return record
    }
    return undefined
  }

  private tryFallbackLink(
    record: GrokSubagentRecord,
    rawDescription: string | undefined,
    subagentType: string | undefined
  ): void {
    if (record.linkedParent) return
    const unlinked = (this.parentTools.get(record.parentSessionId) ?? []).filter((entry) => !entry.linkedChildId)
    if (unlinked.length === 0) return

    let match: GrokParentToolEntry | undefined
    if (unlinked.length === 1) {
      match = unlinked[0]
    } else {
      const candidates = unlinked.filter(
        (entry) =>
          rawDescription &&
          entry.description === rawDescription &&
          (!subagentType || !entry.subagentType || entry.subagentType === subagentType)
      )
      if (candidates.length === 1) match = candidates[0]
    }
    if (!match) return

    this.linkParentTool(record, match.toolCallId)
    if (!record.promptSent && match.prompt) this.emitPromptMessage(record, match.prompt)
  }

  private linkParentTool(record: GrokSubagentRecord, toolCallId: string): void {
    if (record.linkedParent && record.parentToolCallId === toolCallId) return
    record.parentToolCallId = toolCallId
    record.linkedParent = true
    const entries = this.parentTools.get(record.parentSessionId)
    const entry = entries?.find((item) => item.toolCallId === toolCallId)
    if (entry) entry.linkedChildId = record.childSessionId
    this.emitUpdate?.({
      sessionId: record.parentSessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId,
        content: [{ type: 'session', sessionId: record.childSessionId }]
      }
    })
  }

  private emitPromptMessage(record: GrokSubagentRecord, text: string): void {
    const trimmed = text.trim()
    if (!trimmed || record.promptSent) return
    record.promptSent = true
    this.emitUpdate?.({
      sessionId: record.parentSessionId,
      update: {
        sessionUpdate: 'session_message',
        messageId: `grok-subagent-prompt:${record.childSessionId}:${++this.messageSeq}`,
        senderSessionId: record.parentSessionId,
        recipientSessionId: record.childSessionId,
        content: [{ type: 'text', text: trimmed }]
      }
    })
  }
}
