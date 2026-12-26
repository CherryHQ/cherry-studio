import { Bot, CheckCircle2, ChevronRight, CircleStop, Loader2, TriangleAlert } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import { Badge, Button, Tooltip } from '@cherrystudio/ui'
import { AssistantAvatarImage, AvatarGlyph } from '@renderer/components/Avatar/AssistantAvatarImage'
import { renderAgentEntityIcon } from '@renderer/components/chat/resourceList/base'
import AskUserQuestionComposer from '@renderer/components/composer/variants/AskUserQuestionComposer'
import { findLatestPendingAskUserQuestionRequest } from '@renderer/components/composer/variants/askUserQuestionComposerRequest'
import PermissionRequestComposer from '@renderer/components/composer/variants/PermissionRequestComposer'
import { findNextPendingPermissionRequest } from '@renderer/components/composer/variants/permissionRequestComposerRequest'
import { useDataChange } from '@renderer/data/hooks/useDataApi'
import { useAgents } from '@renderer/hooks/agent/useAgent'
import { useAgentSessionContextUsage } from '@renderer/hooks/agent/useAgentSessionContextUsage'
import { useModelById } from '@renderer/hooks/useModel'
import { ipcApi } from '@renderer/ipc'
import { cn } from '@renderer/utils/style'
import type { CherryMessagePart } from '@shared/data/types/message'
import type { UniqueModelId } from '@shared/data/types/model'
import { CONVERSATION_ROUTES } from '@shared/utils/conversationRoute'

import { PlaceholderShimmerText } from '../blocks/PlaceholderShimmerText'
import {
  useOptionalIsAgentToolFlowActive,
  useOptionalMessageListActions,
  useOptionalMessageListMeta
} from '../MessageListProvider'
import type { MessageToolApprovalInput } from '../types'
import { parseSessionCreateResult } from './agent/sessionToolResult'

function formatModelLabel(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const parts = trimmed.split('/')
  return parts[parts.length - 1] || trimmed
}

const DELEGATION_PURPOSE_MAX_CHARS = 24

function formatDelegationPurpose(raw: string | undefined, maxChars = DELEGATION_PURPOSE_MAX_CHARS): string | undefined {
  if (!raw) return undefined
  const normalized = raw.replace(/\s+/g, ' ').trim()
  if (!normalized) return undefined
  const chars = [...normalized]
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : normalized
}

function formatElapsedDuration(startedAt: string | undefined, endAtMs: number): string | undefined {
  if (!startedAt) return undefined
  const startMs = Date.parse(startedAt)
  if (!Number.isFinite(startMs)) return undefined
  const seconds = Math.max(0, Math.round((endAtMs - startMs) / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const remSeconds = seconds % 60
  return remSeconds > 0 ? `${minutes}m ${remSeconds}s` : `${minutes}m`
}

export function AgentDelegationCard({ output, titleHint }: { output: unknown; titleHint?: string }) {
  const receipt = parseSessionCreateResult(output)
  const { t } = useTranslation()
  const actions = useOptionalMessageListActions('tool')
  const meta = useOptionalMessageListMeta?.() ?? null
  const isToolFlowActive = useOptionalIsAgentToolFlowActive?.()
  const [submitting, setSubmitting] = useState(false)
  const [actionError, setActionError] = useState<string>()
  const [nowMs, setNowMs] = useState(() => Date.now())
  const originSessionId = receipt?.originSessionId ?? receipt?.delivery?.sender?.sessionId
  const requestId = receipt?.requestId
  const targetSessionIdFallback = receipt?.sessionId ?? ''
  const { data, error, mutate } = useSWR(
    originSessionId && requestId ? ['agent-delegation', originSessionId, requestId] : null,
    () => ipcApi.request('ai.agent.delegation.read', { originSessionId: originSessionId!, requestId: requestId! }),
    { refreshInterval: (snapshot) => (snapshot?.terminal ? 0 : 1000), shouldRetryOnError: false }
  )

  const targetSessionId = data?.targetSessionId ?? targetSessionIdFallback
  useDataChange('/agent-sessions/:sessionId', (effects) => {
    if (
      targetSessionId &&
      !data?.taskTitle &&
      effects.some(
        (effect) =>
          !effect.entityIds ||
          effect.entityIds.includes(targetSessionId) ||
          (originSessionId ? effect.entityIds.includes(originSessionId) : false)
      )
    ) {
      void mutate()
    }
  })
  const selectedModelId =
    data?.localModel?.kind === 'cherry'
      ? data.localModel.modelId
      : ((data?.model as UniqueModelId | null | undefined) ?? null)
  const { model: cherryModel } = useModelById(selectedModelId)
  const contextUsage = useAgentSessionContextUsage(targetSessionId || undefined)
  const { agents } = useAgents({ includeDisabledLocal: true })

  const isInlineDelegation = receipt?.delivery?.delegation === true
  const shouldTickDuration = Boolean(isInlineDelegation && data && !data.terminal && data.startedAt)
  useEffect(() => {
    if (!shouldTickDuration) return
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [shouldTickDuration])

  if (!originSessionId || !requestId) return null

  const parts: CherryMessagePart[] = (data?.approvals ?? []).map((approval) => ({
    type: `tool-${approval.toolName}`,
    toolCallId: approval.toolCallId,
    state: 'approval-requested',
    input: approval.input,
    approval: { id: approval.approvalId }
  }))
  const partsByMessageId = { [data?.delivery.turnRef ?? requestId]: parts }
  const question = findLatestPendingAskUserQuestionRequest(partsByMessageId)
  const permission = question ? null : findNextPendingPermissionRequest(partsByMessageId)
  const isAwaitingInput = Boolean(data?.approvals.length)
  const isReviewing = !isAwaitingInput && Boolean(data?.reviewingApprovals?.length)
  const isCancelled = data?.delivery.error?.code === 'CANCELLED' || data?.delivery.outcome === 'interrupted'
  const isFailed = !isCancelled && (data?.delivery.outcome === 'failed' || data?.delivery.status === 'failed')
  const isCompleted = Boolean(data?.terminal && !isFailed && !isCancelled)
  const isRunning = !isAwaitingInput && !isFailed && !isCancelled && !isCompleted
  const label = isAwaitingInput
    ? t('chat.message.flow.status.awaiting_input')
    : isReviewing
      ? t('agent.delegation.reviewing_permission')
      : isCancelled
        ? t('message.tools.cancelled')
        : isFailed
          ? t('message.tools.error')
          : isCompleted
            ? t('agent.tasks.logs.completed')
            : data?.delivery.status === 'delivering'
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
  const isActive = Boolean(data && !data.terminal && !isFailed && !isCancelled)
  const statusBadgeClass = isFailed
    ? 'border-error-border bg-error-subtle text-error-subtle-foreground'
    : isActive
      ? 'border-primary/25 bg-primary/5 text-primary'
      : 'text-muted-foreground'

  const targetAgentId = data?.delivery.receiver.agentId ?? receipt.delivery?.receiver?.agentId ?? receipt.agentId
  const targetAgent = targetAgentId ? agents.find((candidate) => candidate.id === targetAgentId) : undefined
  const targetProfile = targetAgentId ? meta?.authorProfiles?.get(targetAgentId) : undefined
  const targetLocalPresetId = targetAgent?.type === 'local' ? targetAgent.localRuntime?.presetId : undefined
  const agentName =
    data?.agentName ??
    receipt.delivery?.receiverSnapshot?.agentName ??
    targetProfile?.name ??
    t('message.tools.sessionCreate.untitled')
  const rawTaskTitle =
    data?.taskTitle?.trim() || receipt.delivery?.receiverSnapshot?.sessionName?.trim() || titleHint?.trim() || undefined
  const taskTitle = rawTaskTitle && rawTaskTitle !== agentName ? rawTaskTitle : undefined
  const modelLabel =
    formatModelLabel(data?.activeModelName) ??
    cherryModel?.name ??
    (data?.localModel?.kind === 'native' ? formatModelLabel(data.localModel.modelId) : undefined) ??
    formatModelLabel(contextUsage.usage?.model)
  const flowToolCallId = `delegation:${requestId}`
  const isSelected = isToolFlowActive?.(flowToolCallId) ?? false
  const route = CONVERSATION_ROUTES.agent

  const openSidePane = () => {
    if (actions?.openAgentToolFlow) {
      actions.openAgentToolFlow({
        toolCallId: flowToolCallId,
        title: taskTitle || agentName,
        delegationSessionId: targetSessionId,
        ...(targetAgentId ? { delegationAgentId: targetAgentId } : {})
      })
      return
    }
    void actions?.navigateToRoute?.({ path: route.path, query: { [route.keyParam]: targetSessionId } })
  }

  if (isInlineDelegation) {
    const StatusIcon =
      isFailed || isAwaitingInput ? TriangleAlert : isCancelled ? CircleStop : isCompleted ? CheckCircle2 : Loader2
    const statusIconClass = isFailed
      ? 'text-error'
      : isAwaitingInput
        ? 'text-warning'
        : isCancelled
          ? 'text-muted-foreground'
          : isCompleted
            ? 'text-success'
            : 'text-info motion-safe:animate-spin'
    const hasInteractiveBody = Boolean(error || actionError || data?.delivery.error || question || permission)
    const endAtMs = data?.terminal ? Date.parse(data.delivery.statusAt) || nowMs : nowMs
    const durationText = formatElapsedDuration(data?.startedAt, endAtMs)
    const statusWithDuration = durationText ? `${label} · ${durationText}` : label

    const activity = data?.activity
    let livePurpose: string | undefined
    if (isAwaitingInput) {
      livePurpose = t('agent.delegation.activity.awaiting_approval', { tool: activity?.detail ?? '' })
    } else if (isReviewing) {
      livePurpose = t('agent.delegation.activity.reviewing_approval', { tool: activity?.detail ?? '' })
    } else if (isRunning) {
      switch (activity?.kind) {
        case 'tool':
          livePurpose = t('agent.delegation.activity.tool', { tool: activity.detail ?? '' })
          break
        case 'thinking':
          livePurpose = t('agent.delegation.activity.thinking')
          break
        case 'writing':
          livePurpose = t('agent.delegation.activity.writing')
          break
        default:
          livePurpose = t('agent.delegation.activity.starting')
          break
      }
    }

    const rawPurpose = isAwaitingInput || isReviewing ? livePurpose : taskTitle || livePurpose
    const displayPurpose = formatDelegationPurpose(rawPurpose)

    return (
      <div className="min-w-0 space-y-2" data-testid="agent-delegation-card">
        <div className="group flex w-full max-w-[580px] items-center gap-1.5">
          <button
            type="button"
            data-testid="inline-delegation-trigger"
            aria-pressed={isSelected}
            onClick={openSidePane}
            title={rawPurpose ? `${agentName} · ${rawPurpose}` : agentName}
            className={cn(
              'flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-xl border border-border-subtle bg-muted/20 px-3 py-2 text-left transition-colors hover:bg-accent/55 focus-visible:border-ring',
              isSelected && 'border-border bg-accent'
            )}>
            <StatusIcon aria-hidden="true" className={cn('size-3.5 shrink-0', statusIconClass)} />
            <span
              className="inline-flex size-4 shrink-0 items-center justify-center"
              data-testid="inline-delegation-agent-logo"
              aria-hidden="true">
              {targetAgent ? (
                renderAgentEntityIcon('emoji', targetAgent, null, 16)
              ) : targetProfile?.avatarIcon ? (
                <span className="inline-flex items-center justify-center">{targetProfile.avatarIcon}</span>
              ) : targetProfile?.avatar ? (
                <AssistantAvatarImage
                  src={/^https?:|^file:|^data:|^\//.test(targetProfile.avatar) ? targetProfile.avatar : undefined}
                  alt=""
                  size={16}
                  className="rounded-full object-cover"
                  fallback={<AvatarGlyph emoji={targetProfile.avatar} size={16} />}
                />
              ) : (
                <Bot className="size-3.5 text-muted-foreground" />
              )}
            </span>
            <span className="shrink-0 text-[13px] font-medium leading-5 text-foreground">{agentName}</span>
            {modelLabel ? (
              <span
                data-testid="inline-delegation-model-pill"
                title={modelLabel}
                className="inline-flex max-w-[160px] shrink-0 items-center truncate rounded-md bg-muted px-1.5 py-0.5 text-[11px] font-medium leading-4 text-muted-foreground">
                {modelLabel}
              </span>
            ) : null}
            {displayPurpose ? (
              <span
                data-testid="inline-delegation-summary"
                title={rawPurpose}
                className="min-w-0 flex-1 truncate text-xs leading-4 text-muted-foreground">
                {isRunning ? (
                  <PlaceholderShimmerText className="block truncate">{displayPurpose}</PlaceholderShimmerText>
                ) : (
                  displayPurpose
                )}
              </span>
            ) : null}
            <span className="ml-auto flex shrink-0 items-center gap-1.5">
              {isRunning ? (
                <PlaceholderShimmerText className="shrink-0 text-xs font-medium tabular-nums text-muted-foreground">
                  {statusWithDuration}
                </PlaceholderShimmerText>
              ) : (
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{statusWithDuration}</span>
              )}
              <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            </span>
          </button>
          {!data?.terminal && !isFailed && !isCancelled && (
            <Tooltip content={t('common.cancel')}>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t('common.cancel')}
                disabled={submitting || !data}
                onClick={() => void cancel()}
                className="size-7 shrink-0 text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100">
                <CircleStop className="size-3.5" />
              </Button>
            </Tooltip>
          )}
        </div>
        {hasInteractiveBody && (
          <div className="min-w-0 space-y-2 overflow-hidden rounded-xl border border-border-subtle bg-background-subtle/40 p-3">
            {(error || actionError) && (
              <div role="alert" className="text-error text-xs">
                {actionError ?? String(error)}
              </div>
            )}
            {data?.delivery.error && <div className="text-error text-xs">{data.delivery.error.message}</div>}
            {question && <AskUserQuestionComposer key={question.approvalId} request={question} onRespond={respond} />}
            {permission && (
              <PermissionRequestComposer
                keyboardShortcuts={false}
                key={permission.approvalId}
                agentName={agentName}
                localPresetId={targetLocalPresetId}
                request={permission}
                onRespond={respond}
              />
            )}
          </div>
        )}
      </div>
    )
  }

  const isManagedSystemWorkspace =
    receipt.workspace?.type === 'system' ||
    (typeof data?.workspacePath === 'string' && /[/\\]Agents[/\\]system[/\\]/.test(data.workspacePath))
  const visibleWorkspacePath = !isManagedSystemWorkspace ? data?.workspacePath : undefined

  return (
    <div
      className="min-w-0 space-y-2 overflow-hidden rounded-xl border border-border-subtle bg-background-subtle/40 px-3 py-2"
      data-testid="agent-delegation-card">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {targetAgent ? (
            <span className="inline-flex size-5 shrink-0 items-center justify-center" aria-hidden="true">
              {renderAgentEntityIcon('emoji', targetAgent, null, 20)}
            </span>
          ) : targetProfile?.avatarIcon ? (
            <span className="inline-flex size-5 shrink-0 items-center justify-center overflow-hidden rounded-full">
              {targetProfile.avatarIcon}
            </span>
          ) : targetProfile?.avatar ? (
            <AssistantAvatarImage
              src={/^https?:|^file:|^data:|^\//.test(targetProfile.avatar) ? targetProfile.avatar : undefined}
              alt=""
              size={20}
              className="rounded-full object-cover"
              fallback={<AvatarGlyph emoji={targetProfile.avatar} size={20} />}
            />
          ) : null}
          <span className="shrink-0 font-medium text-foreground text-xs">{agentName}</span>
          {taskTitle && <span className="truncate text-muted-foreground text-xs">{taskTitle}</span>}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Badge variant="outline" className={cn('h-5 shrink-0 px-1.5 font-normal text-[11px]', statusBadgeClass)}>
            {label}
          </Badge>
          {!data?.terminal && (
            <Button
              variant="outline"
              size="sm"
              className="h-6 px-2 text-xs"
              disabled={submitting || !data}
              onClick={() => void cancel()}>
              {t('common.cancel')}
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-muted-foreground text-xs hover:text-foreground"
            onClick={() =>
              void actions?.navigateToRoute?.({ path: route.path, query: { [route.keyParam]: targetSessionId } })
            }>
            {t('message.tools.sessionCreate.open')}
          </Button>
        </div>
      </div>
      {visibleWorkspacePath && <div className="break-all text-muted-foreground text-xs">{visibleWorkspacePath}</div>}
      {(error || actionError) && (
        <div role="alert" className="text-error text-xs">
          {actionError ?? String(error)}
        </div>
      )}
      {data?.delivery.error && <div className="text-error text-xs">{data.delivery.error.message}</div>}
      {question && <AskUserQuestionComposer key={question.approvalId} request={question} onRespond={respond} />}
      {permission && (
        <PermissionRequestComposer
          keyboardShortcuts={false}
          key={permission.approvalId}
          agentName={agentName}
          localPresetId={targetLocalPresetId}
          request={permission}
          onRespond={respond}
        />
      )}
    </div>
  )
}
