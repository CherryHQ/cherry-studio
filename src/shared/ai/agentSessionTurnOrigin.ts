import * as z from 'zod'

/**
 * Why a runtime opened a turn on its own, with no host-admitted user message. Closed set — each
 * member names a current runtime event or historical metadata (`goal-round`: retired runtime;
 * `background-work`: Claude Code waking the main agent).
 */
/** One background Bash task a continuation turn answers, as the completion notice knew it. */
export const BackgroundWorkTaskSchema = z.strictObject({
  executionId: z.string(),
  toolCallId: z.string().optional(),
  /** One-line bounded command the task ran, as the divider shows it to the user. */
  command: z.string().optional(),
  exitCode: z.number().nullable().optional(),
  signal: z.number().nullable().optional(),
  stopReason: z.string().optional(),
  processKind: z.string().optional(),
  cleanup: z.string().optional()
})
export type BackgroundWorkTask = z.infer<typeof BackgroundWorkTaskSchema>

export const AutonomousTurnOriginSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('goal-round'), round: z.number().int().positive() }),
  z.strictObject({ kind: z.literal('background-work'), tasks: z.array(BackgroundWorkTaskSchema).optional() }),
  z.strictObject({ kind: z.literal('native-turn') })
])
export type AutonomousTurnOrigin = z.infer<typeof AutonomousTurnOriginSchema>

/** Live, per-message explanation for a runtime-started assistant turn. Shared cache, like the
 *  api-retry status: it rides the session and is gone after a restart — not conversation content. */
export const AGENT_SESSION_TURN_ORIGIN_CACHE_KEY = (sessionId: string, messageId: string) =>
  `agent.session.turn_origin.${sessionId}.${messageId}` as const
