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
  /** IDs of the tool calls that Main let run as the script of the file tasks. Only their results count. */
  fileTasksCalls: z.array(z.string()).optional()
})
export type NewUserGuideProgress = z.infer<typeof progressSchema>

export function readNewUserGuideProgress(db: DbOrTx): NewUserGuideProgress | undefined {
  const row = db.select({ value: appStateTable.value }).from(appStateTable).where(eq(appStateTable.key, KEY)).get()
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
export function recordFileTasksCallTx(tx: DbOrTx, sessionId: string, toolCallId: string): void {
  const progress = readNewUserGuideProgress(tx)
  if (progress?.sessionId !== sessionId || progress.fileTasksCalls?.includes(toolCallId)) return
  const value: NewUserGuideProgress = { ...progress, fileTasksCalls: [...(progress.fileTasksCalls ?? []), toolCallId] }
  tx.update(appStateTable).set({ value, updatedAt: Date.now() }).where(eq(appStateTable.key, KEY)).run()
}

/**
 * Records that the conversation accepted a message, in the transaction that stores it. The first one starts
 * the task the user picked, also after × or "look around"; without a pick it ends the guide.
 */
export function acceptNewUserGuideSendTx(tx: DbOrTx, sessionId: string): void {
  const progress = readNewUserGuideProgress(tx)
  if (progress?.sessionId !== sessionId || progress.isTaskSent) return
  if (progress.task || progress.promisedNoContents)
    writeNewUserGuideProgressTx(tx, { ...progress, phase: 'working', isTaskSent: true })
  else if (progress.phase !== 'ended') writeNewUserGuideProgressTx(tx, { ...progress, phase: 'ended' })
}

/** Ends the guide for good when its conversation is deleted or handed to another Agent. */
export function endNewUserGuideTx(tx: DbOrTx, sessionIds: readonly string[]): void {
  const progress = readNewUserGuideProgress(tx)
  if (!progress || !sessionIds.includes(progress.sessionId)) return
  if (progress.phase === 'ended' && progress.isTaskSent) return
  // A pick that was never sent goes away, so a message after a restore cannot start it.
  const pick = progress.isTaskSent ? {} : { task: undefined, promisedNoContents: false }
  writeNewUserGuideProgressTx(tx, { ...progress, ...pick, phase: 'ended' })
}
