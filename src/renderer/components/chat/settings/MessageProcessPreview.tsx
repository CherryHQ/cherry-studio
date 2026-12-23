import { ChevronRight, FileText, Lightbulb, Terminal } from 'lucide-react'
import type { FC } from 'react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { SegmentedControl, type SegmentedControlOption } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

export type MessageProcessPreviewView = 'live' | 'completed' | 'thought'

interface MessageProcessPreviewProps {
  thoughtAutoCollapse: boolean
  keepIntermediateAssistantText: boolean
  expandLiveProcess: boolean
  view: MessageProcessPreviewView
  onViewChange: (view: 'live' | 'completed') => void
}

const MessageProcessPreview: FC<MessageProcessPreviewProps> = ({
  thoughtAutoCollapse,
  keepIntermediateAssistantText,
  expandLiveProcess,
  view,
  onViewChange
}) => {
  const { t } = useTranslation()
  const activeTab: 'live' | 'completed' = view === 'completed' ? 'completed' : 'live'
  const tabOptions = useMemo<readonly SegmentedControlOption<'live' | 'completed'>[]>(
    () => [
      { value: 'live', label: t('settings.messages.process_preview.tab_live') },
      { value: 'completed', label: t('settings.messages.process_preview.tab_completed') }
    ],
    [t]
  )

  const processingLabel = t('message.processing').replace(/(?:\.{3}|…)\s*$/u, '')
  const processedLabel = t('message.tools.processed')
  const thinkingLabel = t('stream.thinking')
  const thoughtLabel = t('common.reasoning_content')
  const isLiveView = view !== 'completed'

  return (
    <div
      data-testid="message-process-preview"
      data-preview-view={view}
      className="my-2 w-full rounded-lg border border-border bg-background-subtle p-3">
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <span
            aria-hidden="true"
            className={cn(
              'size-1.5 shrink-0 rounded-full',
              isLiveView ? 'bg-primary motion-safe:animate-pulse' : 'bg-foreground-tertiary'
            )}
          />
          <span className="truncate">{t('settings.messages.process_preview.title')}</span>
        </div>
        <SegmentedControl<'live' | 'completed'>
          size="sm"
          aria-label={t('settings.messages.process_preview.title')}
          value={activeTab}
          options={tabOptions}
          onValueChange={onViewChange}
        />
      </div>

      <div className="flex min-h-30 flex-col justify-center gap-2 rounded-md border border-border-subtle bg-card px-3.5 py-3 text-[13px] leading-5">
        {view === 'thought' ? (
          <>
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <span>
                {thinkingLabel} · {t('settings.messages.process_preview.elapsed_short')}
              </span>
              <ChevronRight
                aria-hidden="true"
                className={cn(
                  'size-3.5 shrink-0 opacity-60 motion-safe:transition-transform',
                  !thoughtAutoCollapse && 'rotate-90'
                )}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                <Lightbulb aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
                <span className="shrink-0">{thinkingLabel}</span>
                {thoughtAutoCollapse && (
                  <span className="min-w-0 flex-1 truncate text-foreground-tertiary">
                    {t('settings.messages.process_preview.thought_snippet')}
                  </span>
                )}
                <ChevronRight
                  aria-hidden="true"
                  className={cn(
                    'ml-auto size-3 shrink-0 opacity-60 motion-safe:transition-transform',
                    !thoughtAutoCollapse && 'rotate-90'
                  )}
                />
              </div>
              {!thoughtAutoCollapse && (
                <div
                  data-testid="preview-thought-body"
                  className="rounded-md bg-muted px-2.5 py-1.5 text-xs leading-relaxed text-muted-foreground">
                  {t('settings.messages.process_preview.thought_body')}
                </div>
              )}
            </div>
          </>
        ) : view === 'live' ? (
          <>
            {keepIntermediateAssistantText && (
              <>
                <div className="flex items-center gap-1 text-xs text-muted-foreground">
                  <span>{processedLabel}</span>
                  <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 opacity-60" />
                </div>
                <div data-testid="preview-intermediate-text" className="text-foreground">
                  {t('settings.messages.process_preview.intermediate_text')}
                </div>
              </>
            )}
            <div className="flex items-center gap-1 text-xs text-muted-foreground">
              <span>
                {processingLabel} · {t('settings.messages.process_preview.elapsed_live')}
              </span>
              <ChevronRight
                aria-hidden="true"
                className={cn(
                  'size-3.5 shrink-0 opacity-60 motion-safe:transition-transform',
                  expandLiveProcess && 'rotate-90'
                )}
              />
            </div>
            {expandLiveProcess ? (
              <div data-testid="preview-live-expanded" className="flex flex-col gap-1.5">
                <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                  <Lightbulb aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
                  <span className="shrink-0">{thoughtLabel}</span>
                  {thoughtAutoCollapse && (
                    <span className="min-w-0 flex-1 truncate text-foreground-tertiary">
                      {t('settings.messages.process_preview.thought_snippet')}
                    </span>
                  )}
                  <ChevronRight
                    aria-hidden="true"
                    className={cn(
                      'ml-auto size-3 shrink-0 opacity-60 motion-safe:transition-transform',
                      !thoughtAutoCollapse && 'rotate-90'
                    )}
                  />
                </div>
                {!thoughtAutoCollapse && (
                  <div
                    data-testid="preview-thought-body"
                    className="rounded-md bg-muted px-2.5 py-1.5 text-xs leading-relaxed text-muted-foreground">
                    {t('settings.messages.process_preview.thought_body')}
                  </div>
                )}
                <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                  <FileText aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
                  <span className="shrink-0">{t('settings.messages.process_preview.step_read')}</span>
                  <span className="truncate font-medium text-link">config.ts</span>
                </div>
                <div className="flex flex-col gap-1">
                  <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                    <Terminal aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
                    <span className="shrink-0">{t('settings.messages.process_preview.step_run')}</span>
                    <code className="truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                      pnpm test
                    </code>
                    <ChevronRight aria-hidden="true" className="ml-auto size-3 shrink-0 opacity-60" />
                  </div>
                  <div
                    data-testid="preview-live-shell-output"
                    className="rounded-md bg-muted px-2.5 py-1.5 font-mono text-[11px] leading-4 text-muted-foreground">
                    ✓ 24 passed (1.8s)
                  </div>
                </div>
              </div>
            ) : (
              <div
                data-testid="preview-live-latest-only"
                className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                <Terminal aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
                <span className="shrink-0">{t('settings.messages.process_preview.step_run')}</span>
                <code className="truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                  pnpm test
                </code>
                <ChevronRight aria-hidden="true" className="ml-auto size-3 shrink-0 opacity-60" />
              </div>
            )}
          </>
        ) : (
          <>
            {keepIntermediateAssistantText ? (
              <>
                <div className="flex items-center gap-1 text-xs text-muted-foreground">
                  <span>{processedLabel}</span>
                  <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 opacity-60" />
                </div>
                <div data-testid="preview-intermediate-text" className="text-foreground">
                  {t('settings.messages.process_preview.intermediate_text')}
                </div>
                <div className="flex items-center gap-1 text-xs text-muted-foreground">
                  <span>
                    {processedLabel} · {t('settings.messages.process_preview.elapsed_done')}
                  </span>
                  <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 opacity-60" />
                </div>
              </>
            ) : (
              <div
                data-testid="preview-completed-consolidated"
                className="flex items-center gap-1 text-xs text-muted-foreground">
                <span>
                  {processedLabel} · {t('settings.messages.process_preview.elapsed_done')}
                </span>
                <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 opacity-60" />
              </div>
            )}
            <div className="text-foreground">{t('settings.messages.process_preview.final_answer')}</div>
          </>
        )}
      </div>
    </div>
  )
}

export default MessageProcessPreview
