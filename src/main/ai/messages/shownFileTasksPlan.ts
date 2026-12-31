import { isToolUIPart } from 'ai'
import * as z from 'zod'

import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { CherryMessagePart } from '@shared/data/types/message'

const PAGE_SIZE = 20
const PLAN_LINE = /^\{"ok":true,"command":"plan","plan":"([0-9a-f]{32})"/gm

type PlanCallCheck = (command: string, dialect: 'bash' | 'powershell') => Promise<boolean>

/** A finished shell call. Another tool may take a command as well, and return whatever the model gave it. */
const shellCallSchema = z.object({
  toolName: z.enum(['bash', 'powershell']),
  state: z.literal('output-available'),
  input: z.object({ command: z.string() }),
  output: z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })) })
})

/**
 * The ID of the newest `cherry-file-tasks` plan that the user could see when they sent their latest message.
 * It counts from the stored conversation, so it holds after a restart. A plan is seen once the run that
 * saved it has finished with a reply, which leaves out runs that failed, were stopped or are still going.
 * `isPlanCall` leaves out commands with which the model could print the line of the script itself.
 */
export async function findShownFileTasksPlan(
  sessionId: string,
  isPlanCall: PlanCallCheck
): Promise<string | undefined> {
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
      for (const [index, part] of [...parts.entries()].reverse()) {
        const plan = await planOf(part, isPlanCall)
        if (!plan) continue
        const hasReply = parts.slice(index + 1).some((next) => next.type === 'text' && next.text.trim())
        return hasReply ? plan : undefined
      }
    }
    cursor = page.nextCursor
  } while (cursor)
  return undefined
}

/** Other sessions and background work also write messages in the user's place. */
export const isWrittenByUser = (message: AgentSessionMessageEntity) =>
  message.role === 'user' && !message.delivery && !message.data.wakeupKind

async function planOf(part: CherryMessagePart, isPlanCall: PlanCallCheck): Promise<string | undefined> {
  if (!isToolUIPart(part)) return undefined
  const call = shellCallSchema.safeParse(part).data
  const plan = call?.output.content
    .flatMap(({ text }) => [...(text ?? '').matchAll(PLAN_LINE)])
    .at(-1)
    ?.at(1)
  return call && plan && (await isPlanCall(call.input.command, call.toolName)) ? plan : undefined
}
