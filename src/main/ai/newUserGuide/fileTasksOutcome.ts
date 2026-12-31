import path from 'node:path'

import { isToolUIPart } from 'ai'
import * as z from 'zod'

import { application } from '@application'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { type NewUserGuideProgress, recordFileTasksCallTx } from '@data/services/newUserGuideProgress'
import { loggerService } from '@logger'
import type { FileTasksCall } from '@main/ai/toolApproval/commandPolicy'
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

const resultSchema = z.union([
  z.discriminatedUnion('command', [
    z.object({ ok: z.literal(true), command: z.literal('plan'), plan: z.string(), task: z.enum(['tidy', 'rename']) }),
    z.object({
      ok: z.boolean(),
      command: z.literal('apply'),
      remaining: z.number().optional(),
      list: z.string().optional()
    }),
    z.object({ ok: z.literal(true), command: z.literal('sheet'), file: z.string() }),
    z.object({ ok: z.literal(true), command: z.literal('undo') })
  ]),
  // The script adds `remaining` when another round follows, and then this one settles nothing.
  z
    .object({ ok: z.literal(false), error: z.literal('nothing_to_do'), remaining: z.undefined().optional() })
    .transform(() => ({ command: 'nothing_to_do' as const }))
])
type FileTasksResult = z.infer<typeof resultSchema>

/** An `apply` call whose approval card was answered. */
const cardSchema = z.object({
  toolCallId: z.string(),
  input: z.object({ command: z.string().regex(/file-tasks\.mjs['"]?\s+apply\b/) }),
  approval: z.object({ approved: z.boolean() })
})

/**
 * What the newest plan, `apply` or finished sheet of a conversation means for the user's next step.
 * `waiting` is a saved plan that was shown and not applied, `finished` leaves nothing to do.
 */
export type FileTasksOutcome = { kind: 'waiting'; task: 'tidy' | 'rename' } | { kind: 'finished' } | { kind: 'other' }

type Guide = Pick<NewUserGuideProgress, 'sessionId' | 'fileTasksCalls'>

/**
 * The tool gate let a call run that names the script. Only one that is `unknown` can print a text of its own that
 * looks like a result, and only a `report` is sure to have left the files of the user in place.
 */
export function noteFileTasksCall(sessionId: string, toolCallId: string, kind: FileTasksCall['kind']): void {
  try {
    const call = { id: kind === 'unknown' ? undefined : toolCallId, mayMoveFiles: kind !== 'report' }
    application.get('DbService').withWriteTx((tx) => recordFileTasksCallTx(tx, sessionId, call))
  } catch (error) {
    logger.warn('A call of the file tasks script could not be recorded', error as Error)
  }
}

export function readFileTasksOutcome(guide: Guide): FileTasksOutcome {
  if (!guide.fileTasksCalls?.length) return { kind: 'other' }
  for (const message of assistantMessages(guide.sessionId)) {
    const outcome = outcomeOf(message, guide)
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

/** The plans and records in `store` that belong to this conversation, and the lists that `apply` wrote in it. */
export const readFileTasksFiles = (guide: Guide, store: string): string[] =>
  [...assistantMessages(guide.sessionId)].flatMap((message) =>
    resultsOf(message, guide).flatMap((result) => {
      if (result.command === 'plan')
        return [path.join(store, 'plans', `${result.plan}.json`), path.join(store, 'records', `${result.plan}.jsonl`)]
      return result.command === 'apply' && result.list ? [result.list] : []
    })
  )

/** Undefined when the reply holds no result of the script. A run that failed or was stopped settles nothing. */
export function outcomeOf(message: AgentSessionMessageEntity, guide: Guide): FileTasksOutcome | undefined {
  if (message.status === 'success' && endsLastRound(message, guide)) return { kind: 'finished' }
  const parts = message.data.parts ?? []
  const index = parts.findLastIndex((part) => {
    const command = resultOf(part, guide)?.command
    return command && command !== 'undo' && command !== 'nothing_to_do'
  })
  const result = index < 0 ? undefined : resultOf(parts[index], guide)
  if (!result || result.command === 'undo' || result.command === 'nothing_to_do') return undefined
  if (message.status !== 'success') return { kind: 'other' }
  if (result.command !== 'plan')
    return result.ok && !(result.command === 'apply' && result.remaining) ? { kind: 'finished' } : { kind: 'other' }
  const hasReply = parts.slice(index + 1).some((part) => part.type === 'text' && part.text.trim())
  return hasReply ? { kind: 'waiting', task: result.task } : { kind: 'other' }
}

/** What a run did that the usage events of the guide name. Stopping a run also closes its card, which is no answer. */
export function fileTasksStepsOf(message: AgentSessionMessageEntity, guide: Guide) {
  const parts = message.data.parts ?? []
  const answers = parts.flatMap((part) => {
    const card = cardSchema.safeParse(part).data
    // A refused call never ran, so only its command tells what its card was about.
    return card && (!card.approval.approved || guide.fileTasksCalls?.includes(card.toolCallId))
      ? [card.approval.approved]
      : []
  })
  const outcome = outcomeOf(message, guide)?.kind
  return [
    ...(outcome === 'waiting' ? (['plan_shown'] as const) : []),
    ...(answers.includes(true) ? (['card_approved'] as const) : []),
    ...(answers.includes(false) && message.status !== 'paused' ? (['card_denied'] as const) : []),
    ...(outcome === 'finished' ? (['result_delivered'] as const) : []),
    ...(parts.some((part) => resultOf(part, guide)?.command === 'undo') ? (['undone'] as const) : [])
  ]
}

/** An earlier round was applied and left files, and none of those needs a change. */
function endsLastRound(message: AgentSessionMessageEntity, guide: Guide): boolean {
  if (resultsOf(message, guide).at(-1)?.command !== 'nothing_to_do') return false
  let isNewer = true
  for (const earlier of assistantMessages(guide.sessionId)) {
    isNewer &&= earlier.id !== message.id
    if (isNewer) continue
    const round = resultsOf(earlier, guide).findLast(({ command }) => command !== 'plan' && command !== 'nothing_to_do')
    if (round) return round.command === 'apply' && round.ok && Boolean(round.remaining)
  }
  return false
}

const resultsOf = ({ data }: AgentSessionMessageEntity, guide: Guide): FileTasksResult[] =>
  (data.parts ?? []).flatMap((part) => resultOf(part, guide) ?? [])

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
