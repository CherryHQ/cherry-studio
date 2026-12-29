import type { TFunction } from 'i18next'

import type { CanonicalToolCall, ToolApprovalPrompt } from '@cherrystudio/agent-runtime/tools'
import { getBuiltinToolLabelKey } from '@renderer/i18n/label'
import type { ToolType } from '@renderer/utils/message/toolOutput'
import { isKnownCherryMcpServer } from '@shared/ai/tools/cherryToolIdentity'
import type { DeferredCanonicalEdit, DeferredToolInput, DeferredToolOutput } from '@shared/ai/transport'

export interface ToolApprovalOutcome {
  readonly approved: boolean
  readonly reason?: string
}

export interface ToolCallMcpIdentity {
  readonly connector?: string
  readonly serverId: string
  readonly serverName: string
  readonly toolName: string
  readonly title?: string
  readonly description?: string
}

export interface ToolCallIdentity {
  readonly toolCallId: string
  readonly toolTaskId?: string
  /** Original AI SDK wire name; never overwritten by canonical display labels. */
  readonly wireName: string
  /** Normalized display name used by headers and built-in aliases. */
  readonly displayName: string
  readonly toolType: ToolType
  readonly parentToolCallId?: string
  readonly mcp?: ToolCallMcpIdentity
}

export function toolDisplayTitle(identity: ToolCallIdentity, t: TFunction): string {
  const { mcp, displayName } = identity
  const fallback = mcp?.title || displayName
  const builtin = mcp ? isKnownCherryMcpServer(mcp.serverId) : identity.toolType === 'builtin'
  if (!builtin) return fallback
  const name = mcp?.toolName ?? identity.wireName.replace(/^builtin_/, '')
  const labelKey = getBuiltinToolLabelKey(name)
  return labelKey ? t(labelKey, { defaultValue: fallback }) : fallback
}

export type NormalizedToolOutput =
  | { readonly storage: 'deferred'; readonly ref: DeferredToolOutput }
  | {
      readonly storage: 'inline'
      readonly raw: unknown
      readonly text?: string
      readonly isError: boolean
    }

/** Explicit 7-state execution lifecycle replacing ambiguous 6-state status flags. */
export type ToolExecutionState =
  | { readonly phase: 'streaming-input'; readonly partialInput?: string }
  | { readonly phase: 'running'; readonly preliminaryOutput?: NormalizedToolOutput }
  | { readonly phase: 'awaiting-approval'; readonly approvalId?: string; readonly prompt?: ToolApprovalPrompt }
  | { readonly phase: 'done'; readonly output: NormalizedToolOutput }
  | { readonly phase: 'error'; readonly errorText?: string; readonly output?: NormalizedToolOutput }
  | { readonly phase: 'denied'; readonly reason?: string; readonly output?: NormalizedToolOutput }
  | { readonly phase: 'aborted'; readonly output?: NormalizedToolOutput }

export interface ToolCallView {
  readonly id: string
  readonly identity: ToolCallIdentity
  readonly canonical?: CanonicalToolCall
  readonly input: unknown
  readonly deferredInput?: DeferredToolInput
  readonly deferredEdit?: DeferredCanonicalEdit
  readonly execution: ToolExecutionState
  readonly approvalPrompt?: ToolApprovalPrompt
  readonly approval?: ToolApprovalOutcome
  readonly turnEnded: boolean
}

export function getToolCallOutput(view: ToolCallView): NormalizedToolOutput | undefined {
  switch (view.execution.phase) {
    case 'running':
      return view.execution.preliminaryOutput
    case 'done':
    case 'error':
    case 'denied':
    case 'aborted':
      return view.execution.output
    case 'streaming-input':
    case 'awaiting-approval':
      return undefined
  }
}

export function getToolCallRawOutput(view: ToolCallView): unknown {
  const output = getToolCallOutput(view)
  if (!output) return undefined
  return output.storage === 'deferred' ? output.ref : output.raw
}

export function getToolCallErrorText(view: ToolCallView): string | undefined {
  return view.execution.phase === 'error' ? view.execution.errorText : undefined
}

export function isToolCallActive(view: ToolCallView): boolean {
  return view.execution.phase === 'streaming-input' || view.execution.phase === 'running'
}

export function isToolCallAwaitingApproval(view: ToolCallView): boolean {
  return view.execution.phase === 'awaiting-approval'
}

export function isToolCallError(view: ToolCallView): boolean {
  if (view.execution.phase === 'error') return true
  if (view.canonical?.status === 'failed') return true
  const output = getToolCallOutput(view)
  return output?.storage === 'inline' && output.isError
}

export function isToolCallDenied(view: ToolCallView): boolean {
  return view.execution.phase === 'denied'
}

export function isToolCallTerminal(view: ToolCallView): boolean {
  return (
    view.execution.phase === 'done' ||
    view.execution.phase === 'error' ||
    view.execution.phase === 'denied' ||
    view.execution.phase === 'aborted'
  )
}

/** Settle any still-active tool call when a persisted turn has already finished. */
export function settleToolCallView(view: ToolCallView): ToolCallView {
  if (view.execution.phase === 'streaming-input') {
    return {
      ...view,
      execution: {
        phase: 'aborted',
        output: getToolCallOutput(view)
      }
    }
  }
  // Background `approval-requested` interactions remain answerable from history, and ACP calls with
  // `turnEnded: true` render an unknown-result indicator rather than being forced to Cancelled.
  if (view.execution.phase === 'running' && !view.turnEnded && view.canonical?.turnEnded !== true) {
    return {
      ...view,
      execution: {
        phase: 'aborted',
        output: getToolCallOutput(view)
      }
    }
  }
  return view
}
