import { isToolUIPart } from 'ai'
import * as z from 'zod'

import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { fileTasksCallSchema } from '@main/ai/messages/shownFileTasksPlan'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { CherryMessagePart } from '@shared/data/types/message'

const PAGE_SIZE = 20

const resultSchema = z.discriminatedUnion('command', [
  z.object({ ok: z.literal(true), command: z.literal('plan'), plan: z.string(), task: z.enum(['tidy', 'rename']) }),
  z.object({
    ok: z.boolean(),
    command: z.literal('apply'),
    remaining: z.number().optional(),
    list: z.string().optional()
  }),
  z.object({ ok: z.literal(true), command: z.literal('sheet'), file: z.string() }),
  z.object({ ok: z.literal(true), command: z.literal('undo') })
])
type FileTasksResult = z.infer<typeof resultSchema>

/** An `apply` call whose approval card was answered. */
const cardSchema = z.object({
  input: z.object({ command: z.string().regex(/file-tasks\.mjs['"]?\s+apply\b/) }),
  approval: z.object({ approved: z.boolean() })
})

/**
 * What the newest plan, `apply` or finished sheet of a conversation means for the user's next step.
 * `waiting` is a saved plan that was shown and not applied, `finished` leaves nothing to do.
 */
export type FileTasksOutcome =
  | { kind: 'waiting'; task: 'tidy' | 'rename' }
  | { kind: 'finished'; command: string }
  | { kind: 'other' }

/** Commands of each conversation that the tool gate took for a direct call of the script, since the app started. */
const recognizedCalls = new Map<string, Set<string>>()

export function noteFileTasksCall(sessionId: string, command: string): void {
  recognizedCalls.set(sessionId, (recognizedCalls.get(sessionId) ?? new Set()).add(command))
}

export const forgetFileTasksCalls = (sessionId: string) => recognizedCalls.delete(sessionId)

/** Any other command can print a text that looks like a result of the script. */
export const isFileTasksCallNoted = (sessionId: string, command: string) =>
  recognizedCalls.get(sessionId)?.has(command) ?? false

export function readFileTasksOutcome(sessionId: string): FileTasksOutcome {
  for (const message of assistantMessages(sessionId)) {
    const outcome = outcomeOf(message)
    if (outcome) return outcome
  }
  return { kind: 'other' }
}

/** Newest first, one page at a time. */
function* assistantMessages(sessionId: string) {
  let cursor: string | undefined
  do {
    const page = agentSessionMessageService.listSessionMessages(sessionId, { cursor, limit: PAGE_SIZE })
    yield* page.items.filter(({ role }) => role === 'assistant')
    cursor = page.nextCursor
  } while (cursor)
}

/** What `apply` left behind in this conversation: whether it ran, and its lists of old and new places. */
export function readAppliedFileTasks(sessionId: string): { isApplied: boolean; lists: string[] } {
  const results = [...assistantMessages(sessionId)].flatMap(({ data }) =>
    (data.parts ?? []).flatMap((part) => {
      const result = resultOf(part)
      return result?.command === 'apply' ? [result] : []
    })
  )
  const isNoted = [...(recognizedCalls.get(sessionId) ?? [])].some((command) => /\sapply\s/.test(command))
  return {
    isApplied: isNoted || results.length > 0,
    lists: results.flatMap(({ list, call }) => (list && isFileTasksCallNoted(sessionId, call) ? [list] : []))
  }
}

/** Undefined when the reply holds no result of the script. A run that failed or was stopped settles nothing. */
export function outcomeOf(message: AgentSessionMessageEntity): FileTasksOutcome | undefined {
  const parts = message.data.parts ?? []
  const index = parts.findLastIndex((part) => {
    const command = resultOf(part)?.command
    return command && command !== 'undo'
  })
  const result = index < 0 ? undefined : resultOf(parts[index])
  if (!result) return undefined
  if (message.status !== 'success') return { kind: 'other' }
  if (result.command !== 'plan')
    return result.ok && !(result.command === 'apply' && result.remaining)
      ? { kind: 'finished', command: result.call }
      : { kind: 'other' }
  const hasReply = parts.slice(index + 1).some((part) => part.type === 'text' && part.text.trim())
  return hasReply ? { kind: 'waiting', task: result.task } : { kind: 'other' }
}

/** What a run did that the usage events of the guide name. Stopping a run also closes its card, which is no answer. */
export function fileTasksStepsOf(message: AgentSessionMessageEntity) {
  const parts = message.data.parts ?? []
  const answers = parts.flatMap((part) => {
    const card = cardSchema.safeParse(part).data
    return card ? [card.approval.approved] : []
  })
  const outcome = outcomeOf(message)?.kind
  return [
    ...(outcome === 'waiting' ? (['plan_shown'] as const) : []),
    ...(answers.includes(true) ? (['card_approved'] as const) : []),
    ...(answers.includes(false) && message.status !== 'paused' ? (['card_denied'] as const) : []),
    ...(outcome === 'finished' ? (['result_delivered'] as const) : []),
    ...(parts.some((part) => resultOf(part)?.command === 'undo') ? (['undone'] as const) : [])
  ]
}

function resultOf(part: CherryMessagePart): (FileTasksResult & { call: string }) | undefined {
  if (!isToolUIPart(part)) return undefined
  const call = fileTasksCallSchema.safeParse(part).data
  const result = call?.output.content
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
  return call && result && { ...result, call: call.input.command }
}
