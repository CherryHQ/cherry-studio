import React, { Suspense, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { useBackgroundShellChecker } from '../../blocks/BackgroundShellContext'
import { agentInlineResultPresentationRegistry } from '../agent/agentInlineResultPresentationRegistry'
import { MessageAutomationRepl } from '../automation/MessageAutomationRepl'
import { formatLocalizedGenUiIssues, resolveGenUiStructuralIssues } from '../genUi/genUiIssues'
import { MessageGenUi } from '../genUi/MessageGenUi'
import { MessageKnowledgeSearchToolTitle } from '../knowledge/MessageKnowledgeSearch'
import MessageMcpTool from '../mcp/MessageMcpTool'
import MessageMetaTool from '../meta/MessageMetaTool'
import {
  toolDisplayTitle,
  type ToolApprovalOutcome as ToolApprovalOutcomeValue,
  type ToolCallView
} from '../model/toolCallView'
import { MessageGenerateImageToolTitle } from '../painting/MessageGenerateImage'
import { resolveToolRoute } from '../registry/resolveToolRoute'
import { ToolApprovalOutcome } from '../shared/ToolApprovalOutcome'
import { ToolIdentity } from '../shared/ToolIdentity'
import { ToolInspectionContext } from '../shared/ToolInspectionContext'
import { getDeniedToolTarget } from '../ToolHeader'
import { useToolCallPreview } from '../useToolCallPreview'
import { MessageWebSearchToolTitle } from '../webSearch/MessageWebSearch'
import { ToolRowFrame } from './ToolRowFrame'
import { ToolStatusBadge } from './ToolStatusBadge'

const LazyAgentExecutionTimeline = React.lazy(async () => {
  const module = await import('../agent/AgentExecutionTimeline')
  return { default: module.AgentExecutionTimeline }
})

const LazyMessageChannelConfigTool = React.lazy(async () => {
  const module = await import('../agent/MessageChannelConfigTool')
  return { default: module.MessageChannelConfigTool }
})

function GenUiErrorTool({ view }: { view: ToolCallView }) {
  const { t } = useTranslation()
  const issues = useMemo(() => resolveGenUiStructuralIssues(view), [view])
  const responseText = issues ? formatLocalizedGenUiIssues(issues, t) : undefined
  return <MessageMcpTool view={view} responseText={responseText} />
}

function InlineCardWithPreview({ view }: { view: ToolCallView }) {
  const { view: previewView } = useToolCallPreview(view)
  const inlineElement = agentInlineResultPresentationRegistry.renderResult(previewView)
  if (inlineElement) return inlineElement
  return <MessageMcpTool view={previewView} />
}

function getAbortedDisplayLabel({ canonical }: ToolCallView, fallback: string): string {
  if (canonical?.kind === 'generic' && canonical.title.trim()) return canonical.title.trim()
  if (canonical?.kind === 'custom' && canonical.fallback.title.trim()) return canonical.fallback.title.trim()
  return fallback
}

interface ToolPartRendererProps {
  view: ToolCallView
}

/**
 * Single runtime gate and pure-data router for timeline tool calls.
 * Enforces consistent 7-state lifecycle behavior across all tool families before leaf dispatch.
 */
const ToolPartRenderer = React.memo(function ToolPartRenderer({ view }: ToolPartRendererProps) {
  const { t } = useTranslation()
  const route = useMemo(() => resolveToolRoute(view), [view])
  const isBackgroundManaged = useBackgroundShellChecker()

  if (route.placement === 'hidden' || route.kind === 'report-artifacts') {
    return null
  }

  // Pending approvals belong in PermissionRequestComposer; AskUserQuestion may render submitted optimistic answers.
  if (view.execution.phase === 'awaiting-approval') {
    if (route.kind === 'ask-user-question') {
      return (
        <Suspense fallback={null}>
          <LazyAgentExecutionTimeline view={view} />
        </Suspense>
      )
    }
    return null
  }

  if (view.execution.phase === 'denied') {
    const target = route.kind === 'agent-tool' ? getDeniedToolTarget(view) : undefined
    const deniedOutcome: ToolApprovalOutcomeValue = {
      approved: false,
      reason: view.execution.reason ?? view.approval?.reason
    }
    if (route.kind === 'ask-user-question') {
      return <ToolApprovalOutcome approval={deniedOutcome} />
    }
    return (
      <ToolRowFrame
        phase="denied"
        approval={deniedOutcome}
        data-testid="tool-call-denied-row"
        renderBody={target?.renderBody}
        header={
          <div className="flex min-w-0 items-center gap-1.5">
            <ToolIdentity identity={view.identity} label={toolDisplayTitle(view.identity, t)} />
            {target?.header}
            <ToolStatusBadge phase="denied" />
          </div>
        }
      />
    )
  }

  // Turn settlement can precede the last task snapshot for a detached shell.
  const liveShell =
    view.execution.phase === 'aborted' &&
    route.kind === 'agent-tool' &&
    (view.canonical?.kind === 'shell' ||
      view.identity.displayName === 'Bash' ||
      view.identity.displayName === 'BashOutput') &&
    isBackgroundManaged(view.identity.toolCallId)
  if (view.execution.phase === 'aborted' && route.placement !== 'subtask' && !liveShell) {
    return (
      <ToolRowFrame
        phase="aborted"
        data-testid="tool-call-aborted-row"
        header={
          <div className="flex min-w-0 items-center gap-1.5">
            <ToolIdentity
              identity={view.identity}
              label={getAbortedDisplayLabel(view, toolDisplayTitle(view.identity, t))}
            />
            <ToolStatusBadge phase="aborted" showLabel />
          </div>
        }
      />
    )
  }

  // Action cards, generated forms and media can access resources outside the recorded result.
  const needsResources =
    route.placement === 'inline-card' ||
    route.kind === 'gen-ui' ||
    route.kind === 'channel-auth-qr' ||
    route.kind === 'automation-repl' ||
    route.kind === 'generate-image'
  if (needsResources && React.use(ToolInspectionContext)) {
    return <MessageMcpTool view={view} />
  }

  switch (route.kind) {
    case 'gen-ui':
      if (view.execution.phase === 'error') {
        return <GenUiErrorTool view={view} />
      }
      return <MessageGenUi view={view} />

    case 'navigate-card':
    case 'diagnostic-report-card':
    case 'resource-identity-card':
    case 'scheduled-task-card':
      return <InlineCardWithPreview view={view} />

    case 'channel-auth-qr':
      return (
        <Suspense fallback={null}>
          <LazyMessageChannelConfigTool view={view} />
        </Suspense>
      )

    case 'automation-repl':
      return <MessageAutomationRepl view={view} />

    case 'meta-tool':
      return <MessageMetaTool view={view} />

    case 'knowledge-search':
      return <MessageKnowledgeSearchToolTitle view={view} />

    case 'web-search':
      return <MessageWebSearchToolTitle view={view} />

    case 'generate-image':
      return <MessageGenerateImageToolTitle view={view} />

    case 'ask-user-question':
    case 'cherry-session':
    case 'agent-tool':
      return (
        <Suspense fallback={null}>
          <LazyAgentExecutionTimeline view={view} />
        </Suspense>
      )

    case 'agent-config':
    case 'mcp-fallback':
      return <MessageMcpTool view={view} />
  }
})

export default ToolPartRenderer
export { ToolPartRenderer }
