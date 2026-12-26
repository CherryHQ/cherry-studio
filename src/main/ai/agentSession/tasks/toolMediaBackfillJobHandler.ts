/**
 * One-shot backfill: externalize legacy inline tool media in persisted messages.
 *
 * New tool results are externalized to `*_ref` after they are saved
 * (`externalizePersistedAgentSessionToolMedia`), but messages stored before that
 * mechanism existed (or re-projected by a path that does not externalize) still
 * carry inline base64 in `agent_session_message_part.payload` and/or
 * `agent_session_tool_output.output`. Those rows dominate the main DB size on
 * long-used installs, so the job scans persisted messages in id-ordered pages
 * and hands each candidate to the same externalizer the live path uses.
 */

import { eq } from 'drizzle-orm'
import * as z from 'zod'

import { application } from '@application'
import { appStateTable } from '@data/db/schemas/appState'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { loggerService } from '@logger'
import { externalizePersistedAgentSessionToolMedia } from '@main/ai/contextBuild/toolMediaStore'
import type { JobContext, JobHandler } from '@main/core/job/types'

declare module '@main/core/job/jobRegistry' {
  interface JobRegistry {
    'agent-session.tool-media-backfill': Record<string, never>
  }
}

export const TOOL_MEDIA_BACKFILL_JOB = 'agent-session.tool-media-backfill'
const TOOL_MEDIA_BACKFILL_STATE_KEY = 'agentSession:toolMediaBackfill'
const TOOL_MEDIA_BACKFILL_STATE_VERSION = 1
const TOOL_MEDIA_BACKFILL_STATE_DESCRIPTION = 'Agent session tool media backfill (inline media -> *_ref) state'
const SCAN_PAGE_SIZE = 200
const MAX_MESSAGE_ATTEMPTS = 3

const backfillFailureSchema = z.strictObject({
  messageId: z.string().min(1),
  sessionId: z.string().min(1),
  attempts: z.number().int().nonnegative()
})

const backfillStateSchema = z.strictObject({
  version: z.number().int(),
  scanCursor: z.string().nullable().optional(),
  pendingFailures: z.array(backfillFailureSchema).optional()
})

const logger = loggerService.withContext('ai:toolMediaBackfill')

export interface ToolMediaBackfillTarget {
  id: string
  sessionId: string
}

export interface ToolMediaBackfillSummary {
  total: number
  changed: number
  failed: number
  abandoned: number
}

type BackfillFailure = z.infer<typeof backfillFailureSchema>
type BackfillState = z.infer<typeof backfillStateSchema>

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason ?? new DOMException('aborted', 'AbortError')
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function readBackfillState(): BackfillState | null {
  const db = application.get('DbService').getDb()
  const row = db
    .select({ value: appStateTable.value })
    .from(appStateTable)
    .where(eq(appStateTable.key, TOOL_MEDIA_BACKFILL_STATE_KEY))
    .get()
  const parsed = backfillStateSchema.safeParse(row?.value)
  return parsed.success ? parsed.data : null
}

function writeBackfillState(state: Omit<BackfillState, 'version'>): void {
  const value: BackfillState = { version: TOOL_MEDIA_BACKFILL_STATE_VERSION, ...state }
  application.get('DbService').withWriteTx((tx) => {
    const now = Date.now()
    tx.insert(appStateTable)
      .values({
        key: TOOL_MEDIA_BACKFILL_STATE_KEY,
        value,
        description: TOOL_MEDIA_BACKFILL_STATE_DESCRIPTION,
        createdAt: now,
        updatedAt: now
      })
      .onConflictDoUpdate({
        target: appStateTable.key,
        set: {
          value,
          description: TOOL_MEDIA_BACKFILL_STATE_DESCRIPTION,
          updatedAt: now
        }
      })
      .run()
  })
}

/** True once a completed backfill recorded its version marker in app_state. */
export function isToolMediaBackfillDone(): boolean {
  const state = readBackfillState()
  return (
    state !== null &&
    state.version === TOOL_MEDIA_BACKFILL_STATE_VERSION &&
    state.scanCursor === undefined &&
    (state.pendingFailures?.length ?? 0) === 0
  )
}

function markScanDone(failures: readonly BackfillFailure[]): void {
  if (failures.length === 0) writeBackfillState({})
  else writeBackfillState({ pendingFailures: [...failures] })
}

async function scanMessages(
  ctx: JobContext<Record<string, never>>,
  initialCursor: string | null,
  initialFailures: readonly BackfillFailure[],
  summary: ToolMediaBackfillSummary
): Promise<void> {
  const totalMessages = agentSessionMessageService.countAllMessages()
  const failures = [...initialFailures]
  let cursor = initialCursor
  let scannedMessages = 0

  for (;;) {
    throwIfAborted(ctx.signal)
    const batch = agentSessionMessageService.listInlineToolMediaMessageBatch(cursor, SCAN_PAGE_SIZE)
    scannedMessages += batch.scanned

    for (const target of batch.targets) {
      throwIfAborted(ctx.signal)
      summary.total += 1
      try {
        if (await externalizePersistedAgentSessionToolMedia(target.sessionId, target.id)) summary.changed += 1
      } catch (error) {
        summary.failed += 1
        failures.push({ messageId: target.id, sessionId: target.sessionId, attempts: 1 })
        ctx.logger.warn('tool media backfill: message externalization failed', {
          sessionId: target.sessionId,
          messageId: target.id,
          error: errorMessage(error)
        })
      }
    }

    if (batch.nextCursor === null) {
      markScanDone(failures)
      ctx.reportProgress(100, { stage: 'done', ...summary })
      return
    }

    cursor = batch.nextCursor
    writeBackfillState({ scanCursor: cursor, pendingFailures: failures })
    const percent = totalMessages > 0 ? Math.min(99, Math.floor((scannedMessages / totalMessages) * 100)) : 99
    ctx.reportProgress(percent, { stage: 'scanning', scannedMessages, totalMessages, ...summary })
  }
}

async function retryFailures(
  ctx: JobContext<Record<string, never>>,
  failures: readonly BackfillFailure[],
  summary: ToolMediaBackfillSummary
): Promise<void> {
  const remaining: BackfillFailure[] = []
  for (const [index, failure] of failures.entries()) {
    throwIfAborted(ctx.signal)
    summary.total += 1
    try {
      if (await externalizePersistedAgentSessionToolMedia(failure.sessionId, failure.messageId)) summary.changed += 1
    } catch (error) {
      summary.failed += 1
      const attempts = failure.attempts + 1
      if (attempts >= MAX_MESSAGE_ATTEMPTS) {
        summary.abandoned += 1
        ctx.logger.error('tool media backfill: abandoning message after repeated failures', {
          sessionId: failure.sessionId,
          messageId: failure.messageId,
          attempts,
          error: errorMessage(error)
        })
      } else {
        remaining.push({ ...failure, attempts })
        ctx.logger.warn('tool media backfill: retry failed', {
          sessionId: failure.sessionId,
          messageId: failure.messageId,
          attempts,
          error: errorMessage(error)
        })
      }
    }
    ctx.reportProgress(Math.min(99, Math.floor(((index + 1) / failures.length) * 100)), {
      stage: 'retrying',
      processed: index + 1,
      ...summary
    })
  }

  markScanDone(remaining)
  ctx.reportProgress(100, { stage: 'done', ...summary })
}

export function createToolMediaBackfillJobHandler(): JobHandler<Record<string, never>> {
  return {
    recovery: 'singleton',
    defaultConcurrency: 1,
    defaultTimeoutMs: 30 * 60_000,
    async execute(ctx: JobContext<Record<string, never>>): Promise<ToolMediaBackfillSummary> {
      const summary: ToolMediaBackfillSummary = { total: 0, changed: 0, failed: 0, abandoned: 0 }
      if (isToolMediaBackfillDone()) {
        ctx.reportProgress(100, { stage: 'done', ...summary })
        return summary
      }

      const state = readBackfillState()
      if (state?.version === TOOL_MEDIA_BACKFILL_STATE_VERSION && state.scanCursor !== undefined) {
        await scanMessages(ctx, state.scanCursor, state.pendingFailures ?? [], summary)
      } else if (state?.version === TOOL_MEDIA_BACKFILL_STATE_VERSION && (state.pendingFailures?.length ?? 0) > 0) {
        await retryFailures(ctx, state.pendingFailures ?? [], summary)
      } else {
        await scanMessages(ctx, null, [], summary)
      }

      if (summary.failed > 0 || summary.abandoned > 0 || !isToolMediaBackfillDone()) {
        ctx.logger.warn('tool media backfill finished with failures', summary)
      } else {
        ctx.logger.info('tool media backfill complete', summary)
      }
      return summary
    }
  }
}

/** Entry point for startup: enqueue the one-shot backfill once, if not done yet. */
export function enqueueToolMediaBackfill(): void {
  try {
    if (isToolMediaBackfillDone()) return
    application.get('JobManager').enqueue(TOOL_MEDIA_BACKFILL_JOB, {}, { idempotencyKey: TOOL_MEDIA_BACKFILL_JOB })
    logger.info('tool media backfill: enqueued')
  } catch (error) {
    logger.warn('tool media backfill: failed to enqueue at startup', {
      error: errorMessage(error)
    })
  }
}
