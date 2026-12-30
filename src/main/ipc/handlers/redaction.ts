import { redactionAuditService } from '@data/services/RedactionAuditService'
import { redactionService } from '@main/ai/redaction/RedactionService'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'
import type { redactionRequestSchemas } from '@shared/ipc/schemas/redaction'
import type { IpcContext, IpcHandlersFor } from '@shared/ipc/types'

function requireManagedSender({ senderId }: IpcContext) {
  if (senderId === null) throw new IpcError(IpcErrorCode.FORBIDDEN_SENDER)
}

/** Only managed windows may inspect audit data or change redaction policy. */
export const redactionHandlers: IpcHandlersFor<typeof redactionRequestSchemas> = {
  'redaction.search_requests': async ({ search, ...filter }, context) => {
    requireManagedSender(context)
    return redactionAuditService.listRequests(filter, search)
  },
  'redaction.search_values': async ({ search, ...filter }, context) => {
    requireManagedSender(context)
    return redactionAuditService.listDistinctValues(filter, search)
  },
  'redaction.update_settings': async (change, context) => {
    requireManagedSender(context)
    await redactionService.updateSettings(change)
  },
  'redaction.reveal_value': async ({ valueHash }, context) => {
    requireManagedSender(context)
    return { value: redactionService.revealValue(valueHash) }
  },
  'redaction.whitelist_by_hash': async ({ valueHash, note }, context) => {
    requireManagedSender(context)
    return { added: await redactionService.whitelistByHash(valueHash, note) }
  },
  'redaction.clear_logs': async (_, context) => {
    requireManagedSender(context)
    return { deletedCount: redactionService.clearLogs() }
  },
  'redaction.cleanup_expired': async ({ retentionDays }, context) => {
    requireManagedSender(context)
    return { deletedCount: redactionService.cleanupExpired(retentionDays) }
  }
}
