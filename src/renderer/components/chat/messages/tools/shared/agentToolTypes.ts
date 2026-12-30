import type { ReactNode } from 'react'
import * as z from 'zod'

import type {
  ToolAskUserQuestionItem as RuntimeAskUserQuestionItem,
  ToolTodoItem
} from '@cherrystudio/agent-runtime/tools'
import { TO_MARKDOWN_TOOL_NAME } from '@shared/ai/builtinTools'
import { ElicitationFormSchema, type ElicitationForm } from '@shared/ai/elicitation'
import { InterviewActionSchema, type InterviewAction, NativeInteractionInputSchema } from '@shared/ai/nativeInteraction'
import { buildRawMcpToolName, CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'
import { isPlainRecord } from '@shared/utils/type'

export interface AgentInput {
  description: string
  prompt: string
  subagent_type: string
  model?: string
  resume?: string
  run_in_background?: boolean
  name?: string
  team_name?: string
}

export type AgentOutput =
  | {
      status: 'completed'
      prompt?: string
      content: Array<{ type: 'text'; text: string }>
      totalDurationMs: number
      totalTokens: number
      totalToolUseCount: number
    }
  | { status: 'async_launched'; agentId: string; description?: string; prompt?: string; outputFile?: string }
  | { status: 'remote_launched'; taskId?: string; description?: string; prompt?: string }
  | {
      status: 'teammate_spawned'
      teammate_id?: string
      agent_id?: string
      name?: string
      team_name?: string
      agent_type?: string
    }

export interface AskUserQuestionInput {
  questions: Array<{
    question: string
    header: string
    options: Array<{ label: string; description?: string; preview?: string }>
    multiSelect: boolean
  }>
  answers?: Record<string, string>
  annotations?: Record<string, { preview?: string; notes?: string }>
  metadata?: { source?: string }
}

export type AskUserQuestionOutput = {
  questions?: AskUserQuestionInput['questions']
  answers?: Record<string, string>
  annotations?: Record<string, { preview?: string; notes?: string }>
}

export interface BashInput {
  command: string
  description?: string
  timeout?: number
  run_in_background?: boolean
}
export interface BashOutput {
  stdout: string
  stderr: string
  interrupted: boolean
  isImage?: boolean
  backgroundTaskId?: string
}

export interface EnterWorktreeInput {
  name?: string
}
export type EnterWorktreeOutput = Record<string, unknown> | string

export interface ExitPlanModeInput {
  plan?: string
  allowedPrompts?: Array<{ tool: string; prompt: string }>
}
export interface ExitPlanModeOutput {
  plan: string | null
  isAgent: boolean
  filePath?: string
  hasTaskTool?: boolean
}

export interface ExitWorktreeInput {
  action?: 'keep' | 'remove'
  discard_changes?: boolean
}
export type ExitWorktreeOutput = Record<string, unknown> | string

export interface FileEditInput {
  file_path: string
  old_string: string
  new_string: string
  old_start_line?: number
  new_start_line?: number
  replace_all?: boolean
}
export type FileEditOutput = Record<string, unknown>

export interface FileReadInput {
  file_path: string
  offset?: number
  limit?: number
}
export type FileReadOutput = {
  type?: 'text' | 'image' | 'pdf' | 'notebook' | 'parts'
  file?: {
    filePath: string
    content: string
    numLines?: number
    startLine?: number
    totalLines?: number
    base64?: string
    type?: string
  }
}

export interface FileWriteInput {
  file_path: string
  content: string
}
export type FileWriteOutput = Record<string, unknown>

export interface GlobInput {
  pattern: string
  path?: string
}
export type GlobOutput =
  | { filenames?: string[]; durationMs?: number; numFiles?: number; truncated?: boolean }
  | Record<string, unknown>

export interface GrepInput {
  pattern: string
  path?: string
  glob?: string
  type?: string
  output_mode?: 'content' | 'files_with_matches' | 'count' | string
  head_limit?: number
  multiline?: boolean
  '-i'?: boolean
  '-n'?: boolean
  '-A'?: number
  '-B'?: number
  '-C'?: number
}
export type GrepOutput =
  | {
      mode?: string
      numFiles?: number
      filenames?: string[]
      content?: string
      numLines?: number
      numMatches?: number
    }
  | Record<string, unknown>

export interface ListMcpResourcesInput {
  server?: string
}
export type ListMcpResourcesOutput = Array<{
  uri: string
  name?: string
  description?: string
  mimeType?: string
  server?: string
}>

export interface NotebookEditInput {
  notebook_path: string
  cell_id?: string
  new_source: string
  cell_type?: 'code' | 'markdown'
  edit_mode?: 'replace' | 'insert' | 'delete'
}
export type NotebookEditOutput = Record<string, unknown>

export interface ReadMcpResourceInput {
  server: string
  uri: string
}
export type ReadMcpResourceOutput =
  | { contents?: Array<{ uri: string; mimeType?: string; text?: string; blob?: string }> }
  | Record<string, unknown>

export interface TaskCreateInput {
  subject: string
  description: string
  activeForm?: string
  metadata?: Record<string, unknown>
}
export type TaskCreateOutput = { task?: { id: string; subject: string } } | Record<string, unknown>

export interface TaskGetInput {
  taskId: string
}
export interface TaskGetOutput {
  task: {
    id: string
    subject: string
    description: string
    status: 'pending' | 'in_progress' | 'completed'
    blocks: string[]
    blockedBy: string[]
  } | null
}

export interface TaskListInput {}
export interface TaskListOutput {
  tasks: Array<{
    id: string
    subject: string
    status: 'pending' | 'in_progress' | 'completed'
    owner?: string
    blockedBy: string[]
  }>
}

export interface TaskStopInput {
  taskId?: string
  task_id?: string
  shell_id?: string
}
export interface TaskStopOutput {
  message?: string
  task_id?: string
  task_type?: string
}

export interface TaskUpdateInput {
  taskId: string
  subject?: string
  description?: string
  activeForm?: string
  status?: 'pending' | 'in_progress' | 'completed' | 'deleted'
  owner?: string
  addBlocks?: string[]
  addBlockedBy?: string[]
}
export type TaskUpdateOutput = Record<string, unknown>

export interface TodoWriteInput {
  todos: ToolTodoItem[]
}
export interface TodoWriteOutput {
  oldTodos?: ToolTodoItem[]
  newTodos?: ToolTodoItem[]
}

export interface WebFetchInput {
  url: string
  prompt: string
}
export interface WebFetchOutput {
  bytes?: number
  code?: number
  codeText?: string
  result?: string
  url?: string
  durationMs?: number
}

export interface WebSearchInput {
  query: string
  allowed_domains?: string[]
  blocked_domains?: string[]
}
export interface WebSearchOutput {
  query?: string
  results?: Array<unknown>
  durationSeconds?: number
}

export interface WorkflowInput {
  script?: string
  name?: string
  description?: string
  title?: string
}
export interface WorkflowOutput {
  status?: 'async_launched' | 'remote_launched'
  taskId?: string
  taskType?: 'local_workflow' | 'remote_agent'
  workflowName?: string
  runId?: string
  summary?: string
  warning?: string
  error?: string
  scriptPath?: string
  durationMs?: number
  totalToolUseCount?: number
  totalTokens?: number
}
export type SDKAskUserQuestionInputItem = RuntimeAskUserQuestionItem

export const AgentToolsType = {
  Skill: 'Skill',
  Agent: 'Agent',
  Read: 'Read',
  Task: 'Task',
  TaskOutput: 'TaskOutput',
  TaskStop: 'TaskStop',
  Bash: 'Bash',
  Search: 'Search',
  Glob: 'Glob',
  TodoWrite: 'TodoWrite',
  WebSearch: 'WebSearch',
  Grep: 'Grep',
  Write: 'Write',
  WebFetch: 'WebFetch',
  Edit: 'Edit',
  MultiEdit: 'MultiEdit',
  BashOutput: 'BashOutput',
  NotebookEdit: 'NotebookEdit',
  ExitPlanMode: 'ExitPlanMode',
  AskUserQuestion: 'AskUserQuestion',
  ToolSearch: 'ToolSearch',
  ListMcpResources: 'ListMcpResources',
  ReadMcpResource: 'ReadMcpResource',
  TaskCreate: 'TaskCreate',
  TaskGet: 'TaskGet',
  TaskUpdate: 'TaskUpdate',
  TaskList: 'TaskList',
  SendMessage: 'SendMessage',
  TeamCreate: 'TeamCreate',
  TeamDelete: 'TeamDelete',
  EnterWorktree: 'EnterWorktree',
  ExitWorktree: 'ExitWorktree',
  Workflow: 'Workflow'
} as const

export type AgentToolsType = (typeof AgentToolsType)[keyof typeof AgentToolsType]

export const AGENT_TOOL_NAME_SET = new Set<string>(Object.values(AgentToolsType))

export function isValidAgentToolsType(toolName: unknown): toolName is AgentToolsType {
  return typeof toolName === 'string' && AGENT_TOOL_NAME_SET.has(toolName)
}

export type TextOutput = {
  type: 'text'
  text: string
}

export interface SkillToolInput {
  /** Claude uses `skill`; dsh's native skill tool uses `name`. */
  skill?: string
  name?: string
  args?: string
}
export type SkillToolOutput = string | TextOutput[]

export type ReadToolInput = FileReadInput
export type ReadToolOutput =
  | FileReadOutput
  | string
  | TextOutput[]
  | unknown[]
  | { content: unknown[]; isError?: boolean }

export type TaskToolInput = AgentInput
export type TaskToolOutput = AgentOutput | TextOutput[]

export type AgentToolInput = AgentInput
export type AgentToolOutput = AgentOutput | TextOutput[]

// Historical TaskOutput messages still need rendering after the SDK removed its input type.
export type TaskOutputToolInput = {
  taskId?: string
  task_id?: string
  block?: boolean
  timeout?: number
}
export type TaskOutputToolOutput = Record<string, unknown> | unknown[] | string

export type TaskStopToolInput = TaskStopInput
export type TaskStopToolOutput = TaskStopOutput | string

export type BashToolInput = BashInput
export type BashToolOutput = BashOutput | string

export type SearchToolInput = string
export type SearchToolOutput = string

export type GlobToolInput = GlobInput
export type GlobToolOutput = GlobOutput | string

export type TodoItem = Omit<TodoWriteInput['todos'][number], 'activeForm'> & { activeForm?: string }
export type TodoWriteToolInput = { todos: TodoItem[] }
export type TodoWriteToolOutput = TodoWriteOutput | string | TextOutput[]

export type WebSearchToolInput = WebSearchInput
export type WebSearchToolOutput = WebSearchOutput | string

export type WebFetchToolInput = WebFetchInput
export type WebFetchToolOutput = WebFetchOutput | string

export type GrepToolInput = GrepInput
export type GrepToolOutput = GrepOutput | string

export type WriteToolInput = FileWriteInput
export type WriteToolOutput = FileWriteOutput | string

export type EditToolInput = FileEditInput
export type EditToolOutput = FileEditOutput | string

export type MultiEditToolInput = {
  file_path: string
  edits: Array<{
    old_string: string
    new_string: string
    old_start_line?: number
    new_start_line?: number
    replace_all?: boolean
  }>
}
export type MultiEditToolOutput = string

export type BashOutputToolInput = Partial<TaskOutputToolInput> & {
  bash_id?: string
  filter?: string
}
export type BashOutputToolOutput = string

export type NotebookEditToolInput = NotebookEditInput
export type NotebookEditToolOutput = NotebookEditOutput | string

export type ExitPlanModeToolInput = ExitPlanModeInput & {
  plan?: string
}
export type ExitPlanModeToolOutput = ExitPlanModeOutput | string

export interface ToolSearchToolInput {
  query: string
  max_results?: number
}

export const ToolSearchToolOutputSchema = z.union([
  z.array(z.object({ type: z.literal('tool_reference'), tool_name: z.string() })),
  z.string()
])
export type ToolSearchToolOutput = z.infer<typeof ToolSearchToolOutputSchema>

export const AskUserQuestionOptionSchema = z.object({
  id: z.string().optional(),
  label: z.string(),
  description: z.string().optional(),
  preview: z.string().optional(),
  recommended: z.boolean().optional()
})

export const AskUserQuestionItemSchema = z.object({
  id: z.string().optional(),
  question: z.string(),
  header: z.string(),
  options: z.array(AskUserQuestionOptionSchema),
  multiSelect: z.boolean().default(false),
  allowCustomAnswer: z.boolean().optional()
})

export const AskUserQuestionAnswerSchema = z.record(z.string(), z.string())

export const AskUserQuestionToolInputSchema = z.object({
  responseMode: NativeInteractionInputSchema.shape.responseMode.optional(),
  interviewActions: z.array(InterviewActionSchema).optional(),
  interviewAction: InterviewActionSchema.optional(),
  elicitation: z.object({ schema: ElicitationFormSchema, message: z.string(), agentName: z.string() }).optional(),
  questions: z.array(AskUserQuestionItemSchema).min(1),
  answers: AskUserQuestionAnswerSchema.optional(),
  annotations: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  metadata: z.record(z.string(), z.unknown()).optional()
})

type SDKAskUserQuestionItem = AskUserQuestionInput['questions'][number]
type SDKAskUserQuestionOption = SDKAskUserQuestionItem['options'][number]

export type AskUserQuestionOption = Omit<SDKAskUserQuestionOption, 'description'> & {
  id?: string
  description?: string
  recommended?: boolean
}
export type AskUserQuestionItem = Omit<SDKAskUserQuestionItem, 'options'> & {
  id?: string
  options: AskUserQuestionOption[]
  allowCustomAnswer?: boolean
}
export type AskUserQuestionToolInput = Omit<AskUserQuestionInput, 'questions'> & {
  responseMode?: 'native-request'
  interviewActions?: InterviewAction[]
  interviewAction?: InterviewAction
  elicitation?: { schema: ElicitationForm; message: string; agentName: string }
  questions: AskUserQuestionItem[]
}
export type AskUserQuestionToolOutput = AskUserQuestionOutput
export type AskUserQuestionAnswer = NonNullable<AskUserQuestionInput['answers']>

export function isAskUserQuestionToolName(toolName: unknown): boolean {
  return toolName === AgentToolsType.AskUserQuestion || toolName === 'builtin_AskUserQuestion'
}

/** `files` document converter — an MCP tool, so it is keyed by its runtime wire name. */
export const TO_MARKDOWN_RUNTIME_TOOL_NAME = buildRawMcpToolName(CHERRY_MCP_SERVER.FILES, TO_MARKDOWN_TOOL_NAME)

/**
 * Whether an `Agent`/`Task` result is a launch receipt for a subagent that is still running. A
 * detached subagent returns immediately, so its tool call reaches a terminal state while the work has
 * barely started — the tool call finished, the task did not.
 */
export function isBackgroundAgentOutput(output: AgentToolOutput | undefined): boolean {
  if (!output || Array.isArray(output)) return false
  return output.status === 'async_launched' || output.status === 'remote_launched'
}

/**
 * Safely parse AskUserQuestionToolInput from unknown data.
 * Returns undefined if the data doesn't match the expected structure.
 */
export function parseAskUserQuestionToolInput(value: unknown): AskUserQuestionToolInput | undefined {
  const result = AskUserQuestionToolInputSchema.safeParse(value)
  return result.success ? result.data : undefined
}

export function parseAskUserQuestionToolOutput(value: unknown): AskUserQuestionToolInput | undefined {
  return (
    parseAskUserQuestionToolInput(value) ??
    (isPlainRecord(value) ? parseAskUserQuestionToolInput(value.details) : undefined)
  )
}

export type ListMcpResourcesToolInput = ListMcpResourcesInput
export type ListMcpResourcesToolOutput = ListMcpResourcesOutput | string

export type ReadMcpResourceToolInput = ReadMcpResourceInput
export type ReadMcpResourceToolOutput = ReadMcpResourceOutput | string

export type KillBashToolInput = TaskStopInput
export type KillBashToolOutput = TaskStopOutput | string

export type TaskCreateToolInput = TaskCreateInput
export type TaskCreateToolOutput = TaskCreateOutput | string

export type TaskGetToolInput = TaskGetInput
export type TaskGetToolOutput = TaskGetOutput | string

export type TaskUpdateToolInput = TaskUpdateInput
export type TaskUpdateToolOutput = TaskUpdateOutput | string

export type TaskListToolInput = TaskListInput
export type TaskListToolOutput = TaskListOutput | string

export type EnterWorktreeToolInput = EnterWorktreeInput
export type EnterWorktreeToolOutput = EnterWorktreeOutput | string

export type ExitWorktreeToolInput = ExitWorktreeInput
export type ExitWorktreeToolOutput = ExitWorktreeOutput | string

/** The Workflow tool always launches in the background, so its result is a launch receipt. */
export type WorkflowToolInput = WorkflowInput
export type WorkflowToolOutput = WorkflowOutput | string

// Agent-teams tools are runtime/experimental (not in the SDK typed union) — loosely typed.
export type SendMessageToolInput = { to?: string; message?: string } & Record<string, unknown>
export type SendMessageToolOutput = string
export type TeamCreateToolInput = Record<string, unknown>
export type TeamCreateToolOutput = string
export type TeamDeleteToolInput = Record<string, unknown>
export type TeamDeleteToolOutput = string

export type ToolInput =
  | SkillToolInput
  | AgentToolInput
  | ReadToolInput
  | TaskOutputToolInput
  | TaskStopToolInput
  | BashToolInput
  | BashOutputToolInput
  | SearchToolInput
  | GlobToolInput
  | TodoWriteToolInput
  | WebSearchToolInput
  | GrepToolInput
  | WriteToolInput
  | WebFetchToolInput
  | EditToolInput
  | MultiEditToolInput
  | NotebookEditToolInput
  | ExitPlanModeToolInput
  | ListMcpResourcesToolInput
  | ReadMcpResourceToolInput
  | AskUserQuestionToolInput
  | ToolSearchToolInput
  | TaskCreateToolInput
  | TaskGetToolInput
  | TaskUpdateToolInput
  | TaskListToolInput
  | SendMessageToolInput
  | TeamCreateToolInput
  | TeamDeleteToolInput
  | EnterWorktreeToolInput
  | ExitWorktreeToolInput
  | WorkflowToolInput

export type ToolOutput =
  | SkillToolOutput
  | AgentToolOutput
  | ReadToolOutput
  | TaskToolOutput
  | TaskOutputToolOutput
  | TaskStopToolOutput
  | BashToolOutput
  | GlobToolOutput
  | TodoWriteToolOutput
  | WebSearchToolOutput
  | GrepToolOutput
  | WriteToolOutput
  | WebFetchToolOutput
  | EditToolOutput
  | NotebookEditToolOutput
  | ExitPlanModeToolOutput
  | ListMcpResourcesToolOutput
  | ReadMcpResourceToolOutput
  | KillBashToolOutput
  | AskUserQuestionToolOutput
  | ToolSearchToolOutput
  | TaskCreateToolOutput
  | TaskGetToolOutput
  | TaskUpdateToolOutput
  | TaskListToolOutput
  | EnterWorktreeToolOutput
  | ExitWorktreeToolOutput
  | WorkflowToolOutput

export interface ToolInputMap {
  [AgentToolsType.Skill]: SkillToolInput
  [AgentToolsType.Agent]: AgentToolInput
  [AgentToolsType.Read]: ReadToolInput
  [AgentToolsType.Task]: TaskToolInput
  [AgentToolsType.TaskOutput]: TaskOutputToolInput
  [AgentToolsType.TaskStop]: TaskStopToolInput
  [AgentToolsType.Bash]: BashToolInput
  [AgentToolsType.Search]: SearchToolInput
  [AgentToolsType.Glob]: GlobToolInput
  [AgentToolsType.TodoWrite]: TodoWriteToolInput
  [AgentToolsType.WebSearch]: WebSearchToolInput
  [AgentToolsType.Grep]: GrepToolInput
  [AgentToolsType.Write]: WriteToolInput
  [AgentToolsType.WebFetch]: WebFetchToolInput
  [AgentToolsType.Edit]: EditToolInput
  [AgentToolsType.MultiEdit]: MultiEditToolInput
  [AgentToolsType.BashOutput]: BashOutputToolInput
  [AgentToolsType.NotebookEdit]: NotebookEditToolInput
  [AgentToolsType.ExitPlanMode]: ExitPlanModeToolInput
  [AgentToolsType.AskUserQuestion]: AskUserQuestionToolInput
  [AgentToolsType.ToolSearch]: ToolSearchToolInput
  [AgentToolsType.ListMcpResources]: ListMcpResourcesToolInput
  [AgentToolsType.ReadMcpResource]: ReadMcpResourceToolInput
  [AgentToolsType.TaskCreate]: TaskCreateToolInput
  [AgentToolsType.TaskGet]: TaskGetToolInput
  [AgentToolsType.TaskUpdate]: TaskUpdateToolInput
  [AgentToolsType.TaskList]: TaskListToolInput
  [AgentToolsType.SendMessage]: SendMessageToolInput
  [AgentToolsType.TeamCreate]: TeamCreateToolInput
  [AgentToolsType.TeamDelete]: TeamDeleteToolInput
  [AgentToolsType.EnterWorktree]: EnterWorktreeToolInput
  [AgentToolsType.ExitWorktree]: ExitWorktreeToolInput
  [AgentToolsType.Workflow]: WorkflowToolInput
}

export interface ToolOutputMap {
  [AgentToolsType.Skill]: SkillToolOutput
  [AgentToolsType.Agent]: AgentToolOutput
  [AgentToolsType.Read]: ReadToolOutput
  [AgentToolsType.Task]: TaskToolOutput
  [AgentToolsType.TaskOutput]: TaskOutputToolOutput
  [AgentToolsType.TaskStop]: TaskStopToolOutput
  [AgentToolsType.Bash]: BashToolOutput
  [AgentToolsType.Search]: SearchToolOutput
  [AgentToolsType.Glob]: GlobToolOutput
  [AgentToolsType.TodoWrite]: TodoWriteToolOutput
  [AgentToolsType.WebSearch]: WebSearchToolOutput
  [AgentToolsType.Grep]: GrepToolOutput
  [AgentToolsType.Write]: WriteToolOutput
  [AgentToolsType.WebFetch]: WebFetchToolOutput
  [AgentToolsType.Edit]: EditToolOutput
  [AgentToolsType.MultiEdit]: MultiEditToolOutput
  [AgentToolsType.BashOutput]: BashOutputToolOutput
  [AgentToolsType.NotebookEdit]: NotebookEditToolOutput
  [AgentToolsType.ExitPlanMode]: ExitPlanModeToolOutput
  [AgentToolsType.AskUserQuestion]: AskUserQuestionToolOutput
  [AgentToolsType.ToolSearch]: ToolSearchToolOutput
  [AgentToolsType.ListMcpResources]: ListMcpResourcesToolOutput
  [AgentToolsType.ReadMcpResource]: ReadMcpResourceToolOutput
  [AgentToolsType.TaskCreate]: TaskCreateToolOutput
  [AgentToolsType.TaskGet]: TaskGetToolOutput
  [AgentToolsType.TaskUpdate]: TaskUpdateToolOutput
  [AgentToolsType.TaskList]: TaskListToolOutput
  [AgentToolsType.SendMessage]: SendMessageToolOutput
  [AgentToolsType.TeamCreate]: TeamCreateToolOutput
  [AgentToolsType.TeamDelete]: TeamDeleteToolOutput
  [AgentToolsType.EnterWorktree]: EnterWorktreeToolOutput
  [AgentToolsType.ExitWorktree]: ExitWorktreeToolOutput
  [AgentToolsType.Workflow]: WorkflowToolOutput
}

export interface ResolvedAgentToolPresentation {
  key: string
  header: ReactNode
  interactiveHeader?: boolean
  headerLink?: ReactNode
  headerTrailing?: ReactNode
  preview?: ReactNode
  inlineContent?: ReactNode
  bodyInput?: ReactNode
  renderBody?: () => ReactNode
  actions?: ReactNode
  headerClassName?: string
  bodyClassName?: string
}

export type ToolRendererProps<T extends AgentToolsType = AgentToolsType> = {
  input?: ToolInputMap[T]
  output?: ToolOutputMap[T]
  /** True when the tool call finished with an error response. */
  hasError?: boolean
}

export type AgentToolPresenterFn<T extends AgentToolsType = AgentToolsType> = (
  props: ToolRendererProps<T>
) => ResolvedAgentToolPresentation

export type AgentToolPresentersMap = Partial<{
  [T in AgentToolsType]: AgentToolPresenterFn<T>
}>
