import { isToolUIPart } from 'ai'
import * as z from 'zod'

import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { CherryMessagePart } from '@shared/data/types/message'

const PAGE_SIZE = 20

/** A finished call that names the script of the `cherry-file-tasks` skill. */
const fileTasksCallSchema = z.object({
  state: z.literal('output-available'),
  input: z.object({ command: z.string().includes('file-tasks.mjs') }),
  output: z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })) })
})

const resultSchema = z.discriminatedUnion('command', [
  z.object({ ok: z.literal(true), command: z.literal('plan'), plan: z.string(), task: z.enum(['tidy', 'rename']) }),
  z.object({ ok: z.boolean(), command: z.literal('apply'), remaining: z.number().optional() }),
  z.object({ ok: z.literal(true), command: z.literal('sheet'), file: z.string() })
])
type FileTasksResult = z.infer<typeof resultSchema>

/**
 * What the newest plan, `apply` or finished sheet of a conversation means for the user's next step.
 * `waiting` is a saved plan that was shown and not applied, `finished` leaves nothing to do.
 */
export type FileTasksOutcome = { kind: 'waiting'; task: 'tidy' | 'rename' } | { kind: 'finished' } | { kind: 'other' }

export function readFileTasksOutcome(sessionId: string): FileTasksOutcome {
  let cursor: string | undefined
  do {
    const page = agentSessionMessageService.listSessionMessages(sessionId, { cursor, limit: PAGE_SIZE })
    for (const message of page.items) {
      const outcome = message.role === 'assistant' ? outcomeOf(message) : undefined
      if (outcome) return outcome
    }
    cursor = page.nextCursor
  } while (cursor)
  return { kind: 'other' }
}

/** Undefined when the reply holds no result of the script. A run that failed or was stopped settles nothing. */
export function outcomeOf(message: AgentSessionMessageEntity): FileTasksOutcome | undefined {
  const parts = message.data.parts ?? []
  const index = parts.findLastIndex((part) => resultOf(part))
  const result = index < 0 ? undefined : resultOf(parts[index])
  if (!result) return undefined
  if (message.status !== 'success') return { kind: 'other' }
  if (result.command !== 'plan')
    return { kind: result.ok && !(result.command === 'apply' && result.remaining) ? 'finished' : 'other' }
  const hasReply = parts.slice(index + 1).some((part) => part.type === 'text' && part.text.trim())
  return hasReply ? { kind: 'waiting', task: result.task } : { kind: 'other' }
}

function resultOf(part: CherryMessagePart): FileTasksResult | undefined {
  if (!isToolUIPart(part)) return undefined
  const call = fileTasksCallSchema.safeParse(part).data
  return call?.output.content
    .flatMap(({ text }) => (text ?? '').split('\n'))
    .flatMap((line) => {
      if (!line.startsWith('{"ok":')) return []
      try {
        const result = resultSchema.safeParse(JSON.parse(line)).data
        return result ? [result] : []
      } catch {
        return []
      }
    })
    .at(-1)
}
