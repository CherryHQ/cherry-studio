import { isToolUIPart } from 'ai'
import * as z from 'zod'

import { application } from '@application'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { type NewUserGuideProgress, recordFileTasksCallTx } from '@data/services/newUserGuideProgress'
import { loggerService } from '@logger'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { CherryMessagePart } from '@shared/data/types/message'

const logger = loggerService.withContext('FileTasksOutcome')

const PAGE_SIZE = 20

const finishedCallSchema = z.discriminatedUnion('state', [
  z.object({
    toolCallId: z.string(),
    state: z.literal('output-available'),
    output: z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })) })
  }),
  // The script exits with 1 when it stopped or has nothing to do, which makes its result the text of an error.
  z.object({ toolCallId: z.string(), state: z.literal('output-error'), errorText: z.string() })
])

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

type Guide = Pick<NewUserGuideProgress, 'sessionId' | 'fileTasksCalls'>

/** The tool gate let a call run as the script. Any other command can print a text that looks like a result of it. */
export function noteFileTasksCall(sessionId: string, toolCallId: string): void {
  try {
    application.get('DbService').withWriteTx((tx) => recordFileTasksCallTx(tx, sessionId, toolCallId))
  } catch (error) {
    logger.warn('A call of the file tasks script could not be recorded', error as Error)
  }
}

export function readFileTasksOutcome(guide: Guide): FileTasksOutcome {
  if (!guide.fileTasksCalls?.length) return { kind: 'other' }
  let cursor: string | undefined
  do {
    const page = agentSessionMessageService.listSessionMessages(guide.sessionId, { cursor, limit: PAGE_SIZE })
    for (const message of page.items) {
      const outcome = message.role === 'assistant' ? outcomeOf(message, guide) : undefined
      if (outcome) return outcome
    }
    cursor = page.nextCursor
  } while (cursor)
  return { kind: 'other' }
}

/** Undefined when the reply holds no result of the script. A run that failed or was stopped settles nothing. */
export function outcomeOf(message: AgentSessionMessageEntity, guide: Guide): FileTasksOutcome | undefined {
  const parts = message.data.parts ?? []
  const index = parts.findLastIndex((part) => resultOf(part, guide))
  const result = index < 0 ? undefined : resultOf(parts[index], guide)
  if (!result) return undefined
  if (message.status !== 'success') return { kind: 'other' }
  if (result.command !== 'plan')
    return { kind: result.ok && !(result.command === 'apply' && result.remaining) ? 'finished' : 'other' }
  const hasReply = parts.slice(index + 1).some((part) => part.type === 'text' && part.text.trim())
  return hasReply ? { kind: 'waiting', task: result.task } : { kind: 'other' }
}

function resultOf(part: CherryMessagePart, guide: Guide): FileTasksResult | undefined {
  if (!isToolUIPart(part)) return undefined
  const call = finishedCallSchema.safeParse(part).data
  if (!call || !guide.fileTasksCalls?.includes(call.toolCallId)) return undefined
  const texts = call.state === 'output-error' ? [call.errorText] : call.output.content.map(({ text }) => text ?? '')
  return texts
    .flatMap((text) => text.split('\n'))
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
