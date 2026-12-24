/**
 * One-shot backfill: externalize inline image blocks of persisted tool outputs.
 *
 * New tool results are externalized to `image_ref` after they are saved
 * (`externalizePersistedAgentSessionToolMedia`), but messages stored before that
 * mechanism existed (or re-projected by a path that does not externalize) still
 * carry the base64 inline in `agent_session_message_part.payload` and/or
 * `agent_session_tool_output.output`. Those rows dominate the main DB size on
 * long-used installs, so the job walks the remaining messages once and hands
 * each to the same externalizer the live path uses.
 */

import { eq, sql } from 'drizzle-orm'
import * as z from 'zod'

import { application } from '@application'
import { appStateTable } from '@data/db/schemas/appState'
import { loggerService } from '@logger'
import type { JobContext, JobHandler } from '@main/core/job/types'

import { externalizePersistedAgentSessionToolMedia } from './toolMediaStore'

declare module '@main/core/job/jobRegistry' {
  interface JobRegistry {
    'agent-session.tool-media-backfill': Record<string, never>
  }
}

export const TOOL_MEDIA_BACKFILL_JOB = 'agent-session.tool-media-backfill'
const TOOL_MEDIA_BACKFILL_STATE_KEY = 'agentSession:toolMediaBackfill'
const TOOL_MEDIA_BACKFILL_STATE_VERSION = 1

const backfillStateSchema = z.strictObject({ version: z.number().int() })

const logger = loggerService.withContext('ai:toolMediaBackfill')

export interface ToolMediaBackfillTarget {
  id: string
  sessionId: string
}

export interface ToolMediaBackfillSummary {
  total: number
  changed: number
  failed: number
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason ?? new DOMException('aborted', 'AbortError')
}

/** True once a completed backfill recorded its version marker in app_state. */
export function isToolMediaBackfillDone(): boolean {
  const db = application.get('DbService').getDb()
  const row = db
    .select({ value: appStateTable.value })
    .from(appStateTable)
    .where(eq(appStateTable.key, TOOL_MEDIA_BACKFILL_STATE_KEY))
    .get()
  const parsed = backfillStateSchema.safeParse(row?.value)
  return parsed.success && parsed.data.version === TOOL_MEDIA_BACKFILL_STATE_VERSION
}

function markToolMediaBackfillDone(): void {
  application.get('DbService').withWriteTx((tx) => {
    const now = Date.now()
    tx.insert(appStateTable)
      .values({
        key: TOOL_MEDIA_BACKFILL_STATE_KEY,
        value: { version: TOOL_MEDIA_BACKFILL_STATE_VERSION },
        description: 'Agent session tool media backfill (inline image -> image_ref) version',
        createdAt: now,
        updatedAt: now
      })
      .onConflictDoUpdate({
        target: appStateTable.key,
        set: {
          value: { version: TOOL_MEDIA_BACKFILL_STATE_VERSION },
          description: 'Agent session tool media backfill (inline image -> image_ref) version',
          updatedAt: now
        }
      })
      .run()
  })
}

/**
 * Messages whose persisted tool output still contains an inline image block,
 * either in a message part payload or in the offloaded `agent_session_tool_output` row.
 */
export function listInlineToolMediaMessages(): ToolMediaBackfillTarget[] {
  const db = application.get('DbService').getDb()
  return db.all<ToolMediaBackfillTarget>(sql`
    SELECT m.id AS id, m.session_id AS "sessionId"
    FROM agent_session_message m
    WHERE EXISTS (
        SELECT 1 FROM agent_session_tool_output t
        WHERE t.message_id = m.id
          AND instr(t.output, '"type":"image"') > 0
          AND instr(t.output, '"data":"') > 0
      )
      OR EXISTS (
        SELECT 1 FROM agent_session_message_part p
        WHERE p.message_id = m.id
          AND instr(p.payload, '"type":"dynamic-tool"') > 0
          AND instr(p.payload, '"type":"image"') > 0
      )
    ORDER BY m.id
  `)
}

export function createToolMediaBackfillJobHandler(): JobHandler<Record<string, never>> {
  return {
    recovery: 'singleton',
    defaultConcurrency: 1,
    defaultTimeoutMs: 30 * 60_000,
    async execute(ctx: JobContext<Record<string, never>>): Promise<ToolMediaBackfillSummary> {
      const targets = listInlineToolMediaMessages()
      const summary: ToolMediaBackfillSummary = { total: targets.length, changed: 0, failed: 0 }
      if (targets.length === 0) {
        markToolMediaBackfillDone()
        ctx.reportProgress(100, { stage: 'done', ...summary })
        return summary
      }

      for (const [index, target] of targets.entries()) {
        throwIfAborted(ctx.signal)
        try {
          if (await externalizePersistedAgentSessionToolMedia(target.sessionId, target.id)) summary.changed++
        } catch (error) {
          summary.failed++
          ctx.logger.warn('tool media backfill: message externalization failed', {
            sessionId: target.sessionId,
            messageId: target.id,
            error: error instanceof Error ? error.message : String(error)
          })
        }
        ctx.reportProgress(Math.min(99, Math.floor(((index + 1) / targets.length) * 100)), {
          stage: 'externalizing',
          processed: index + 1,
          ...summary
        })
      }

      if (summary.failed === 0) markToolMediaBackfillDone()
      ctx.reportProgress(100, { stage: 'done', ...summary })
      if (summary.failed > 0) {
        ctx.logger.warn('tool media backfill complete with failures', summary)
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
      error: error instanceof Error ? error.message : String(error)
    })
  }
}
