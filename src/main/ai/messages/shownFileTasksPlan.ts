import { isToolUIPart } from 'ai'
import * as z from 'zod'

import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { CherryMessagePart } from '@shared/data/types/message'

const PAGE_SIZE = 20
const PLAN_LINE = /^\{"ok":true,"command":"plan","plan":"([0-9a-f]{32})"/gm

/** A finished shell call that names the script of the `cherry-file-tasks` skill. Other tools can echo any text. */
export const fileTasksCallSchema = z.object({
  toolName: z.enum(['bash', 'powershell']),
  state: z.literal('output-available'),
  input: z.object({ command: z.string().includes('file-tasks.mjs') }),
  output: z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })) })
})

/**
 * The ID of the newest `cherry-file-tasks` plan that the user could see when they sent their latest message.
 * It counts from the stored conversation, so it holds after a restart. A plan is seen once the run that
 * saved it has finished with a reply, which leaves out runs that failed, were stopped or are still going.
 */
export function findShownFileTasksPlan(sessionId: string): string | undefined {
  let latest: AgentSessionMessageEntity | undefined
  let cursor: string | undefined
  do {
    const page = agentSessionMessageService.listSessionMessages(sessionId, { cursor, limit: PAGE_SIZE })
    for (const message of page.items) {
      if (!latest) {
        if (isWrittenByUser(message)) latest = message
        continue
      }
      // A message sent while a run was going belongs to that run, so its plan came too late to be seen.
      if (message.role !== 'assistant' || message.status !== 'success' || message.id === latest.replyId) continue
      const parts = message.data.parts ?? []
      const index = parts.findLastIndex((part) => planOf(part) !== undefined)
      if (index < 0) continue
      const hasReply = parts.slice(index + 1).some((part) => part.type === 'text' && part.text.trim())
      return hasReply ? planOf(parts[index]) : undefined
    }
    cursor = page.nextCursor
  } while (cursor)
  return undefined
}

/** Other sessions and background work also write messages in the user's place. */
export const isWrittenByUser = (message: AgentSessionMessageEntity) =>
  message.role === 'user' && !message.delivery && !message.data.wakeupKind

function planOf(part: CherryMessagePart): string | undefined {
  if (!isToolUIPart(part)) return undefined
  const call = fileTasksCallSchema.safeParse(part).data
  return call?.output.content
    .flatMap(({ text }) => [...(text ?? '').matchAll(PLAN_LINE)])
    .at(-1)
    ?.at(1)
}
