import { type ReactNode, useId } from 'react'

import { cn } from '@renderer/utils/style'

import { MessageDisclosure } from '../../blocks/MessageDisclosure'
import { useTrailingEdgeSnap } from '../../hooks/useTrailingEdgeSnap'
import type { ToolApprovalOutcome as ToolApprovalOutcomeValue, ToolExecutionState } from '../model/toolCallView'
import { StreamingContext } from '../shared/GenericTools'
import { ToolApprovalOutcome } from '../shared/ToolApprovalOutcome'

function LazyBodyContent({ renderBody, children }: { renderBody?: () => ReactNode; children?: ReactNode }) {
  return <>{renderBody ? renderBody() : children}</>
}

interface ToolRowFrameProps {
  phase: ToolExecutionState['phase']
  variant?: 'agent' | 'light' | 'default'
  isStreaming?: boolean
  disclosureKey?: string
  defaultExpanded?: boolean
  expanded?: boolean
  onExpandedChange?: (expanded: boolean) => void
  expandInCapture?: boolean
  expandable?: boolean
  chevron?: 'always' | 'none'
  deferMount?: boolean
  header: ReactNode
  /** A header with its own controls must sit beside the disclosure button. */
  interactiveHeader?: boolean
  headerLink?: ReactNode
  headerTrailing?: ReactNode
  preview?: ReactNode
  actions?: ReactNode
  errorText?: string
  approval?: ToolApprovalOutcomeValue
  className?: string
  headerClassName?: string
  triggerClassName?: string
  bodyClassName?: string
  contentTestId?: string
  'data-testid'?: string
  renderBody?: () => ReactNode
  children?: ReactNode
}

/**
 * Shared chrome shell for timeline tool rows:
 * owns disclosure state, lazy body mounting, unified denial feedback, and surfaced error alert.
 */
export function ToolRowFrame({
  phase,
  variant = 'agent',
  isStreaming,
  disclosureKey,
  defaultExpanded = false,
  expanded,
  onExpandedChange,
  expandInCapture = false,
  expandable,
  chevron,
  deferMount = false,
  header,
  interactiveHeader,
  headerLink,
  headerTrailing,
  preview,
  actions,
  errorText,
  approval,
  className,
  headerClassName,
  triggerClassName,
  bodyClassName,
  contentTestId,
  'data-testid': testId,
  renderBody,
  children
}: ToolRowFrameProps) {
  const headerId = useId()
  const hasSeparateHeaderControls = Boolean(headerLink || interactiveHeader)
  // Let the header and link share space without either one's natural width crowding out the other.
  const linkedHeaderClassName = Boolean(headerLink) && 'max-w-max flex-1'
  const showErrorBanner = phase === 'error' && Boolean(errorText?.trim())
  const hasBody =
    (variant === 'agent' && showErrorBanner) ||
    renderBody !== undefined ||
    (children !== undefined && children !== null)
  const canExpand = (expandable ?? hasBody) && hasBody
  const resolvedChevron = chevron ?? (canExpand && variant === 'agent' ? 'always' : 'none')
  const canSnapChevron =
    variant === 'agent' && !hasSeparateHeaderControls && !interactiveHeader && resolvedChevron === 'always'
  const [triggerRef, snapped] = useTrailingEdgeSnap<HTMLButtonElement>(canSnapChevron)

  const rootClassName =
    variant === 'default'
      ? 'w-full overflow-clip rounded-[7px] border border-border bg-background [overflow-clip-margin:3px]'
      : variant === 'light'
        ? 'w-full overflow-clip bg-transparent [overflow-clip-margin:3px]'
        : 'w-full max-w-full rounded-none border-0 bg-transparent'

  const resolvedTriggerClassName =
    variant === 'light'
      ? 'min-h-7 w-fit justify-start gap-2 rounded-md border-0 bg-transparent py-0.5 text-left text-[13px] leading-5 font-normal text-muted-foreground hover:no-underline focus-visible:bg-accent/50 disabled:pointer-events-none disabled:opacity-50'
      : variant === 'default'
        ? 'min-h-0 w-fit items-center justify-between gap-4 rounded-md border-0 bg-transparent px-2.5 py-2 text-left text-sm leading-4 font-semibold text-foreground hover:no-underline focus-visible:bg-accent/50 disabled:pointer-events-none disabled:opacity-50'
        : cn('justify-start gap-1.5', snapped && 'flex-1')

  const resolvedBodyClassName =
    variant === 'default'
      ? 'p-2.5'
      : variant === 'light'
        ? 'mt-1.5 max-h-[min(32rem,60dvh)] overflow-auto rounded-xl bg-muted px-4 py-3 text-[13px] leading-5 text-muted-foreground'
        : 'mt-1.5 max-h-[400px] overflow-auto rounded-xl bg-muted/40 px-3 py-2 text-[13px] leading-5'

  const disclosureTree = (
    <MessageDisclosure.Root
      disclosureKey={disclosureKey}
      defaultExpanded={defaultExpanded}
      expanded={expanded}
      expandInCapture={expandInCapture}
      onExpandedChange={onExpandedChange}
      data-testid={testId}
      className={cn(rootClassName, className)}>
      <MessageDisclosure.Header
        id={hasSeparateHeaderControls ? headerId : undefined}
        className={cn(
          hasSeparateHeaderControls && 'relative',
          interactiveHeader && 'w-fit',
          variant === 'agent'
            ? 'min-h-7 px-0 py-0.5 font-normal text-[13px] leading-5 text-muted-foreground'
            : 'w-fit gap-0',
          headerClassName
        )}>
        {interactiveHeader ? (
          <>
            <div className="min-w-0">{header}</div>
            {canExpand && (
              <MessageDisclosure.Trigger
                aria-labelledby={headerId}
                chevron={resolvedChevron}
                className="shrink-0 after:absolute after:inset-0">
                {null}
              </MessageDisclosure.Trigger>
            )}
          </>
        ) : !canExpand && (hasSeparateHeaderControls || variant === 'agent') ? (
          <div className={cn('flex min-w-0 items-center', linkedHeaderClassName)}>{header}</div>
        ) : (
          <MessageDisclosure.Trigger
            ref={triggerRef}
            expandable={canExpand}
            chevron={resolvedChevron}
            aria-labelledby={hasSeparateHeaderControls ? headerId : undefined}
            className={cn(resolvedTriggerClassName, linkedHeaderClassName, triggerClassName)}>
            {header}
          </MessageDisclosure.Trigger>
        )}
        {headerLink ? <div className="relative z-10 min-w-0 max-w-max grow basis-0 truncate">{headerLink}</div> : null}
        {headerTrailing ? <div className="min-w-0 shrink-0 empty:hidden">{headerTrailing}</div> : null}
        {actions ? (
          <div className={cn(hasSeparateHeaderControls && 'relative z-10', 'shrink-0 empty:hidden')}>{actions}</div>
        ) : null}
      </MessageDisclosure.Header>

      {preview}
      {phase === 'denied' && approval ? <ToolApprovalOutcome approval={approval} /> : null}

      {showErrorBanner && !canExpand ? (
        <div
          role="alert"
          className="mt-1 whitespace-pre-wrap break-words rounded-md bg-destructive/10 px-2.5 py-1.5 text-destructive text-xs">
          {errorText}
        </div>
      ) : null}

      {canExpand ? (
        <MessageDisclosure.Content
          lazy
          deferMount={deferMount}
          data-testid={contentTestId}
          className={cn(resolvedBodyClassName, bodyClassName)}>
          {showErrorBanner ? (
            <div
              role="alert"
              className="mb-2 whitespace-pre-wrap break-words rounded-md bg-destructive/10 px-2.5 py-1.5 text-destructive text-xs">
              {errorText}
            </div>
          ) : null}
          <LazyBodyContent renderBody={renderBody}>{children}</LazyBodyContent>
        </MessageDisclosure.Content>
      ) : null}
    </MessageDisclosure.Root>
  )

  return isStreaming !== undefined ? (
    <StreamingContext value={isStreaming}>{disclosureTree}</StreamingContext>
  ) : (
    disclosureTree
  )
}
