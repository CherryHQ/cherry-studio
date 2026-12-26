import { randomUUID } from 'node:crypto'

import * as z from 'zod'

import {
  runtimeId,
  type InputId,
  type RuntimeMessage,
  type Thread,
  type ThreadFeed,
  type InputState
} from '@cherrystudio/agent-runtime'

const user = z.object({
  role: z.literal('user'),
  content: z.union([z.string(), z.array(z.looseObject({ type: z.string() }))])
})
const assistant = z.object({
  role: z.literal('assistant'),
  stopReason: z.string(),
  errorMessage: z.string().optional(),
  content: z.array(z.looseObject({ type: z.string() }))
})
const delta = z.object({ type: z.string(), delta: z.string(), contentIndex: z.number().int().nonnegative() })

export function createTurn(feed: ThreadFeed, thread: Thread, inputId: InputId) {
  const tools = new Map<string, { id: string; part: number }>()
  const streamingParts = new Map<number, number>()
  let messageId: string | undefined
  let last: z.infer<typeof assistant> | undefined

  function project(
    record: Record<string, unknown>
  ): { outcome: NonNullable<InputState['outcome']>; error?: string } | undefined {
    if (record.type === 'tool_execution_end' && typeof record.toolCallId === 'string') {
      const target = tools.get(record.toolCallId)
      if (!target) return
      tools.delete(record.toolCallId)
      const { id, part } = target
      const before = feed.part(id, part)
      if (before?.type !== 'dynamic-tool') return
      const common = {
        type: 'dynamic-tool' as const,
        toolCallId: before.toolCallId,
        toolName: before.toolName,
        input: before.input
      }
      const result = record.result
      feed.publishPart({
        type: 'message.tool-output',
        ref: { session: thread, id: runtimeId(id) },
        part,
        tool: record.isError
          ? { ...common, state: 'output-error', errorText: JSON.stringify(result) ?? 'Pi tool failed' }
          : { ...common, state: 'output-available', output: result }
      })
    }
    if (record.type === 'message_update') {
      const parsed = delta.safeParse(record.assistantMessageEvent)
      if (!parsed.success) return
      const { type, delta: text, contentIndex } = parsed.data
      if (type !== 'text_delta' && type !== 'thinking_delta') return
      const part = streamingParts.get(contentIndex) ?? streamingParts.size
      streamingParts.set(contentIndex, part)
      if (!messageId) {
        messageId = randomUUID()
        feed.publish({
          type: 'message.reconcile',
          message: {
            id: messageId,
            role: 'assistant',
            parts: [],
            metadata: { inputId, completeness: 'partial' }
          }
        })
      }
      const ref = { session: thread, id: runtimeId<'item'>(messageId) }
      if (!feed.hasStreamingText(messageId, part))
        feed.publishPart({ type: 'message.text-open', ref, part, kind: type === 'text_delta' ? 'text' : 'reasoning' })
      feed.publishPart({ type: 'message.text-append', ref, part, text })
    }
    if (record.type === 'message_end') {
      const prompt = user.safeParse(record.message)
      if (prompt.success) {
        const { content } = prompt.data
        const parts: RuntimeMessage['parts'] =
          typeof content === 'string'
            ? [{ type: 'text', text: content }]
            : content.flatMap<RuntimeMessage['parts'][number]>((block) => {
                if (block.type === 'text' && typeof block.text === 'string') return [{ type: 'text', text: block.text }]
                if (block.type === 'image' && typeof block.mimeType === 'string' && typeof block.data === 'string')
                  return [
                    { type: 'file', mediaType: block.mimeType, url: 'data:' + block.mimeType + ';base64,' + block.data }
                  ]
                return []
              })
        feed.publish({
          type: 'message.reconcile',
          message: { id: randomUUID(), role: 'user', parts, metadata: { inputId, completeness: 'complete' } }
        })
        return
      }
      const parsed = assistant.safeParse(record.message)
      if (!parsed.success) return
      last = parsed.data
      const id = messageId ?? randomUUID()
      const parts: RuntimeMessage['parts'] = []
      for (const block of last.content) {
        if (block.type === 'text' && typeof block.text === 'string')
          parts.push({ type: 'text', text: block.text, state: 'done' })
        if (block.type === 'thinking' && typeof block.thinking === 'string')
          parts.push({ type: 'reasoning', text: block.thinking, state: 'done' })
        if (block.type === 'toolCall' && typeof block.id === 'string' && typeof block.name === 'string') {
          tools.set(block.id, { id, part: parts.length })
          parts.push({
            type: 'dynamic-tool',
            toolCallId: block.id,
            toolName: block.name,
            state: 'input-available',
            input: block.arguments
          })
        }
      }
      feed.publish({
        type: 'message.reconcile',
        message: {
          id,
          role: 'assistant',
          parts,
          metadata: { inputId, completeness: last.stopReason === 'stop' ? 'complete' : 'partial' }
        }
      })
      streamingParts.clear()
      messageId = undefined
    }

    // agent_end can be followed by an automatic retry. Only settlement ends the input.
    if (record.type !== 'agent_settled') return
    if (record.aborted || last?.stopReason === 'aborted') return { outcome: 'aborted' }
    if (last?.stopReason === 'error') return { outcome: 'failed', error: last.errorMessage ?? 'Pi request failed' }
    if (last?.stopReason === 'length') return { outcome: 'unanswered', error: 'output-truncated' }
    return { outcome: last?.stopReason === 'stop' ? 'completed' : 'unanswered' }
  }
  return { inputId, accepted: false, project }
}
