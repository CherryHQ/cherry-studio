import { Check, ChevronRight, CircleAlert, Copy, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import MessageImageBlock from '@renderer/components/chat/messages/blocks/MessageImageBlock'
import MessageTimelineMarker from '@renderer/components/chat/messages/blocks/MessageTimelineMarker'
import { MessageUserLayout } from '@renderer/components/chat/messages/frame/MessageUserLayout'
import { useMessageRenderConfig } from '@renderer/components/chat/messages/MessageListProvider'
import {
  agentWorkspaceProvisioningService,
  type ProvisioningActivity
} from '@renderer/services/AgentWorkspaceProvisioningService'
import { usePluginNamespaceTranslation } from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import type { WorkspaceEnvironmentProgress } from '@shared/ipc/schemas/agent'

function ProvisioningLogs({ logs, failed }: { logs: readonly string[]; failed: boolean }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(failed)
  const output = useRef<HTMLPreElement>(null)
  const follow = useRef(true)
  const text = logs.join('\n')
  useEffect(() => {
    if (open && output.current && follow.current) output.current.scrollTop = output.current.scrollHeight
  }, [open, logs])
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      toast.success(t('common.copied'))
    } catch {
      toast.error(t('common.copy_failed'))
    }
  }
  return (
    <div className="text-muted-foreground">
      <div className="flex items-center justify-between">
        <button
          type="button"
          className="flex items-center gap-1 hover:text-foreground"
          aria-expanded={open}
          onClick={() => setOpen(!open)}>
          <ChevronRight className={open ? 'size-3 rotate-90' : 'size-3'} />
          {t('common.detail')}
        </button>
        {open && (
          <Button size="icon-sm" variant="ghost" aria-label={t('common.copy')} onClick={copy}>
            <Copy className="size-3" />
          </Button>
        )}
      </div>
      {open && (
        <pre
          ref={output}
          className="mt-1 max-h-48 overflow-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap wrap-anywhere select-text"
          onScroll={({ currentTarget: el }) => {
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8
          }}>
          {text}
        </pre>
      )}
    </div>
  )
}

function ProgressRing({ stage }: { stage?: WorkspaceEnvironmentProgress }) {
  const ratio =
    stage?.total &&
    stage.total > 0 &&
    stage.completed !== undefined &&
    stage.completed >= 0 &&
    stage.completed <= stage.total
      ? stage.completed / stage.total
      : undefined
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" className="size-4 shrink-0 text-primary">
      <circle cx="10" cy="10" r="8" fill="none" stroke="currentColor" strokeWidth="2" opacity=".2" />
      <circle
        cx="10"
        cy="10"
        r="8"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        pathLength="1"
        strokeDasharray={String(ratio ?? 0.3) + ' 1'}
        className={ratio === undefined ? 'origin-center motion-safe:animate-spin' : '-rotate-90 origin-center'}
      />
    </svg>
  )
}

export function WorkspaceProvisioningCard({
  sessionId,
  activity,
  showPreview = true
}: {
  sessionId: string
  activity: ProvisioningActivity
  showPreview?: boolean
}) {
  const { t } = useTranslation()
  const { t: translate } = usePluginNamespaceTranslation(activity.pluginId)
  const { messageStyle } = useMessageRenderConfig()
  const bubble = messageStyle === 'bubble'
  const { stages, status } = activity
  const failed = status === 'failed'
  const done = status === 'completed'
  const busy = status === 'stopping' || status === 'switching'
  const [expanded, setExpanded] = useState(failed)
  const current = stages.at(-1)
  const warning = activity.warningKey
  const completedTitle = t('agent.session.derived_workspace.menu_title') + ' · ' + t('common.completed')
  const title = activity.cleanupFailed
    ? t('agent.session.derived_workspace.cleanup_failed')
    : failed
      ? t('agent.session.derived_workspace.create_failed')
      : done
        ? warning
          ? [completedTitle, translate(warning, { defaultValue: '' })].filter(Boolean).join(' · ')
          : completedTitle
        : busy
          ? t('common.loading')
          : current
            ? translate(current.stageKey, { defaultValue: t('agent.session.derived_workspace.creating') })
            : t('agent.session.derived_workspace.creating')
  const cancel = () => agentWorkspaceProvisioningService.decide(sessionId, 'cancel')
  const images = [...(activity.images ?? [])]
  const hasPreview =
    showPreview && (!done || activity.text.length > 0 || activity.files.length > 0 || images.length > 0)
  const attachments = (images.length > 0 || activity.files.length > 0) && (
    <div
      className={cn(
        'flex max-w-full flex-col',
        bubble ? 'items-end' : 'items-start',
        !bubble && activity.text && 'mt-2'
      )}>
      {images.length > 0 && (
        <MessageImageBlock
          sources={images}
          thumbnail
          className={cn(bubble ? 'mb-2 justify-end' : 'justify-start', activity.files.length > 0 && 'mb-2')}
        />
      )}
      {activity.files.length > 0 && (
        <div className="text-xs text-muted-foreground">
          {activity.files.map((name, index) => (
            <div key={index}>{name}</div>
          ))}
        </div>
      )}
    </div>
  )
  const promptText = activity.text && (
    <div
      className={cn(
        'message-content-container mt-0 max-w-full whitespace-pre-wrap wrap-anywhere',
        bubble && 'self-end rounded-[10px] bg-[var(--chat-user)] px-4 py-2.5'
      )}>
      {activity.text}
    </div>
  )
  return (
    <div className={done ? 'py-1' : 'py-3'}>
      {hasPreview && (
        <div className="mb-6">
          <MessageUserLayout>
            {bubble ? (
              <>
                {attachments}
                {promptText}
              </>
            ) : (
              <>
                {promptText}
                {attachments}
              </>
            )}
          </MessageUserLayout>
        </div>
      )}
      {done ? (
        <MessageTimelineMarker>
          {warning ? (
            <CircleAlert className="size-3.5 shrink-0 text-warning" />
          ) : (
            <Check className="size-3.5 shrink-0" />
          )}
          <span className="text-center wrap-anywhere">{title}</span>
        </MessageTimelineMarker>
      ) : (
        <MessageTimelineMarker interactive>
          <button
            type="button"
            className="flex min-w-0 items-center gap-1.5 text-center hover:text-foreground"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}>
            {failed ? <CircleAlert className="size-4 shrink-0 text-destructive" /> : <ProgressRing stage={current} />}
            <span className="wrap-anywhere" aria-live="polite">
              {title}
            </span>
            <ChevronRight className={expanded ? 'size-3 shrink-0 rotate-90' : 'size-3 shrink-0'} />
          </button>
          {!busy && (
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t('agent.session.derived_workspace.cancel')}
              onClick={cancel}>
              <X className="size-3" />
            </Button>
          )}
        </MessageTimelineMarker>
      )}
      {!done && expanded && (
        <div className="mx-auto mb-3 w-full max-w-xl space-y-2 rounded-lg border p-3 text-sm">
          {stages.map((stage, index) => (
            <div className="flex items-center gap-2" key={index}>
              {stage.warningKey ? (
                <CircleAlert className="size-4 shrink-0 text-warning" />
              ) : index < stages.length - 1 ? (
                <Check className="size-4" />
              ) : failed ? (
                <CircleAlert className="size-4 shrink-0 text-destructive" />
              ) : (
                <ProgressRing stage={stage} />
              )}
              {translate(stage.warningKey ?? stage.stageKey, {
                defaultValue: t('agent.session.derived_workspace.creating')
              })}
            </div>
          ))}
          {activity.logs.length > 0 && <ProvisioningLogs logs={activity.logs} failed={failed} />}
          {!busy && (
            <div className="flex justify-end gap-2">
              {failed && (
                <Button size="sm" onClick={() => agentWorkspaceProvisioningService.decide(sessionId, 'retry')}>
                  {t('common.retry')}
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                onClick={() => agentWorkspaceProvisioningService.decide(sessionId, 'skip')}>
                {t('agent.session.derived_workspace.use_original')}
              </Button>
              <Button size="sm" variant="ghost" onClick={cancel}>
                {t('common.cancel')}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
