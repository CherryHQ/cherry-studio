import { redactionService } from '@main/ai/redaction/RedactionService'
import type { redactionRequestSchemas } from '@shared/ipc/schemas/redaction'
import type { IpcHandlersFor } from '@shared/ipc/types'

/** Thin IPC adapters delegating redaction commands to RedactionService. */
export const redactionHandlers: IpcHandlersFor<typeof redactionRequestSchemas> = {
  'redaction.reveal_value': async ({ valueHash }) => ({
    value: redactionService.revealValue(valueHash)
  }),
  'redaction.whitelist_by_hash': async ({ valueHash, note }) => ({
    added: await redactionService.whitelistByHash(valueHash, note)
  }),
  'redaction.clear_logs': async () => ({
    deletedCount: redactionService.clearLogs()
  }),
  'redaction.cleanup_expired': async ({ retentionDays }) => ({
    deletedCount: redactionService.cleanupExpired(retentionDays)
  })
}
