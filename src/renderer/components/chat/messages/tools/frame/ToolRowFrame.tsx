import type { ReactNode } from 'react'

import type { ToolApprovalOutcome as ToolApprovalOutcomeValue } from '@renderer/types/mcpTool'
import { cn } from '@renderer/utils/style'

import { MessageDisclosure } from '../../blocks/MessageDisclosure'
import type { ToolExecutionState } from '../model/toolCallView'
import { ToolApprovalOutcome } from '../shared/ToolApprovalOutcome'

interface ToolRowFrameProps {
  phase: ToolExecutionState['phase']
  disclosureKey?: string
  defaultExpanded?: boolean
  expanded?: boolean
  onExpandedChange?: (expanded: boolean) => void
  expandInCapture?: boolean
  expandable?: boolean
  deferMount?: boolean
  header: ReactNode
  actions?: ReactNode
  errorText?: string
  approval?: ToolApprovalOutcomeValue
  className?: string
  'data-testid'?: string
  children?: ReactNode
}

/**
 * Shared chrome shell for timeline tool rows:
 * owns disclosure state, lazy body mounting, unified denial feedback, and surfaced error alert.
 */
export function ToolRowFrame({
  phase,
  disclosureKey,
  defaultExpanded = false,
  expanded,
  onExpandedChange,
  expandInCapture = false,
  expandable = false,
  deferMount = false,
  header,
  actions,
  errorText,
  approval,
  className,
  'data-testid': testId,
  children
}: ToolRowFrameProps) {
  const canExpand = expandable && children !== undefined && children !== null
  const showErrorBanner = phase === 'error' && Boolean(errorText?.trim())

  return (
    <MessageDisclosure.Root
      disclosureKey={disclosureKey}
      defaultExpanded={defaultExpanded}
      expanded={expanded}
      expandInCapture={expandInCapture}
      onExpandedChange={onExpandedChange}
      data-testid={testId}
      className={cn('w-full max-w-full rounded-none border-0 bg-transparent', className)}>
      <MessageDisclosure.Header className="min-h-7 px-0 py-0.5 font-normal text-[13px] leading-5 text-muted-foreground">
        <MessageDisclosure.Trigger expandable={canExpand} chevron={canExpand ? 'always' : 'none'}>
          {header}
        </MessageDisclosure.Trigger>
        {actions ? <MessageDisclosure.Action>{actions}</MessageDisclosure.Action> : null}
      </MessageDisclosure.Header>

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
          className="mt-1 max-h-[400px] overflow-auto rounded-md border border-border/50 bg-muted/20 px-2.5 py-2">
          {showErrorBanner ? (
            <div
              role="alert"
              className="mb-2 whitespace-pre-wrap break-words rounded-md bg-destructive/10 px-2.5 py-1.5 text-destructive text-xs">
              {errorText}
            </div>
          ) : null}
          {children}
        </MessageDisclosure.Content>
      ) : null}
    </MessageDisclosure.Root>
  )
}
