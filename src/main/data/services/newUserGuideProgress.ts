import { eq } from 'drizzle-orm'
import * as z from 'zod'

import { appStateTable } from '@data/db/schemas/appState'
import type { DbOrTx } from '@data/db/types'
import { loggerService } from '@logger'
import { NEW_USER_GUIDE_TASKS } from '@shared/ai/newUserGuide'

const logger = loggerService.withContext('DataApi:NewUserGuideProgress')

const KEY = 'newUserGuide:progress'

const progressSchema = z.object({
  version: z.literal(1),
  /** `pending` waits for the greeting, `talking` is preset lines only, `working` is a task that was sent. */
  phase: z.enum(['pending', 'talking', 'working', 'ended']),
  sessionId: z.string().min(1),
  step: z.number().int().nonnegative(),
  /** The task picked last. */
  task: z.enum(NEW_USER_GUIDE_TASKS).optional(),
  /** Which group of choices follows the newest preset line. */
  menu: z.enum(['tasks', 'task']),
  /** Tidy or Rename was picked at least once, so the user has read that file contents are not sent. */
  promisedNoContents: z.boolean(),
  isTaskSent: z.boolean(),
  /** The conversation accepted a message of the user, so no later one is the first. */
  hasSent: z.boolean().optional(),
  /** IDs of the tool calls that Main let run as the script of the file tasks. Only their results count. */
  fileTasksCalls: z.array(z.string()).optional(),
  /** Names of the request files that this conversation wrote for the script. */
  fileTasksRequests: z.array(z.string()).optional(),
  /** A call ran that may have moved or renamed files, so a path can lead to another file than before. */
  mayHaveMovedFiles: z.boolean().optional(),
  /** Choices and steps that a usage event was sent for. */
  reported: z.array(z.string()).optional()
})
export type NewUserGuideProgress = z.infer<typeof progressSchema>

const readRow = (db: DbOrTx) =>
  db.select({ value: appStateTable.value }).from(appStateTable).where(eq(appStateTable.key, KEY)).get()

/** Nothing of the guide is left to come: its task is over, or its conversation is gone. */
export const isNewUserGuideOver = (progress: NewUserGuideProgress) => progress.phase === 'ended' && progress.isTaskSent

/**
 * Whether the user was told in this conversation that file contents are not sent without asking, and the task
 * that the line belongs to is not over. A record that cannot be understood may hold that promise, so it counts.
 */
export function isPromisedNoContents(db: DbOrTx, sessionId: string): boolean {
  const row = readRow(db)
  if (!row) return false
  const progress = progressSchema.safeParse(row.value).data
  if (!progress) return true
  return progress.sessionId === sessionId && progress.promisedNoContents && !isNewUserGuideOver(progress)
}

export function readNewUserGuideProgress(db: DbOrTx): NewUserGuideProgress | undefined {
  const row = readRow(db)
  if (!row) return undefined
  const result = progressSchema.safeParse(row.value)
  if (!result.success) logger.warn('Invalid new-user guide progress', { error: result.error.message })
  return result.data
}

/** Every write moves the step on, which makes choices shown for an earlier step invalid. */
export function writeNewUserGuideProgressTx(
  tx: DbOrTx,
  progress: Omit<NewUserGuideProgress, 'version' | 'step'>
): void {
  const value: NewUserGuideProgress = {
    ...progress,
    version: 1,
    step: (readNewUserGuideProgress(tx)?.step ?? 0) + 1
  }
  tx.insert(appStateTable)
    .values({ key: KEY, value })
    .onConflictDoUpdate({ target: appStateTable.key, set: { value, updatedAt: Date.now() } })
    .run()
}

/** Leaves `step` alone, because the choices on the screen do not change. */
export function recordFileTasksRequestTx(tx: DbOrTx, sessionId: string, name: string): void {
  const progress = readNewUserGuideProgress(tx)
  if (progress?.sessionId !== sessionId) return
  const value: NewUserGuideProgress = {
    ...progress,
    fileTasksRequests: [...new Set([...(progress.fileTasksRequests ?? []), name])]
  }
  tx.update(appStateTable).set({ value, updatedAt: Date.now() }).where(eq(appStateTable.key, KEY)).run()
}

/** Leaves `step` alone, because the choices on the screen do not change. */
export function recordFileTasksCallTx(
  tx: DbOrTx,
  sessionId: string,
  call: { id?: string; mayMoveFiles: boolean }
): void {
  const progress = readNewUserGuideProgress(tx)
  if (progress?.sessionId !== sessionId) return
  const value: NewUserGuideProgress = {
    ...progress,
    fileTasksCalls: [...new Set([...(progress.fileTasksCalls ?? []), ...(call.id ? [call.id] : [])])],
    mayHaveMovedFiles: progress.mayHaveMovedFiles || call.mayMoveFiles
  }
  tx.update(appStateTable).set({ value, updatedAt: Date.now() }).where(eq(appStateTable.key, KEY)).run()
}

/** False when it was recorded before. It leaves `step` alone, because the choices on the screen do not change. */
export function recordNewUserGuideEventTx(tx: DbOrTx, sessionId: string, event: string): boolean {
  const progress = readNewUserGuideProgress(tx)
  if (progress?.sessionId !== sessionId || progress.reported?.includes(event)) return false
  const value: NewUserGuideProgress = { ...progress, reported: [...(progress.reported ?? []), event] }
  tx.update(appStateTable).set({ value, updatedAt: Date.now() }).where(eq(appStateTable.key, KEY)).run()
  return true
}

/**
 * Records that the conversation accepted a message, in the transaction that stores it, and says whether it is the
 * first one. That one starts the task the user picked, also after × or "look around"; without a pick it ends the guide.
 */
export function acceptNewUserGuideSendTx(tx: DbOrTx, sessionId: string): boolean {
  const progress = readNewUserGuideProgress(tx)
  if (progress?.sessionId !== sessionId || progress.isTaskSent || progress.hasSent) return false
  const isTask = Boolean(progress.task) || progress.promisedNoContents
  writeNewUserGuideProgressTx(tx, {
    ...progress,
    phase: isTask ? 'working' : 'ended',
    isTaskSent: isTask,
    hasSent: true
  })
  return true
}

/** Ends the guide for good when its conversation is deleted or handed to another Agent. */
export function endNewUserGuideTx(tx: DbOrTx, sessionIds: readonly string[]): void {
  const progress = readNewUserGuideProgress(tx)
  if (!progress || !sessionIds.includes(progress.sessionId)) return
  if (isNewUserGuideOver(progress)) return
  // A pick that was never sent goes away, so a message after a restore cannot start it.
  const pick = progress.isTaskSent ? {} : { task: undefined, promisedNoContents: false }
  writeNewUserGuideProgressTx(tx, { ...progress, ...pick, phase: 'ended', hasSent: true })
}
