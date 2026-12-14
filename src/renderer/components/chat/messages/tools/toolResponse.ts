import type { DynamicToolUIPart, ToolUIPart, UIDataTypes, UIMessagePart, UITools } from 'ai'
import { getToolName, isToolUIPart } from 'ai'

import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'
import { extractOutputMetadata } from '@renderer/utils/message/toolOutput'
import type { CherryMessagePart } from '@shared/data/types/message'
import { readCherryCallMeta } from '@shared/data/types/uiParts'

import { getCanonicalCoreDisplayToolName } from './model/projectToolCall'
import { getToolCallRawOutput, isToolCallError, type ToolCallView } from './model/toolCallView'
import { AgentToolsType } from './shared/agentToolTypes'

export function isSubagentCanonicalTool(canonical: CanonicalToolCall | undefined): boolean {
  return canonical?.kind === 'subagent'
}

export function isSubagentToolCall(view: ToolCallView | undefined | null): boolean {
  if (!view) return false
  if (view.canonical) return isSubagentCanonicalTool(view.canonical)
  return (
    view.identity.wireName === AgentToolsType.Agent ||
    view.identity.wireName === AgentToolsType.Task ||
    view.identity.displayName === AgentToolsType.Agent ||
    view.identity.displayName === AgentToolsType.Task
  )
}

function addNonEmptyId(ids: Set<string>, value: unknown): void {
  if (typeof value === 'string' && value.trim()) ids.add(value.trim())
}

function collectIdentifiersFromOutput(ids: Set<string>, output: unknown): void {
  if (Array.isArray(output)) {
    for (const item of output) {
      if (isRecord(item) && item.type === 'session') addNonEmptyId(ids, item.sessionId)
    }
    return
  }
  if (!isRecord(output)) return
  if (isRecord(output.details)) addNonEmptyId(ids, output.details.sessionId)
  addNonEmptyId(ids, output.sessionId)
  addNonEmptyId(ids, output.subagent_id)
  addNonEmptyId(ids, output.agent_id)
  addNonEmptyId(ids, output.id)
}

export function collectSubagentIdentifiersFromPart(part: CherryMessagePart): string[] {
  if (!isToolUIPart(part as UIMessagePart<UIDataTypes, UITools>)) return []
  const toolPart = part as unknown as ToolResponsePart
  const canonical = extractCanonicalTool(toolPart)
  const toolName = getToolName(toolPart).trim()
  const isSubagent = canonical
    ? isSubagentCanonicalTool(canonical)
    : toolName === AgentToolsType.Agent || toolName === AgentToolsType.Task
  if (!isSubagent) return []

  const ids = new Set<string>()
  addNonEmptyId(ids, toolPart.toolCallId)
  if (canonical?.kind === 'subagent') {
    addNonEmptyId(ids, canonical.sessionId)
    collectIdentifiersFromOutput(ids, canonical.output)
  }
  collectIdentifiersFromOutput(ids, toolPart.output)
  if (toolPart.output !== undefined) {
    collectIdentifiersFromOutput(ids, extractOutputMetadata(toolPart.output).response)
  }
  return [...ids]
}

export type SubagentControlNormalizedStatus = 'in_progress' | 'completed' | 'stopped' | 'error'

export function parseSubagentControlStateMap(
  output: unknown
): Map<string, { status: SubagentControlNormalizedStatus; message?: string }> {
  const result = new Map<string, { status: SubagentControlNormalizedStatus; message?: string }>()
  if (!isRecord(output)) return result

  for (const [agentId, rawEntry] of Object.entries(output)) {
    if (!agentId.trim() || !isRecord(rawEntry) || typeof rawEntry.status !== 'string') continue
    const normalized = rawEntry.status.trim().toLowerCase()
    let status: SubagentControlNormalizedStatus | undefined
    if (normalized === 'completed') status = 'completed'
    else if (normalized === 'failed' || normalized === 'error' || normalized === 'declined') status = 'error'
    else if (normalized === 'stopped' || normalized === 'interrupted' || normalized === 'cancelled') status = 'stopped'
    else if (
      normalized === 'running' ||
      normalized === 'in_progress' ||
      normalized === 'inprogress' ||
      normalized === 'pending' ||
      normalized === 'waiting'
    ) {
      status = 'in_progress'
    }
    if (!status) continue
    const message =
      typeof rawEntry.message === 'string' && rawEntry.message.trim() ? rawEntry.message.trim() : undefined
    result.set(agentId.trim(), { status, ...(message && { message }) })
  }

  return result
}

export function shouldAbsorbSubagentControlInStream(
  view: ToolCallView | undefined | null,
  ownSubagentIds: ReadonlySet<string>
): boolean {
  if (!view || view.canonical?.kind !== 'subagent_control') return false
  if (isToolCallError(view)) {
    return false
  }
  if (view.canonical.action === 'list') return true

  const rawOutput = getToolCallRawOutput(view)
  const targetIds = (view.canonical.targetIds ?? []).filter((id) => id.trim())
  const candidateIds =
    targetIds.length > 0
      ? targetIds
      : view.canonical.action === 'wait'
        ? [...parseSubagentControlStateMap(rawOutput ?? view.canonical.output).keys()]
        : []
  return candidateIds.length > 0 && candidateIds.every((id) => ownSubagentIds.has(id))
}

/** AI-SDK-v6 ToolUIPart approval-state string literals. */
export const APPROVAL_REQUESTED = 'approval-requested'
export const APPROVAL_RESPONDED = 'approval-responded'

type ToolResponsePart = ToolUIPart<UITools> | DynamicToolUIPart

export interface ToolRenderItem {
  part?: CherryMessagePart
  id: string
  view: ToolCallView
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractCanonicalTool(part: ToolResponsePart): CanonicalToolCall | undefined {
  return readCherryCallMeta(part)?.canonicalTool
}

/**
 * Canonical tool identity for a tool part: reads `callProviderMetadata.cherry.canonicalTool`
 * when attached by runtime/read-boundary adapters; otherwise falls back to wire name.
 */
export function getCanonicalToolName(part: CherryMessagePart): string | undefined {
  if (!isToolUIPart(part as UIMessagePart<UIDataTypes, UITools>)) return undefined
  const toolPart = part as unknown as ToolResponsePart
  const canonical = extractCanonicalTool(toolPart)
  if (canonical) {
    const coreDisplayName = getCanonicalCoreDisplayToolName(canonical)
    if (coreDisplayName) return coreDisplayName
  }
  const toolName = getToolName(toolPart).trim()
  return toolName || undefined
}
