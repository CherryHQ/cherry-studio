import { ChevronRight, Loader2, TriangleAlert } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { ResourceIdentityRow } from '@renderer/components/chat/messages/tools/agent'
import { cn } from '@renderer/utils/style'
import type {
  AgentConfigChangePreview as ConfigPreview,
  AgentConfigPreviewFailureCode
} from '@shared/ai/agentConfigToolOutput'

const BLOCKED_REASON_KEYS = {
  approval_unavailable: 'agent.toolPermission.agent_config.blocked.approval_unavailable',
  protected_builtin_agent: 'agent.toolPermission.agent_config.blocked.protected_builtin_agent',
  no_changes: 'agent.toolPermission.agent_config.blocked.no_changes',
  forbidden_permission_mode: 'agent.toolPermission.agent_config.blocked.forbidden_permission_mode',
  invalid_request: 'agent.toolPermission.agent_config.blocked.invalid_request'
} satisfies Record<Exclude<AgentConfigPreviewFailureCode, 'preview_failed'>, string>

/**
 * Approval body for an Agent or Assistant create or settings change, read from main: the new resource's
 * identity, or each changed field as `current → new`. The raw arguments stay one click away, and on
 * screen until the preview arrives or when it cannot be built.
 */
export function AgentConfigChangePreview({
  status,
  data,
  statusId,
  isSubmitting,
  onRetry,
  args
}: {
  status: 'loading' | 'ready' | 'failed'
  data?: ConfigPreview
  statusId?: string
  isSubmitting?: boolean
  onRetry?: () => void
  args: ReactNode
}) {
  const { t } = useTranslation()
  const [showArgs, setShowArgs] = useState(false)
  const [showFull, setShowFull] = useState(false)

  if (status === 'loading') {
    return (
      <div data-testid="agent-config-change-preview">
        <div id={statusId} role="status" className="flex items-center gap-1.5 text-muted-foreground text-xs">
          <Loader2 aria-hidden="true" className="size-3 animate-spin" />
          {t('agent.toolPermission.agent_config.loading')}
        </div>
        {args}
      </div>
    )
  }

  if (status === 'failed' || !data?.ok) {
    const code = data?.ok === false ? data.code : 'preview_failed'
    const isRetryable = code === 'preview_failed'
    const reason = t(isRetryable ? 'agent.toolPermission.agent_config.error' : BLOCKED_REASON_KEYS[code])
    return (
      <div data-testid="agent-config-change-preview">
        <div className="rounded-[10px] border border-warning-border bg-warning-subtle px-2.5 py-2 text-warning-subtle-foreground text-xs">
          <div id={statusId} role="alert" className="flex items-start gap-1.5">
            <TriangleAlert aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
            {reason}
          </div>
          {isRetryable && onRetry && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="mt-2"
              disabled={isSubmitting}
              onClick={onRetry}>
              {t('common.retry')}
            </Button>
          )}
        </div>
        {args}
      </div>
    )
  }

  const { resource, summary = [], details = [] } = data
  return (
    <div data-testid="agent-config-change-preview">
      {resource ? (
        <ResourceIdentityRow
          kind={resource.kind}
          name={resource.name}
          emoji={resource.emoji}
          meta={[resource.description, ...resource.highlights].filter(Boolean).join(' · ')}
        />
      ) : (
        <>
          <div className="font-medium text-muted-foreground text-xs">
            {t('agent.toolPermission.agent_config.changes')}
          </div>
          <ul className="mt-1 space-y-1">
            {summary.map((line) => (
              <li key={line} className="break-words text-foreground text-xs leading-4">
                {line}
              </li>
            ))}
          </ul>
          {details.length ? (
            <>
              <button
                type="button"
                aria-expanded={showFull}
                className="mt-2 flex items-center gap-1 text-muted-foreground text-xs hover:text-foreground"
                onClick={() => setShowFull((shown) => !shown)}>
                <ChevronRight
                  aria-hidden="true"
                  className={cn('size-3 transition-transform', showFull && 'rotate-90')}
                />
                {t('agent.toolPermission.agent_config.full_text')}
              </button>
              {showFull
                ? details.map(({ field, from, to }) => (
                    <div key={field} className="mt-1.5 space-y-1 text-xs">
                      <div className="font-medium text-muted-foreground">{field}</div>
                      <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted px-2 py-1.5 text-muted-foreground line-through">
                        {from}
                      </pre>
                      <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted px-2 py-1.5 text-foreground">
                        {to}
                      </pre>
                    </div>
                  ))
                : null}
            </>
          ) : null}
        </>
      )}
      <button
        type="button"
        aria-expanded={showArgs}
        className="mt-2 flex items-center gap-1 text-muted-foreground text-xs hover:text-foreground"
        onClick={() => setShowArgs((shown) => !shown)}>
        <ChevronRight aria-hidden="true" className={cn('size-3 transition-transform', showArgs && 'rotate-90')} />
        {t('message.tools.sections.input')}
      </button>
      {showArgs ? args : null}
    </div>
  )
}
