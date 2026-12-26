import { getToolName, isToolUIPart } from 'ai'

import { CRON_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER, LEGACY_CHERRY_MCP_SERVER, matchesCherryServer } from '@shared/ai/tools/cherryToolIdentity'
import type { CherryMessagePart } from '@shared/data/types/message'

import { projectToolCall } from './projectToolCall'
import { getToolCallRawOutput, type ToolCallView } from './toolCallView'

const TASK_WRITE_ACTIONS = new Set(['add', 'update', 'pause', 'resume'])
// cherryAutonomyTools reports `Job created:` / `updated:` / `paused:` / `resumed:`, the task JSON, then optional
// notes after a blank line; pretty-printed JSON never holds a blank line.
const TASK_WRITE_OUTPUT_PATTERN = /^Job (?:created|updated|paused|resumed):\s*/

export interface ScheduledTaskResult {
  taskId: string
  name: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function outputText(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  const content = isRecord(value) ? value.content : value
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  return content.map((item) => (isRecord(item) && typeof item.text === 'string' ? item.text : '')).join('\n')
}

export function parseScheduledTaskResult(value: unknown): ScheduledTaskResult | undefined {
  const text = outputText(value)?.trim()
  if (!text || !TASK_WRITE_OUTPUT_PATTERN.test(text)) return undefined

  let task: unknown
  try {
    task = JSON.parse(text.replace(TASK_WRITE_OUTPUT_PATTERN, '').split('\n\n', 1)[0])
  } catch {
    return undefined
  }
  if (!isRecord(task) || typeof task.id !== 'string' || typeof task.name !== 'string') return undefined
  return { taskId: task.id, name: task.name }
}

export function isTaskWriteToolResponse(view: ToolCallView): boolean {
  const { mcp } = view.identity
  if (
    !matchesCherryServer(mcp?.serverId, CHERRY_MCP_SERVER.SCHEDULES, [LEGACY_CHERRY_MCP_SERVER.CHERRY_TOOLS]) ||
    mcp?.toolName !== CRON_TOOL_NAME
  ) {
    return false
  }
  const action = isRecord(view.input) ? view.input.action : undefined
  return typeof action === 'string' && TASK_WRITE_ACTIONS.has(action)
}

export function getScheduledTaskResult(view: ToolCallView): ScheduledTaskResult | undefined {
  if (view.execution.phase !== 'done' || !isTaskWriteToolResponse(view)) return undefined
  return parseScheduledTaskResult(getToolCallRawOutput(view))
}

/** Decided from the call input so a deferred (not yet loaded) output still lands in the result lane. */
export function isScheduledTaskResultPart(part: CherryMessagePart): boolean {
  if (!isToolUIPart(part) || part.state !== 'output-available') return false
  const rawName = getToolName(part).trim()
  if (rawName !== CRON_TOOL_NAME && !rawName.endsWith(`__${CRON_TOOL_NAME}`)) return false
  const view = projectToolCall(part)
  return view !== null && isTaskWriteToolResponse(view)
}
