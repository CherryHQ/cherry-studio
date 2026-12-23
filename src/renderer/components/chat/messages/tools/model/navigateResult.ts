import { getToolName, isToolUIPart } from 'ai'

import { CHERRY_MCP_SERVER, LEGACY_CHERRY_MCP_SERVER, matchesCherryServer } from '@shared/ai/tools/cherryToolIdentity'
import type { CherryMessagePart } from '@shared/data/types/message'

import { projectToolCall } from './projectToolCall'
import { getToolCallRawOutput, type ToolCallView } from './toolCallView'

interface AgentNavigateResult {
  readonly input: { path: string; query?: Record<string, string> }
  readonly output: string
}

export function isAgentNavigateResponse(view: ToolCallView): boolean {
  const { mcp, toolType, wireName } = view.identity
  return (
    toolType === 'mcp' &&
    matchesCherryServer(mcp?.serverId, CHERRY_MCP_SERVER.APP, [LEGACY_CHERRY_MCP_SERVER.ASSISTANT]) &&
    (mcp?.toolName === 'navigate' ||
      mcp?.toolName === 'mcp__app__navigate' ||
      mcp?.toolName === 'mcp__assistant__navigate' ||
      (!mcp?.toolName && (wireName === 'mcp__app__navigate' || wireName === 'mcp__assistant__navigate')))
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function getAgentNavigateResult(view: ToolCallView): AgentNavigateResult | undefined {
  if (!isAgentNavigateResponse(view) || view.execution.phase !== 'done' || view.approval?.approved === false) {
    return undefined
  }
  const input = view.input
  if (!isRecord(input) || typeof input.path !== 'string' || input.path.length === 0) return undefined
  if (
    'query' in input &&
    (!isRecord(input.query) || !Object.values(input.query).every((value) => typeof value === 'string'))
  ) {
    return undefined
  }
  const prefix = 'Navigate link created: '
  const rawOutput = getToolCallRawOutput(view)
  if (typeof rawOutput !== 'string' || !rawOutput.startsWith(prefix) || rawOutput.length === prefix.length) {
    return undefined
  }
  return {
    input: { path: input.path, ...('query' in input ? { query: input.query as Record<string, string> } : {}) },
    output: rawOutput
  }
}

export function isAgentNavigateResultPart(part: CherryMessagePart): boolean {
  if (!isToolUIPart(part) || part.state !== 'output-available') return false
  const rawName = getToolName(part).trim()
  if (rawName !== 'navigate' && !rawName.endsWith('__navigate')) return false
  const view = projectToolCall(part)
  return view !== null && getAgentNavigateResult(view) !== undefined
}
