import * as z from 'zod'

import { AgentSessionForkError } from './fork'

export const LocalClaudeForkCheckpointSchema = z.strictObject({
  runtime: z.literal('local'),
  protocol: z.literal('claude'),
  runtimeSessionId: z.string().min(1),
  messageUuid: z.uuid(),
  configDir: z.string().min(1)
})

export const LocalCodexForkCheckpointSchema = z.strictObject({
  runtime: z.literal('local'),
  protocol: z.literal('codex'),
  threadId: z.string().min(1),
  turnId: z.string().min(1)
})

export const LocalAcpForkCheckpointSchema = z.strictObject({
  runtime: z.literal('local'),
  protocol: z.literal('acp'),
  sessionId: z.string().min(1),
  presetId: z.string().min(1).optional(),
  cursorId: z.string().min(1).optional(),
  turnForkMeta: z.record(z.string(), z.unknown()).optional()
})

export const LocalForkCheckpointSchema = z.discriminatedUnion('protocol', [
  LocalClaudeForkCheckpointSchema,
  LocalCodexForkCheckpointSchema,
  LocalAcpForkCheckpointSchema
])

export type LocalClaudeForkCheckpoint = z.infer<typeof LocalClaudeForkCheckpointSchema>
export type LocalCodexForkCheckpoint = z.infer<typeof LocalCodexForkCheckpointSchema>
export type LocalAcpForkCheckpoint = z.infer<typeof LocalAcpForkCheckpointSchema>
export type LocalForkCheckpoint = z.infer<typeof LocalForkCheckpointSchema>

export function parseLocalForkCheckpoint(value: unknown): LocalForkCheckpoint {
  const parsed = LocalForkCheckpointSchema.safeParse(value)
  if (!parsed.success) throw new AgentSessionForkError('unsupported_checkpoint')
  return parsed.data
}

export function localForkNativeThreadId(checkpoint: LocalForkCheckpoint): string {
  switch (checkpoint.protocol) {
    case 'claude':
      return checkpoint.runtimeSessionId
    case 'codex':
      return checkpoint.threadId
    case 'acp':
      return checkpoint.sessionId
  }
}

export function isHeadOnlyLocalForkCheckpoint(value: unknown): boolean {
  const parsed = LocalForkCheckpointSchema.safeParse(value)
  return parsed.success && parsed.data.protocol === 'acp' && !parsed.data.cursorId && !parsed.data.turnForkMeta
}
