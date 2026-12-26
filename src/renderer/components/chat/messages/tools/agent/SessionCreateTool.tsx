import { Check, Copy, GitBranchPlus } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { useTemporaryValue } from '@renderer/hooks/useTemporaryValue'
import { SESSION_CREATE_TOOL_NAME } from '@shared/ai/agentSessionDelivery'

import { useOptionalMessageListActions } from '../../MessageListProvider'
import type { ResolvedAgentToolPresentation, ToolInput, ToolOutput } from '../shared/agentToolTypes'
import type { ToolStatus } from '../shared/GenericTools'
import { extractToolErrorText } from '../toolError'
import { getSessionDeliveryStatus } from './sessionDeliveryStatus'
import { SessionTargetLink } from './SessionTargetLink'
import { getSessionCreateTargetAgentName, parseSessionCreateResult } from './sessionToolResult'

interface SessionCreateInput {
  message?: string
  title?: string
  workspaceId?: string
  cwd?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function getInput(input: ToolInput | Record<string, unknown> | undefined): SessionCreateInput {
  if (!isRecord(input)) return {}
  const record = input as Record<string, unknown>
  return {
    message: typeof record.message === 'string' ? record.message : undefined,
    title: typeof record.title === 'string' ? record.title : undefined,
    workspaceId: typeof record.workspace_id === 'string' ? record.workspace_id : undefined,
    cwd: typeof record.cwd === 'string' ? record.cwd : undefined
  }
}

interface SessionCreateProps {
  input?: ToolInput | Record<string, unknown>
  output?: ToolOutput
  hasError?: boolean
  isStreaming?: boolean
  status?: ToolStatus
}

function SessionCreateHeader({ input, output, hasError = false, isStreaming = false, status }: SessionCreateProps) {
  const { t } = useTranslation()
  const sessionInput = getInput(input)
  const result = parseSessionCreateResult(output)
  const title = sessionInput.title?.trim() || t('message.tools.sessionCreate.untitled')
  const targetAgentName = getSessionCreateTargetAgentName(result)
  const targetLabel = [targetAgentName, title].filter(Boolean).join(' / ')
  const available = !hasError && status !== 'cancelled' && status !== 'error'
  const actionLabel = isStreaming
    ? t('message.tools.sessionCreate.creating')
    : status === 'cancelled'
      ? t('message.tools.cancelled')
      : hasError || status === 'error'
        ? t('message.tools.error')
        : t('message.tools.sessionCreate.created')

  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <GitBranchPlus aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="shrink-0">{actionLabel}</span>
      <SessionTargetLink label={targetLabel} sessionId={available ? result?.sessionId : undefined} />
      {result?.delivery?.status && available && (
        <span
          className={
            result.delivery.status === 'failed'
              ? 'shrink-0 text-xs text-error'
              : 'shrink-0 text-xs text-muted-foreground'
          }>
          {getSessionDeliveryStatus(result.delivery.status, t)}
        </span>
      )}
    </div>
  )
}

function SessionCreateBody({ input, output, hasError = false }: SessionCreateProps) {
  const { t } = useTranslation()
  const actions = useOptionalMessageListActions('tool')
  const [copied, setCopied] = useTemporaryValue(false)
  const sessionInput = getInput(input)
  const result = parseSessionCreateResult(output)
  const senderId = result?.delivery?.sender?.agentId
  const sameAgent = senderId && senderId === (result?.delivery?.receiver?.agentId ?? result?.agentId)
  const message = sessionInput.message?.trim()
  const cwd = sessionInput.cwd?.trim()
  const errorText = hasError ? extractToolErrorText(output) : undefined

  const copySessionId = () => {
    if (!result?.sessionId || !actions?.copyText) return
    Promise.resolve(actions.copyText(result.sessionId, { successMessage: t('common.copied') }))
      .then(() => setCopied(true))
      .catch(() => actions.notifyError?.(t('message.copy.failed')))
  }

  return (
    <div className="min-w-0">
      {sameAgent && !sessionInput.workspaceId && !cwd && (
        <div className="text-xs text-muted-foreground">{t('message.tools.sessionCreate.inheritedContext')}</div>
      )}
      {cwd && (
        <div className="selectable break-all text-xs text-muted-foreground">
          {t('agent.toolPermission.workingDirectory')}: <span className="font-mono">{cwd}</span>
        </div>
      )}
      {message && (
        <div className="selectable whitespace-pre-wrap break-words text-sm leading-5">
          <span className="mr-2 text-xs text-muted-foreground">{t('message.tools.sessionCreate.firstMessage')}</span>
          {message}
        </div>
      )}
      {errorText ? (
        <div className="mt-3 rounded-md border border-error-border bg-error-subtle px-2.5 py-2 text-error-subtle-foreground text-xs">
          {errorText}
        </div>
      ) : null}

      {result?.sessionId ? (
        <div className="mt-1 flex min-w-0 items-center gap-2">
          <span className="shrink-0 text-foreground-tertiary text-xs">
            {t('message.tools.sessionCreate.sessionId')}
          </span>
          <OverflowTitle title={result.sessionId}>
            <code className="selectable min-w-0 flex-1 truncate text-foreground text-xs">{result.sessionId}</code>
          </OverflowTitle>
          {actions?.copyText ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={copied ? t('common.copied') : t('common.copy')}
              onClick={copySessionId}>
              {copied ? (
                <Check aria-hidden="true" size={13} className="text-success" />
              ) : (
                <Copy aria-hidden="true" size={13} />
              )}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

export function SessionCreateTool({
  input,
  output,
  hasError = false,
  isStreaming = false,
  status
}: SessionCreateProps): ResolvedAgentToolPresentation {
  return {
    interactiveHeader: true,
    key: SESSION_CREATE_TOOL_NAME,
    header: (
      <SessionCreateHeader
        input={input}
        output={output}
        hasError={hasError}
        isStreaming={isStreaming}
        status={status}
      />
    ),
    renderBody:
      getInput(input).message?.trim() || parseSessionCreateResult(output) || (hasError && extractToolErrorText(output))
        ? () => <SessionCreateBody input={input} output={output} hasError={hasError} />
        : undefined,
    bodyClassName: 'max-h-[28rem] pl-5 py-1'
  }
}
