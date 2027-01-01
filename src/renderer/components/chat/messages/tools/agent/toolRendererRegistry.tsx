import { type CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'
import { CHERRY_CUSTOM_TOOL_TYPE } from '@shared/ai/tools/cherryToolIdentity'
import { isPlainRecord } from '@shared/utils/type'

import { isCodemodeToolName } from '../meta/metaToolNames'
import { getCanonicalCoreDisplayToolName } from '../model/projectToolCall'
import {
  type AgentToolPresentersMap,
  AgentToolsType,
  isValidAgentToolsType,
  type ResolvedAgentToolPresentation,
  type ToolInputMap,
  type ToolOutputMap
} from '../shared/agentToolTypes'
import type { ToolStatus } from '../shared/GenericTools'
import { AgentTool } from './AgentTool'
import { BashOutputTool } from './BashOutputTool'
import { BashTool } from './BashTool'
import { CodemodeTool } from './CodemodeTool'
import { EditTool } from './EditTool'
import { ExitPlanModeTool } from './ExitPlanModeTool'
import { presentGenericTool } from './GenericTool'
import { GlobTool } from './GlobTool'
import { GrepTool } from './GrepTool'
import { MultiEditTool } from './MultiEditTool'
import { NotebookEditTool } from './NotebookEditTool'
import { ReadTool } from './ReadTool'
import { SkillTool } from './SkillTool'
import { createStructuredAgentTool } from './StructuredAgentTool'
import { presentSubagentControlTool } from './SubagentControlTool'
import { TaskOutputTool, TaskStopTool } from './TaskTool'
import { ToolSearchTool } from './ToolSearchTool'
import { WebFetchTool } from './WebFetchTool'
import { WorkflowTool } from './WorkflowTool'
import { WriteTool } from './WriteTool'

export const agentToolPresenters: AgentToolPresentersMap = {
  [AgentToolsType.Agent]: AgentTool,
  [AgentToolsType.Read]: ReadTool,
  [AgentToolsType.Task]: createStructuredAgentTool(AgentToolsType.Task),
  [AgentToolsType.TaskOutput]: TaskOutputTool,
  [AgentToolsType.TaskStop]: TaskStopTool,
  [AgentToolsType.Bash]: BashTool,
  [AgentToolsType.Search]: ({ input, output }) =>
    GrepTool({
      input: typeof input === 'string' ? { pattern: input } : undefined,
      output
    }),
  [AgentToolsType.Glob]: GlobTool,
  [AgentToolsType.WebSearch]: createStructuredAgentTool(AgentToolsType.WebSearch),
  [AgentToolsType.Grep]: GrepTool,
  [AgentToolsType.Write]: WriteTool,
  [AgentToolsType.WebFetch]: WebFetchTool,
  [AgentToolsType.Edit]: EditTool,
  [AgentToolsType.MultiEdit]: MultiEditTool,
  [AgentToolsType.BashOutput]: BashOutputTool,
  [AgentToolsType.NotebookEdit]: NotebookEditTool,
  [AgentToolsType.ExitPlanMode]: ExitPlanModeTool,
  [AgentToolsType.Skill]: SkillTool,
  [AgentToolsType.ToolSearch]: ToolSearchTool,
  [AgentToolsType.ListMcpResources]: createStructuredAgentTool(AgentToolsType.ListMcpResources),
  [AgentToolsType.ReadMcpResource]: createStructuredAgentTool(AgentToolsType.ReadMcpResource),
  [AgentToolsType.SendMessage]: createStructuredAgentTool(AgentToolsType.SendMessage),
  [AgentToolsType.TeamCreate]: createStructuredAgentTool(AgentToolsType.TeamCreate),
  [AgentToolsType.TeamDelete]: createStructuredAgentTool(AgentToolsType.TeamDelete),
  [AgentToolsType.EnterWorktree]: createStructuredAgentTool(AgentToolsType.EnterWorktree),
  [AgentToolsType.ExitWorktree]: createStructuredAgentTool(AgentToolsType.ExitWorktree),
  [AgentToolsType.Workflow]: WorkflowTool
}

/** Pure presentation lookup (must not invoke React hooks) returning header + lazy body slot. */
export function resolveAgentToolPresentation<T extends AgentToolsType>(
  toolName: T,
  input?: ToolInputMap[T],
  output?: ToolOutputMap[T],
  hasError?: boolean
): ResolvedAgentToolPresentation {
  const presenter = agentToolPresenters[toolName]
  if (!presenter) {
    return { key: toolName, header: hasError ? <CanonicalFallbackLabel label={toolName} /> : null }
  }
  return presenter({ input, output, hasError })
}

export { getCanonicalCoreDisplayToolName, isValidAgentToolsType }

function isTerminalReferenceItem(value: unknown): boolean {
  return isPlainRecord(value) && value.type === 'terminal' && typeof value.terminalId === 'string'
}

function isTerminalReferenceOnlyOutput(value: unknown): boolean {
  if (value === undefined || value === null || value === '' || value === 'completed' || value === 'failed') return true
  if (isTerminalReferenceItem(value)) return true
  if (isPlainRecord(value) && value.type === 'commandExecution' && !value.aggregatedOutput) return true
  return Array.isArray(value) && value.every(isTerminalReferenceItem)
}

function CanonicalFallbackLabel({ label }: { label: string }) {
  return <span className="truncate">{label}</span>
}

/** Pure canonical tool presentation lookup (must not invoke React hooks). */
export function resolveCanonicalToolPresentation(
  canonical: CanonicalToolCall,
  options: {
    output?: unknown
    hasError?: boolean
    outputTruncated?: boolean
    toolCallId?: string
    status?: ToolStatus
  } = {}
): ResolvedAgentToolPresentation {
  const effectiveOutput = options.output ?? canonical.output
  switch (canonical.kind) {
    case 'read':
      return resolveAgentToolPresentation(
        AgentToolsType.Read,
        { file_path: canonical.filePath ?? '', offset: canonical.offset, limit: canonical.limit },
        effectiveOutput as ToolOutputMap['Read'],
        options.hasError
      )
    case 'write':
      return WriteTool({
        input: { file_path: canonical.filePath ?? '', content: canonical.content ?? '' },
        output: effectiveOutput as ToolOutputMap['Write'],
        status: options.status,
        hasError: options.hasError
      })
    case 'edit': {
      const hunks =
        canonical.oldString === undefined && canonical.newString === undefined && canonical.hunks?.length
          ? canonical.hunks
          : null
      if (hunks && hunks.length > 1) {
        return resolveAgentToolPresentation(
          AgentToolsType.MultiEdit,
          {
            file_path: canonical.filePath ?? '',
            edits: hunks.map((entry) => ({
              old_string: entry.oldString ?? '',
              new_string: entry.newString,
              ...(entry.oldStartLine !== undefined && { old_start_line: entry.oldStartLine }),
              ...(entry.newStartLine !== undefined && { new_start_line: entry.newStartLine }),
              replace_all: canonical.replaceAll
            }))
          },
          effectiveOutput as ToolOutputMap['MultiEdit'],
          options.hasError
        )
      }
      const single = hunks?.[0]
      const oldStartLine = single ? single.oldStartLine : canonical.oldStartLine
      const newStartLine = single ? single.newStartLine : canonical.newStartLine
      return resolveAgentToolPresentation(
        AgentToolsType.Edit,
        {
          file_path: canonical.filePath ?? '',
          old_string: single ? (single.oldString ?? '') : (canonical.oldString ?? ''),
          new_string: single ? single.newString : (canonical.newString ?? ''),
          ...(oldStartLine !== undefined && { old_start_line: oldStartLine }),
          ...(newStartLine !== undefined && { new_start_line: newStartLine }),
          replace_all: canonical.replaceAll
        },
        effectiveOutput as ToolOutputMap['Edit'],
        options.hasError
      )
    }
    case 'multi_edit':
      return resolveAgentToolPresentation(
        AgentToolsType.MultiEdit,
        {
          file_path: canonical.filePath ?? '',
          edits: canonical.edits.map((entry) => ({
            old_string: entry.oldString,
            new_string: entry.newString,
            ...(entry.oldStartLine !== undefined && { old_start_line: entry.oldStartLine }),
            ...(entry.newStartLine !== undefined && { new_start_line: entry.newStartLine }),
            replace_all: entry.replaceAll
          }))
        },
        effectiveOutput as ToolOutputMap['MultiEdit'],
        options.hasError
      )
    case 'grep':
      return resolveAgentToolPresentation(
        AgentToolsType.Grep,
        {
          pattern: canonical.pattern ?? '',
          path: canonical.path,
          glob: canonical.glob,
          output_mode: canonical.outputMode,
          type: canonical.type,
          head_limit: canonical.headLimit,
          multiline: canonical.multiline
        },
        effectiveOutput as ToolOutputMap['Grep'],
        options.hasError
      )
    case 'glob':
      return resolveAgentToolPresentation(
        AgentToolsType.Glob,
        { pattern: canonical.pattern ?? '', path: canonical.path },
        effectiveOutput as ToolOutputMap['Glob'],
        options.hasError
      )
    case 'shell': {
      const terminal = canonical.terminal
      const shellOutput =
        terminal && (Boolean(terminal.output) || isTerminalReferenceOnlyOutput(effectiveOutput))
          ? terminal.output
          : effectiveOutput
      return BashTool({
        input: {
          command: canonical.command ?? canonical.description ?? canonical.title ?? '',
          description: canonical.description
        },
        output: shellOutput as ToolOutputMap['Bash'],
        hasError: options.hasError,
        terminal
      })
    }
    case 'shell_output':
      return resolveAgentToolPresentation(
        AgentToolsType.BashOutput,
        {
          task_id: canonical.taskId,
          bash_id: canonical.bashId,
          filter: canonical.filter,
          block: canonical.block,
          timeout: canonical.timeout
        },
        effectiveOutput as ToolOutputMap['BashOutput'],
        options.hasError
      )
    case 'web_search':
      return resolveAgentToolPresentation(
        AgentToolsType.WebSearch,
        {
          query: canonical.query ?? '',
          allowed_domains: canonical.allowedDomains,
          blocked_domains: canonical.blockedDomains
        },
        effectiveOutput as ToolOutputMap['WebSearch'],
        options.hasError
      )
    case 'web_fetch':
      return WebFetchTool({ input: { url: canonical.url, urls: canonical.urls }, output: effectiveOutput })
    case 'todo_write':
      return {
        key: AgentToolsType.TodoWrite,
        header: <CanonicalFallbackLabel label={canonical.title ?? canonical.rawName ?? AgentToolsType.TodoWrite} />
      }
    case 'exit_plan_mode':
      return resolveAgentToolPresentation(
        AgentToolsType.ExitPlanMode,
        {
          plan: canonical.plan,
          allowedPrompts: canonical.allowedPrompts as ToolInputMap['ExitPlanMode']['allowedPrompts']
        },
        effectiveOutput as ToolOutputMap['ExitPlanMode'],
        options.hasError
      )
    case 'subagent':
      return resolveAgentToolPresentation(
        AgentToolsType.Task,
        {
          description: canonical.description ?? canonical.title ?? '',
          prompt: canonical.prompt ?? '',
          subagent_type: canonical.subagentType ?? '',
          model: canonical.model,
          resume: canonical.sessionId,
          run_in_background: canonical.runInBackground
        },
        effectiveOutput as ToolOutputMap['Task'],
        options.hasError
      )
    case 'skill':
      return resolveAgentToolPresentation(
        AgentToolsType.Skill,
        { skill: canonical.name ?? '', args: canonical.args },
        effectiveOutput as ToolOutputMap['Skill'],
        options.hasError
      )
    case 'task_control': {
      const targetName = getCanonicalCoreDisplayToolName(canonical)!
      if (canonical.action !== 'output' && canonical.action !== 'stop') {
        return {
          key: targetName,
          header: <CanonicalFallbackLabel label={canonical.rawName ?? targetName} />
        }
      }
      return resolveAgentToolPresentation(
        targetName,
        (canonical.rawInput ?? {
          taskId: canonical.taskId,
          task_id: canonical.taskId
        }) as ToolInputMap[typeof targetName],
        effectiveOutput as ToolOutputMap[typeof targetName],
        options.hasError
      )
    }
    case 'subagent_control':
      return presentSubagentControlTool({
        tool: canonical,
        output: effectiveOutput,
        toolCallId: options.toolCallId,
        hasError: options.hasError,
        status: options.status
      })
    case 'ask_user_question':
      return {
        key: AgentToolsType.AskUserQuestion,
        header: <CanonicalFallbackLabel label={canonical.title ?? AgentToolsType.AskUserQuestion} />
      }
    case 'generic':
      return presentGenericTool({
        tool: canonical,
        output: effectiveOutput,
        outputTruncated: options.outputTruncated,
        toolCallId: options.toolCallId
      })
    case 'custom':
      if (canonical.customType === 'pi:codemode') {
        return CodemodeTool({
          input: canonical.payload,
          output: effectiveOutput,
          hasError: options.hasError,
          outputTruncated: options.outputTruncated
        })
      }
      if (canonical.customType === CHERRY_CUSTOM_TOOL_TYPE.META) {
        const payload = canonical.payload
        if (isPlainRecord(payload)) {
          const metaToolName = typeof payload.toolName === 'string' ? payload.toolName : undefined
          if (isCodemodeToolName(metaToolName)) {
            return CodemodeTool({
              input: payload.input,
              output: effectiveOutput,
              hasError: options.hasError,
              outputTruncated: options.outputTruncated
            })
          }
        }
      }
      if (canonical.customType === 'claude:workflow') {
        return resolveAgentToolPresentation(
          AgentToolsType.Workflow,
          canonical.payload as ToolInputMap['Workflow'],
          effectiveOutput as ToolOutputMap['Workflow'],
          options.hasError
        )
      }
      if (canonical.customType === 'claude:notebook_edit') {
        return resolveAgentToolPresentation(
          AgentToolsType.NotebookEdit,
          canonical.payload as ToolInputMap['NotebookEdit'],
          effectiveOutput as ToolOutputMap['NotebookEdit'],
          options.hasError
        )
      }
      return presentGenericTool({
        tool: canonical.fallback,
        output: effectiveOutput,
        outputTruncated: options.outputTruncated,
        toolCallId: options.toolCallId
      })
  }
}
