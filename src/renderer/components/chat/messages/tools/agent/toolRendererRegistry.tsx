import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'
import { isPlainRecord } from '@shared/utils/type'

import { AgentToolsType, type ToolInputMap, type ToolOutputMap, type ToolRenderersMap } from '../shared/agentToolTypes'
import type { ToolStatus } from '../shared/GenericTools'
import type { ToolDisclosureItem } from '../shared/ToolDisclosure'
import { AgentTool } from './AgentTool'
import { BashOutputTool } from './BashOutputTool'
import { BashTool } from './BashTool'
import { EditTool } from './EditTool'
import { ExitPlanModeTool } from './ExitPlanModeTool'
import { getGenericToolDisclosure } from './GenericTool'
import { GlobTool } from './GlobTool'
import { GrepTool } from './GrepTool'
import { MultiEditTool } from './MultiEditTool'
import { NotebookEditTool } from './NotebookEditTool'
import { ReadTool } from './ReadTool'
import { SearchTool } from './SearchTool'
import { SkillTool } from './SkillTool'
import { createStructuredAgentTool } from './StructuredAgentTool'
import { getSubagentControlDisclosure } from './SubagentControlTool'
import { TaskCreateTool, TaskGetTool, TaskListTool, TaskOutputTool, TaskStopTool, TaskUpdateTool } from './TaskTool'
import { TodoWriteTool } from './TodoWriteTool'
import { ToolSearchTool } from './ToolSearchTool'
import { WebFetchTool } from './WebFetchTool'
import { WebSearchTool } from './WebSearchTool'
import { WorkflowTool } from './WorkflowTool'
import { WriteTool } from './WriteTool'

const AGENT_TOOL_VALUES = new Set<string>(Object.values(AgentToolsType))

export const toolRenderers: ToolRenderersMap = {
  [AgentToolsType.Agent]: AgentTool,
  [AgentToolsType.Read]: ReadTool,
  [AgentToolsType.Task]: createStructuredAgentTool(AgentToolsType.Task),
  [AgentToolsType.TaskOutput]: TaskOutputTool,
  [AgentToolsType.TaskStop]: TaskStopTool,
  [AgentToolsType.Bash]: BashTool,
  [AgentToolsType.Search]: SearchTool,
  [AgentToolsType.Glob]: GlobTool,
  [AgentToolsType.TodoWrite]: TodoWriteTool,
  [AgentToolsType.WebSearch]: WebSearchTool,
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
  [AgentToolsType.TaskCreate]: TaskCreateTool,
  [AgentToolsType.TaskGet]: TaskGetTool,
  [AgentToolsType.TaskUpdate]: TaskUpdateTool,
  [AgentToolsType.TaskList]: TaskListTool,
  [AgentToolsType.SendMessage]: createStructuredAgentTool(AgentToolsType.SendMessage),
  [AgentToolsType.TeamCreate]: createStructuredAgentTool(AgentToolsType.TeamCreate),
  [AgentToolsType.TeamDelete]: createStructuredAgentTool(AgentToolsType.TeamDelete),
  [AgentToolsType.EnterWorktree]: createStructuredAgentTool(AgentToolsType.EnterWorktree),
  [AgentToolsType.ExitWorktree]: createStructuredAgentTool(AgentToolsType.ExitWorktree),
  [AgentToolsType.Workflow]: WorkflowTool
}

export function renderTool<T extends AgentToolsType>(
  toolName: T,
  input?: ToolInputMap[T],
  output?: ToolOutputMap[T],
  hasError?: boolean
): ToolDisclosureItem {
  const renderer = toolRenderers[toolName]
  if (!renderer) return { key: toolName, label: null }
  return renderer({ input, output, hasError })
}

export function isValidAgentToolsType(toolName: unknown): toolName is AgentToolsType {
  return typeof toolName === 'string' && AGENT_TOOL_VALUES.has(toolName)
}

export function getCanonicalCoreDisplayToolName(canonical: CanonicalToolCall): AgentToolsType | undefined {
  switch (canonical.kind) {
    case 'read':
      return AgentToolsType.Read
    case 'write':
      return AgentToolsType.Write
    case 'edit':
      return AgentToolsType.Edit
    case 'multi_edit':
      return AgentToolsType.MultiEdit
    case 'grep':
      return AgentToolsType.Grep
    case 'glob':
      return AgentToolsType.Glob
    case 'shell':
      return AgentToolsType.Bash
    case 'shell_output':
      return AgentToolsType.BashOutput
    case 'web_search':
      return AgentToolsType.WebSearch
    case 'web_fetch':
      return AgentToolsType.WebFetch
    case 'ask_user_question':
      return AgentToolsType.AskUserQuestion
    case 'todo_write':
      return AgentToolsType.TodoWrite
    case 'exit_plan_mode':
      return AgentToolsType.ExitPlanMode
    case 'subagent':
      return AgentToolsType.Task
    case 'skill':
      return AgentToolsType.Skill
    case 'task_control':
      switch (canonical.action) {
        case 'create':
          return AgentToolsType.TaskCreate
        case 'get':
          return AgentToolsType.TaskGet
        case 'update':
          return AgentToolsType.TaskUpdate
        case 'list':
          return AgentToolsType.TaskList
        case 'output':
          return AgentToolsType.TaskOutput
        case 'stop':
          return AgentToolsType.TaskStop
      }
      return undefined
    default:
      return undefined
  }
}

function isTerminalReferenceItem(value: unknown): boolean {
  return isPlainRecord(value) && value.type === 'terminal' && typeof value.terminalId === 'string'
}

function isTerminalReferenceOnlyOutput(value: unknown): boolean {
  if (value === undefined || value === null || value === '' || value === 'completed' || value === 'failed') return true
  if (isTerminalReferenceItem(value)) return true
  return Array.isArray(value) && value.every(isTerminalReferenceItem)
}

export function renderCanonicalTool(
  canonical: CanonicalToolCall,
  options: { output?: unknown; hasError?: boolean; toolCallId?: string; status?: ToolStatus } = {}
): ToolDisclosureItem {
  const effectiveOutput = options.output ?? canonical.output
  switch (canonical.kind) {
    case 'read':
      return renderTool(
        AgentToolsType.Read,
        { file_path: canonical.filePath ?? '', offset: canonical.offset, limit: canonical.limit },
        effectiveOutput as ToolOutputMap['Read'],
        options.hasError
      )
    case 'write':
      return renderTool(
        AgentToolsType.Write,
        { file_path: canonical.filePath ?? '', content: canonical.content ?? '' },
        effectiveOutput as ToolOutputMap['Write'],
        options.hasError
      )
    case 'edit':
      return renderTool(
        AgentToolsType.Edit,
        {
          file_path: canonical.filePath ?? '',
          old_string: canonical.oldString ?? '',
          new_string: canonical.newString ?? '',
          replace_all: canonical.replaceAll
        },
        effectiveOutput as ToolOutputMap['Edit'],
        options.hasError
      )
    case 'multi_edit':
      return renderTool(
        AgentToolsType.MultiEdit,
        {
          file_path: canonical.filePath ?? '',
          edits: canonical.edits.map((entry) => ({
            old_string: entry.oldString,
            new_string: entry.newString,
            replace_all: entry.replaceAll
          }))
        },
        effectiveOutput as ToolOutputMap['MultiEdit'],
        options.hasError
      )
    case 'grep':
      return renderTool(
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
      return renderTool(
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
      return renderTool(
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
      return renderTool(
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
      return renderTool(
        AgentToolsType.WebFetch,
        { url: canonical.url ?? canonical.urls?.[0] ?? '', prompt: canonical.prompt ?? '' },
        effectiveOutput as ToolOutputMap['WebFetch'],
        options.hasError
      )
    case 'todo_write':
      return renderTool(
        AgentToolsType.TodoWrite,
        { todos: canonical.todos },
        effectiveOutput as ToolOutputMap['TodoWrite'],
        options.hasError
      )
    case 'exit_plan_mode':
      return renderTool(
        AgentToolsType.ExitPlanMode,
        {
          plan: canonical.plan,
          allowedPrompts: canonical.allowedPrompts as ToolInputMap['ExitPlanMode']['allowedPrompts']
        },
        effectiveOutput as ToolOutputMap['ExitPlanMode'],
        options.hasError
      )
    case 'subagent':
      return renderTool(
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
      return renderTool(
        AgentToolsType.Skill,
        { skill: canonical.name ?? '', args: canonical.args },
        effectiveOutput as ToolOutputMap['Skill'],
        options.hasError
      )
    case 'task_control': {
      const targetName = getCanonicalCoreDisplayToolName(canonical)!
      return renderTool(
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
      return getSubagentControlDisclosure({
        tool: canonical,
        output: effectiveOutput,
        toolCallId: options.toolCallId,
        hasError: options.hasError,
        status: options.status
      })
    case 'ask_user_question':
      return { key: AgentToolsType.AskUserQuestion, label: canonical.title ?? AgentToolsType.AskUserQuestion }
    case 'generic':
      return getGenericToolDisclosure({
        tool: canonical,
        output: effectiveOutput,
        toolCallId: options.toolCallId
      })
    case 'custom':
      if (canonical.customType === 'claude:workflow') {
        return renderTool(
          AgentToolsType.Workflow,
          canonical.payload as ToolInputMap['Workflow'],
          effectiveOutput as ToolOutputMap['Workflow'],
          options.hasError
        )
      }
      if (canonical.customType === 'claude:notebook_edit') {
        return renderTool(
          AgentToolsType.NotebookEdit,
          canonical.payload as ToolInputMap['NotebookEdit'],
          effectiveOutput as ToolOutputMap['NotebookEdit'],
          options.hasError
        )
      }
      return getGenericToolDisclosure({
        tool: canonical.fallback,
        output: effectiveOutput,
        toolCallId: options.toolCallId
      })
  }
}
