import { useCallback } from 'react'

import { loggerService } from '@logger'
import type { MessageToolApprovalInput } from '@renderer/components/chat/messages/types'
import { ipcApi } from '@renderer/ipc'
import { streamDispatchService } from '@renderer/services/aiTransport'

const logger = loggerService.withContext('useToolApprovalBridge')

type ToolApprovalRespondFn = (args: MessageToolApprovalInput) => Promise<void> | void

/**
 * Tool-approval flow.
 *
 * The renderer is NOT a writer of approval state. It only delivers the
 * user's decision to Main via `ai.tool.respond_approval`. Main is the single
 * authority: it applies the decision to the DB-authoritative anchor parts and
 * persists, then (Claude-Agent) resolves the live `canUseTool` or (MCP)
 * dispatches `continue-conversation` once every approval on the turn is
 * decided.
 */
export function useToolApprovalBridge(topicId: string): ToolApprovalRespondFn {
  return useCallback(
    async ({ match, approved, reason, updatedInput }) => {
      const approvalId = match.approvalId

      try {
        const result = await streamDispatchService.trackTurnStart(
          topicId,
          () =>
            ipcApi.request('ai.tool.respond_approval', {
              approvalId,
              approved,
              reason,
              updatedInput,
              topicId,
              anchorId: match.messageId
            }),
          (response) => Boolean(response?.ok)
        )
        // Main signals failure via a resolved `{ ok: false }` (e.g. anchor deleted). Surface it as
        // a rejection so the caller resets the card instead of leaving it stuck "submitting".
        if (!result?.ok) {
          throw new Error('Main rejected the tool-approval decision')
        }
      } catch (error) {
        logger.error('Failed to deliver tool-approval decision to main', {
          approvalId,
          approved,
          error: error instanceof Error ? error.message : String(error)
        })
        throw error instanceof Error ? error : new Error(String(error))
      }
    },
    [topicId]
  )
}
