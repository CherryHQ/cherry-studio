import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { Badge, Button } from '@cherrystudio/ui'
import AskUserQuestionComposer from '@renderer/components/composer/variants/AskUserQuestionComposer'
import { findLatestPendingAskUserQuestionRequest } from '@renderer/components/composer/variants/askUserQuestionComposerRequest'
import PermissionRequestComposer from '@renderer/components/composer/variants/PermissionRequestComposer'
import { findNextPendingPermissionRequest } from '@renderer/components/composer/variants/permissionRequestComposerRequest'
import { useDataChange } from '@renderer/data/hooks/useDataApi'
import { ipcApi } from '@renderer/ipc'
import type { CherryMessagePart } from '@shared/data/types/message'
import { CONVERSATION_ROUTES } from '@shared/utils/conversationRoute'

import { useOptionalMessageListActions } from '../MessageListProvider'
import type { MessageToolApprovalInput } from '../types'
import { isAgentDeliveryMissing, shouldPollSessionDelivery } from './agent/sessionDeliveryStatus'
import { parseSessionCreateResult } from './agent/sessionToolResult'

export function AgentDelegationCard({ output }: { output: unknown }) {
  const receipt = parseSessionCreateResult(output)
  const { t } = useTranslation()
  const actions = useOptionalMessageListActions('tool')
  const [submitting, setSubmitting] = useState(false)
  const [actionError, setActionError] = useState<string>()
  const originSessionId = receipt?.originSessionId ?? receipt?.delivery?.sender?.sessionId
  const requestId = receipt?.requestId
  // A delegation row that is gone can never come back: once the read reports
  // it missing, stop polling and drop the stale snapshot below instead of
  // presenting it as still running. The flag is state because SWR's
  // refreshInterval option is read before the error it produces lands.
  const [isMissingData, setIsMissingData] = useState(false)
  const { data, error, mutate } = useSWR(
    originSessionId && requestId ? ['agent-delegation', originSessionId, requestId] : null,
    // Delegation reads stay on IpcApi (not DataApi): the snapshot mixes SQLite
    // delivery data with live transient approvals from the lifecycle registry.
    // Pure SQLite delivery projections use DataApi (`useLiveSessionDelivery`);
    // retry orchestration stays in the lifecycle service for both.
    () => ipcApi.request('ai.agent.delegation.read', { originSessionId: originSessionId!, requestId: requestId! }),
    // The read resolves the live retry through the original receipt, so a
    // retryable failure keeps polling: a retry from a detached target window
    // then un-stales this mounted card without refocus or remount. Permanent
    // failures the service refuses to retry stop polling instead.
    {
      refreshInterval: isMissingData ? 0 : (snapshot) => (shouldPollSessionDelivery(snapshot?.delivery) ? 1000 : 0),
      shouldRetryOnError: false
    }
  )
  useEffect(() => {
    if (isAgentDeliveryMissing(error)) {
      setIsMissingData(true)
      return
    }
    // A later successful read (focus revalidation, or a matching data-change
    // notification after an archived target was restored) clears the missing
    // state instead of leaving the mounted card stuck on it forever.
    if (data && isMissingData) setIsMissingData(false)
  }, [data, error, isMissingData])
  const liveData = isMissingData ? undefined : data
  // Targeted revalidation: delivery mutations publish messages effects naming
  // the exact message ids they changed, so only this delegation (or the
  // follow-up its snapshot resolved to) revalidates the card.
  useDataChange('/agent-sessions/:sessionId/messages', (effects) => {
    if (!originSessionId || !requestId) return
    if (data === null) return
    if (data && !shouldPollSessionDelivery(data.delivery)) return
    // A card latched missing from an earlier NOT_FOUND read still revalidates
    // on a notification naming this delegation: the match below (origin
    // session + receipt/request id from props) is precise enough to recover
    // it if the read succeeds now, e.g. after the target was restored.
    const liveSessionId = data?.targetSessionId ?? receipt?.sessionId
    const knownIds = new Set([requestId, data?.requestId].filter((id): id is string => Boolean(id)))
    const relevant = effects.some((effect) => {
      const sid = effect.routeParams?.sessionId
      if (sid !== originSessionId && sid !== liveSessionId) return false
      if (!effect.entityIds?.length) return true
      return effect.entityIds.some((id) => knownIds.has(id))
    })
    if (relevant) void mutate()
  })
  if (!originSessionId || !requestId) return null

  const parts: CherryMessagePart[] = (liveData?.approvals ?? []).map((approval) => ({
    type: `tool-${approval.toolName}`,
    toolCallId: approval.toolCallId,
    state: 'approval-requested',
    input: approval.input,
    approval: { id: approval.approvalId }
  }))
  const partsByMessageId = { [liveData?.delivery.turnRef ?? requestId]: parts }
  const question = findLatestPendingAskUserQuestionRequest(partsByMessageId)
  const permission = question ? null : findNextPendingPermissionRequest(partsByMessageId)
  const label = isMissingData
    ? t('message.tools.error')
    : liveData?.approvals.length
      ? t('chat.message.flow.status.awaiting_input')
      : liveData?.delivery.error?.code === 'CANCELLED'
        ? t('message.tools.cancelled')
        : liveData?.delivery.outcome === 'failed' || liveData?.delivery.status === 'failed'
          ? t('message.tools.error')
          : liveData?.delivery.outcome === 'interrupted'
            ? t('message.tools.cancelled')
            : liveData?.terminal
              ? t('agent.tasks.logs.completed')
              : liveData?.delivery.status === 'delivering'
                ? t('message.tools.status.running')
                : t('message.tools.pending')

  const respond = async ({ match, approved, reason, updatedInput }: MessageToolApprovalInput) => {
    const ok = await ipcApi.request('ai.agent.delegation.respond', {
      originSessionId,
      requestId,
      approvalId: match.approvalId,
      approved,
      reason,
      updatedInput
    })
    if (!ok) throw new Error(t('agent.toolPermission.error.sendFailed'))
    await mutate()
  }
  const cancel = async () => {
    setSubmitting(true)
    setActionError(undefined)
    try {
      await ipcApi.request('ai.agent.delegation.cancel', { originSessionId, requestId })
      await mutate()
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSubmitting(false)
    }
  }
  const route = CONVERSATION_ROUTES.agent
  return (
    <div
      className="min-w-0 space-y-3 overflow-hidden rounded-lg border border-border bg-background p-3"
      data-testid="agent-delegation-card">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-sm">{liveData?.agentName ?? t('message.tools.sessionCreate.untitled')}</span>
        <Badge variant="outline">{label}</Badge>
      </div>
      {liveData?.workspacePath && (
        <div className="break-all text-muted-foreground text-xs">{liveData.workspacePath}</div>
      )}
      {(error || actionError) && (
        <div role="alert" className="text-error text-xs">
          {actionError ?? String(error)}
        </div>
      )}
      {liveData?.delivery.error && <div className="text-error text-xs">{liveData.delivery.error.message}</div>}
      {question && <AskUserQuestionComposer key={question.approvalId} request={question} onRespond={respond} />}
      {permission && (
        <PermissionRequestComposer
          keyboardShortcuts={false}
          key={permission.approvalId}
          request={permission}
          onRespond={respond}
        />
      )}
      <div className="flex justify-between gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={() =>
            void actions?.navigateToRoute?.({ path: route.path, query: { [route.keyParam]: receipt.sessionId } })
          }>
          {t('message.tools.sessionCreate.open')}
        </Button>
        {!liveData?.terminal && !isMissingData && (
          <Button variant="outline" size="sm" disabled={submitting || !liveData} onClick={() => void cancel()}>
            {t('common.cancel')}
          </Button>
        )}
      </div>
    </div>
  )
}
