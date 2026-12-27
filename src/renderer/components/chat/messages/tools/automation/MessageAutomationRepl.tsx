import { Braces, Check, ChevronRight, Copy, RotateCcw } from 'lucide-react'
import { lazy, memo, Suspense, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'

import { useOptionalMessageListActions } from '../../MessageListProvider'
import { ToolRowFrame } from '../frame/ToolRowFrame'
import { getToolCallRawOutput, isToolCallError, type ToolCallView } from '../model/toolCallView'
import { toolPhaseToStatus, ToolStatusIndicator } from '../shared/GenericTools'
import { ToolApprovalOutcome } from '../shared/ToolApprovalOutcome'
import { useToolCallPreview } from '../useToolCallPreview'
import {
  formatAutomationReplOutput,
  getAutomationCell,
  getAutomationReplKind,
  parseAutomationReplOutput
} from './automationRepl'
import { ComputerUseAppIcons } from './ComputerUseAppIcons'

const LazyCodeViewer = lazy(() => import('@renderer/components/CodeViewer'))

export const MessageAutomationRepl = memo(({ view: originalView }: { view: ToolCallView }) => {
  const { view } = useToolCallPreview(originalView)
  const { t } = useTranslation()
  const actions = useOptionalMessageListActions('tool')
  const { id, identity, input, execution, approval } = view
  const rawOutput = getToolCallRawOutput(view)
  const kind = getAutomationReplKind(identity) ?? 'execute'
  const code = input && typeof input === 'object' && 'code' in input && typeof input.code === 'string' ? input.code : ''
  const title =
    input && typeof input === 'object' && 'title' in input && typeof input.title === 'string' ? input.title.trim() : ''
  const result = useMemo(() => parseAutomationReplOutput(rawOutput), [rawOutput])
  const output = useMemo(() => formatAutomationReplOutput(result.text), [result.text])
  const hasError = isToolCallError(view) || result.isError
  const Icon = kind === 'reset' ? RotateCcw : Braces

  if (execution.phase === 'denied' || approval?.approved === false) {
    return (
      <ToolApprovalOutcome
        approval={
          approval ?? {
            approved: false,
            ...(execution.phase === 'denied' && execution.reason ? { reason: execution.reason } : {})
          }
        }
      />
    )
  }

  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="automation-repl-tool">
      <ToolRowFrame
        phase={execution.phase}
        variant="light"
        chevron="none"
        triggerClassName="group/repl"
        bodyClassName="max-h-none overflow-visible rounded-none border-l border-border-subtle bg-transparent py-0 pr-0"
        contentTestId={`collapse-content-${id}`}
        header={
          <span className="flex min-w-0 items-center gap-2">
            <ComputerUseAppIcons
              cell={getAutomationCell(rawOutput)}
              fallback={<Icon aria-hidden="true" className="size-3.5 shrink-0" />}
            />
            <span className="min-w-0 truncate">
              {kind === 'reset' ? t('message.tools.automation.reset') : title || t('message.tools.automation.execute')}
            </span>
            {execution.phase === 'done' && !hasError ? (
              <span className="text-muted-foreground">
                <Check aria-hidden="true" className="size-3" />
                <span className="sr-only">{t('common.completed')}</span>
              </span>
            ) : (
              <ToolStatusIndicator status={toolPhaseToStatus(execution.phase)} hasError={hasError} />
            )}
            <ChevronRight
              aria-hidden="true"
              className="size-3 opacity-50 transition-transform group-aria-expanded/repl:rotate-90"
            />
          </span>
        }
        renderBody={() => (
          <div className="flex min-w-0 flex-col gap-3 pt-2">
            {code && (
              <section className="overflow-hidden rounded-md border border-border-subtle">
                <div className="flex items-center justify-between bg-background-subtle px-3 py-1 text-xs text-muted-foreground">
                  <span>{t('message.tools.sections.code')} · JavaScript</span>
                  {actions?.copyText && (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t('common.copy')}
                      onClick={() => {
                        void Promise.resolve(actions.copyText?.(code, { successMessage: t('message.copied') })).catch(
                          () => actions.notifyError?.(t('message.copy.failed'))
                        )
                      }}>
                      <Copy className="size-3.5" />
                    </Button>
                  )}
                </div>
                <Suspense fallback={null}>
                  <LazyCodeViewer value={code} language="javascript" maxHeight={240} expanded={false} />
                </Suspense>
              </section>
            )}
            {output && (
              <section className="min-w-0">
                <div className="mb-1 text-xs text-muted-foreground">{t('message.tools.sections.output')}</div>
                <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md bg-background-subtle p-3 font-mono text-xs text-foreground">
                  {output}
                </pre>
                {output !== result.text && (
                  <ToolRowFrame
                    phase={execution.phase}
                    variant="light"
                    chevron="none"
                    contentTestId={`collapse-content-${id}-raw`}
                    header={t('message.tools.raw')}
                    renderBody={() => (
                      <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words text-xs">
                        {result.text}
                      </pre>
                    )}
                  />
                )}
              </section>
            )}
          </div>
        )}
      />
    </div>
  )
})

MessageAutomationRepl.displayName = 'MessageAutomationRepl'
