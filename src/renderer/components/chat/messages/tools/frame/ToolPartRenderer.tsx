import React, { Suspense, useMemo } from 'react'

import type {
  McpToolResponse,
  NormalToolResponse,
  ToolApprovalOutcome as ToolApprovalOutcomeValue
} from '@renderer/types/mcpTool'

import { agentInlineResultPresentationRegistry, MessageChannelConfigTool } from '../agent'
import { MessageAutomationRepl } from '../automation/MessageAutomationRepl'
import { MessageGenUi } from '../genUi/MessageGenUi'
import { MessageKnowledgeSearchToolTitle } from '../knowledge/MessageKnowledgeSearch'
import MessageMcpTool from '../mcp/MessageMcpTool'
import MessageMetaTool from '../meta/MessageMetaTool'
import { toLegacyToolResponse } from '../model/projectToolCall'
import { type ToolCallView } from '../model/toolCallView'
import { MessageGenerateImageToolTitle } from '../painting/MessageGenerateImage'
import { resolveToolRoute } from '../registry/resolveToolRoute'
import { ToolApprovalOutcome } from '../shared/ToolApprovalOutcome'
import { useToolCallPreview } from '../useToolResponsePreview'
import { MessageWebSearchToolTitle } from '../webSearch/MessageWebSearch'
import { ToolRowFrame } from './ToolRowFrame'
import { ToolStatusBadge } from './ToolStatusBadge'

const LazyAgentExecutionTimeline = React.lazy(async () => {
  // oxlint-disable-next-line barrel/closed -- this boundary is intentionally lazy-loaded.
  const module = await import('../agent/AgentExecutionTimeline')
  return { default: module.AgentExecutionTimeline }
})

function InlineCardWithPreview({ view }: { view: ToolCallView }) {
  const previewView = useToolCallPreview(view)
  const legacy = useMemo(() => toLegacyToolResponse(previewView), [previewView])
  const inlineElement = agentInlineResultPresentationRegistry.renderResult(legacy)
  if (inlineElement) return inlineElement
  return <MessageMcpTool toolResponse={legacy as McpToolResponse} />
}

function getAbortedDisplayLabel(view: ToolCallView): string {
  const { canonical, identity } = view
  if (canonical?.kind === 'generic' && canonical.title.trim()) return canonical.title.trim()
  if (canonical?.kind === 'custom' && canonical.fallback.title.trim()) return canonical.fallback.title.trim()
  return identity.displayName
}

interface ToolPartRendererProps {
  view: ToolCallView
}

/**
 * Single runtime gate and pure-data router for timeline tool calls.
 * Enforces consistent 7-state lifecycle behavior across all tool families before leaf dispatch.
 */
const ToolPartRenderer = React.memo(function ToolPartRenderer({ view }: ToolPartRendererProps) {
  const route = useMemo(() => resolveToolRoute(view), [view])
  const legacy = useMemo(() => toLegacyToolResponse(view), [view])

  if (route.placement === 'hidden' || route.kind === 'report-artifacts') {
    return null
  }

  // Pending approvals belong in PermissionRequestComposer — never show spinning or inline rows here.
  if (view.execution.phase === 'awaiting-approval') {
    return null
  }

  if (view.execution.phase === 'denied') {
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
        header={
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate font-medium text-foreground">{view.identity.displayName}</span>
            <ToolStatusBadge phase="denied" />
          </div>
        }
      />
    )
  }

  if (view.execution.phase === 'aborted') {
    return (
      <ToolRowFrame
        phase="aborted"
        data-testid="tool-call-aborted-row"
        header={
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate font-medium text-foreground">{getAbortedDisplayLabel(view)}</span>
            <ToolStatusBadge phase="aborted" showLabel />
          </div>
        }
      />
    )
  }

  switch (route.kind) {
    case 'gen-ui':
      if (view.execution.phase === 'error') {
        return <MessageMcpTool toolResponse={legacy as McpToolResponse} />
      }
      return <MessageGenUi toolResponse={legacy} />

    case 'navigate-card':
    case 'diagnostic-report-card':
    case 'resource-identity-card':
    case 'scheduled-task-card':
      return <InlineCardWithPreview view={view} />

    case 'channel-auth-qr':
      return <MessageChannelConfigTool toolResponse={legacy as NormalToolResponse} />

    case 'automation-repl':
      return <MessageAutomationRepl toolResponse={legacy} />

    case 'meta-tool':
      return <MessageMetaTool toolResponse={legacy as NormalToolResponse} />

    case 'knowledge-search':
      return <MessageKnowledgeSearchToolTitle toolResponse={legacy as NormalToolResponse} />

    case 'web-search':
      return <MessageWebSearchToolTitle toolResponse={legacy as NormalToolResponse} />

    case 'generate-image':
      return <MessageGenerateImageToolTitle toolResponse={legacy} />

    case 'ask-user-question':
    case 'cherry-session':
    case 'agent-tool':
      return (
        <Suspense fallback={null}>
          <LazyAgentExecutionTimeline toolResponse={legacy as NormalToolResponse} />
        </Suspense>
      )

    case 'agent-config':
    case 'mcp-fallback':
      return <MessageMcpTool toolResponse={legacy as McpToolResponse} />
  }
})

export default ToolPartRenderer
export { ToolPartRenderer }
