import type {
  AgentInput,
  AgentOutput,
  AskUserQuestionInput,
  AskUserQuestionOutput,
  BashInput,
  BashOutput,
  EnterPlanModeInput,
  EnterPlanModeOutput,
  ExitPlanModeInput,
  ExitPlanModeOutput,
  FileEditInput,
  FileEditOutput,
  FileReadInput,
  FileReadOutput,
  FileWriteInput,
  FileWriteOutput,
  GlobInput,
  GlobOutput,
  GrepInput,
  GrepOutput,
  NotebookEditInput,
  NotebookEditOutput,
  TaskCreateInput,
  TaskCreateOutput,
  TaskGetInput,
  TaskGetOutput,
  TaskListInput,
  TaskListOutput,
  TaskStopInput,
  TaskStopOutput,
  TaskUpdateInput,
  TaskUpdateOutput,
  TodoWriteInput,
  TodoWriteOutput,
  WebFetchInput,
  WebFetchOutput,
  WebSearchInput,
  WebSearchOutput,
  WorkflowInput,
  WorkflowOutput
} from '@anthropic-ai/claude-agent-sdk/sdk-tools'

import {
  asBoolean,
  asNumber,
  asString,
  asStringArray,
  type CanonicalToolCall,
  type GenericToolCall,
  isPlainRecord,
  nonEmptyString,
  type ToolTodoItem
} from '@cherrystudio/agent-runtime/tools'

/** Legacy Claude CLI tool schemas not exported individually by newer sdk-tools snapshots. */
export interface MultiEditInput {
  file_path: string
  edits: Array<{
    old_string: string
    new_string: string
    replace_all?: boolean
  }>
}

export interface BashOutputInput {
  bash_id?: string
  task_id?: string
  filter?: string
  block?: boolean
  timeout?: number
}

export interface SkillInput {
  skill: string
  args?: string
}

export interface TaskOutputInput {
  task_id: string
  block?: boolean
  timeout?: number
}

export interface SendMessageInput {
  to?: string
  message?: string
  summary?: string
}

export interface ClaudeBuiltinToolMap {
  Read: { input: FileReadInput; output: FileReadOutput }
  Write: { input: FileWriteInput; output: FileWriteOutput }
  Edit: { input: FileEditInput; output: FileEditOutput }
  MultiEdit: { input: MultiEditInput; output: unknown }
  Grep: { input: GrepInput; output: GrepOutput }
  Glob: { input: GlobInput; output: GlobOutput }
  Bash: { input: BashInput; output: BashOutput }
  BashOutput: { input: BashOutputInput; output: BashOutput | string }
  WebSearch: { input: WebSearchInput; output: WebSearchOutput }
  WebFetch: { input: WebFetchInput; output: WebFetchOutput }
  TodoWrite: { input: TodoWriteInput; output: TodoWriteOutput }
  EnterPlanMode: { input: EnterPlanModeInput; output: EnterPlanModeOutput }
  ExitPlanMode: { input: ExitPlanModeInput; output: ExitPlanModeOutput }
  Task: { input: AgentInput; output: AgentOutput }
  Agent: { input: AgentInput; output: AgentOutput }
  Skill: { input: SkillInput; output: unknown }
  TaskCreate: { input: TaskCreateInput; output: TaskCreateOutput }
  TaskGet: { input: TaskGetInput; output: TaskGetOutput }
  TaskUpdate: { input: TaskUpdateInput; output: TaskUpdateOutput }
  TaskList: { input: TaskListInput; output: TaskListOutput }
  TaskOutput: { input: TaskOutputInput; output: unknown }
  TaskStop: { input: TaskStopInput; output: TaskStopOutput }
  AskUserQuestion: { input: AskUserQuestionInput; output: AskUserQuestionOutput }
  NotebookEdit: { input: NotebookEditInput; output: NotebookEditOutput }
  Workflow: { input: WorkflowInput; output: WorkflowOutput }
  SendMessage: { input: SendMessageInput; output: unknown }
}

export type ClaudeBuiltinToolName = keyof ClaudeBuiltinToolMap

export type ClaudeBuiltinToolCall = {
  [K in ClaudeBuiltinToolName]: {
    name: K
    input: Partial<ClaudeBuiltinToolMap[K]['input']>
    output?: ClaudeBuiltinToolMap[K]['output'] | string
  }
}[ClaudeBuiltinToolName]

const CLAUDE_BUILTIN_TOOL_NAMES = new Set<string>([
  'Read',
  'Write',
  'Edit',
  'MultiEdit',
  'Grep',
  'Glob',
  'Bash',
  'BashOutput',
  'WebSearch',
  'WebFetch',
  'TodoWrite',
  'EnterPlanMode',
  'ExitPlanMode',
  'Task',
  'Agent',
  'Skill',
  'TaskCreate',
  'TaskGet',
  'TaskUpdate',
  'TaskList',
  'TaskOutput',
  'TaskStop',
  'AskUserQuestion',
  'NotebookEdit',
  'Workflow',
  'SendMessage'
] satisfies ClaudeBuiltinToolName[])

export function isClaudeBuiltinToolName(name: string): name is ClaudeBuiltinToolName {
  return CLAUDE_BUILTIN_TOOL_NAMES.has(name)
}

function normalizeTodoItems(raw: TodoWriteInput['todos'] | undefined): ToolTodoItem[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((entry) => {
    if (!isPlainRecord(entry) || typeof entry.content !== 'string') return []
    const status =
      entry.status === 'in_progress' || entry.status === 'completed' || entry.status === 'pending'
        ? entry.status
        : 'pending'
    return [
      {
        content: entry.content,
        status,
        ...(typeof entry.activeForm === 'string' && { activeForm: entry.activeForm })
      }
    ]
  })
}

function genericFallback(
  name: string,
  title: string,
  category: GenericToolCall['category'],
  args: unknown,
  output: unknown,
  writtenPaths?: string[]
): GenericToolCall {
  return {
    kind: 'generic',
    name,
    title,
    category,
    ...(writtenPaths && writtenPaths.length > 0 && { writtenPaths }),
    ...(args !== undefined && { args }),
    ...(output !== undefined && { output })
  }
}

function normalizeAskUserQuestions(questions: AskUserQuestionInput['questions'] | undefined) {
  if (!Array.isArray(questions)) return []
  return questions.flatMap((item) => {
    if (!isPlainRecord(item) || typeof item.question !== 'string' || !item.question.trim()) return []
    const options = Array.isArray(item.options)
      ? item.options.flatMap((option) => {
          if (!isPlainRecord(option) || typeof option.label !== 'string' || !option.label.trim()) return []
          // The SDK's `sdk-tools` option type declares only label/description/preview;
          // harnesses may still emit recommendation flags on the raw option.
          const recommendedOption = option as typeof option & {
            recommended?: unknown
            isRecommended?: unknown
            is_recommended?: unknown
          }
          const recommended =
            recommendedOption.recommended === true ||
            recommendedOption.isRecommended === true ||
            recommendedOption.is_recommended === true
          return [
            {
              label: option.label,
              ...(typeof option.description === 'string' && { description: option.description }),
              ...(typeof option.preview === 'string' && { preview: option.preview }),
              ...(recommended && { recommended: true })
            }
          ]
        })
      : []
    return [
      {
        question: item.question,
        header: typeof item.header === 'string' && item.header.trim() ? item.header : item.question,
        options,
        multiSelect: item.multiSelect === true
      }
    ]
  })
}

type ClaudeParsedPatchHunk = {
  oldString: string
  newString: string
  oldStartLine?: number
  newStartLine?: number
}

function parseClaudeStructuredPatch(output: unknown): ClaudeParsedPatchHunk[] | null {
  if (!isPlainRecord(output) || !Array.isArray(output.structuredPatch)) return null
  const hunks: ClaudeParsedPatchHunk[] = []
  for (const entry of output.structuredPatch) {
    if (!isPlainRecord(entry) || !Array.isArray(entry.lines)) return null
    const oldLines: string[] = []
    const newLines: string[] = []
    for (const rawLine of entry.lines) {
      if (typeof rawLine !== 'string') continue
      if (rawLine === '\\ No newline at end of file') continue
      if (rawLine.startsWith('-')) {
        oldLines.push(rawLine.slice(1))
      } else if (rawLine.startsWith('+')) {
        newLines.push(rawLine.slice(1))
      } else if (rawLine.startsWith(' ')) {
        const text = rawLine.slice(1)
        oldLines.push(text)
        newLines.push(text)
      } else {
        oldLines.push(rawLine)
        newLines.push(rawLine)
      }
    }
    const oldStart =
      typeof entry.oldStart === 'number' && Number.isInteger(entry.oldStart) && entry.oldStart >= 1
        ? entry.oldStart
        : undefined
    const newStart =
      typeof entry.newStart === 'number' && Number.isInteger(entry.newStart) && entry.newStart >= 1
        ? entry.newStart
        : undefined
    hunks.push({
      oldString: oldLines.join('\n'),
      newString: newLines.join('\n'),
      ...(oldStart !== undefined && { oldStartLine: oldStart }),
      ...(newStart !== undefined && { newStartLine: newStart })
    })
  }
  return hunks.length > 0 ? hunks : null
}

export function projectClaudeBuiltinToolCall(call: ClaudeBuiltinToolCall): CanonicalToolCall {
  const { name, output } = call

  switch (call.name) {
    case 'Read': {
      const filePath = nonEmptyString(call.input.file_path)
      const offset = asNumber(call.input.offset)
      const limit = asNumber(call.input.limit)
      return {
        kind: 'read',
        rawName: call.name,
        ...(filePath && { filePath }),
        ...(offset !== undefined && { offset }),
        ...(limit !== undefined && { limit }),
        ...(output !== undefined && { output })
      }
    }
    case 'Write': {
      const filePath = nonEmptyString(call.input.file_path)
      const result =
        isPlainRecord(output) && (output.type === 'create' || output.type === 'update') ? output : undefined
      const content = asString(result?.content) ?? asString(call.input.content)
      const hunks = result?.type === 'update' ? parseClaudeStructuredPatch(result) : null
      return {
        kind: 'write',
        ...(result?.type === 'create' && { created: true }),
        ...(hunks && { hunks }),
        rawName: call.name,
        ...(filePath && { filePath }),
        ...(content !== undefined && { content }),
        ...(output !== undefined && { output })
      }
    }
    case 'Edit': {
      const filePath = nonEmptyString(call.input.file_path)
      const replaceAll = asBoolean(call.input.replace_all)
      const structuredHunks = parseClaudeStructuredPatch(output)
      if (structuredHunks && structuredHunks.length > 1) {
        return {
          kind: 'multi_edit',
          rawName: call.name,
          ...(filePath && { filePath }),
          edits: structuredHunks.map((hunk) => ({
            ...hunk,
            ...(replaceAll !== undefined && { replaceAll })
          })),
          ...(output !== undefined && { output })
        }
      }
      if (structuredHunks && structuredHunks.length === 1) {
        const only = structuredHunks[0]
        return {
          kind: 'edit',
          rawName: call.name,
          ...(filePath && { filePath }),
          oldString: only.oldString,
          newString: only.newString,
          ...(only.oldStartLine !== undefined && { oldStartLine: only.oldStartLine }),
          ...(only.newStartLine !== undefined && { newStartLine: only.newStartLine }),
          ...(replaceAll !== undefined && { replaceAll }),
          ...(output !== undefined && { output })
        }
      }
      const oldString = asString(call.input.old_string)
      const newString = asString(call.input.new_string)
      return {
        kind: 'edit',
        rawName: call.name,
        ...(filePath && { filePath }),
        ...(oldString !== undefined && { oldString }),
        ...(newString !== undefined && { newString }),
        ...(replaceAll !== undefined && { replaceAll }),
        ...(output !== undefined && { output })
      }
    }
    case 'MultiEdit': {
      const filePath = nonEmptyString(call.input.file_path)
      const edits = Array.isArray(call.input.edits)
        ? call.input.edits.flatMap((entry) => {
            if (!isPlainRecord(entry) || typeof entry.old_string !== 'string' || typeof entry.new_string !== 'string') {
              return []
            }
            return [
              {
                oldString: entry.old_string,
                newString: entry.new_string,
                ...(typeof entry.replace_all === 'boolean' && { replaceAll: entry.replace_all })
              }
            ]
          })
        : []
      return {
        kind: 'multi_edit',
        rawName: call.name,
        ...(filePath && { filePath }),
        edits,
        ...(output !== undefined && { output })
      }
    }
    case 'Grep': {
      const pattern = asString(call.input.pattern)
      const path = asString(call.input.path)
      const glob = asString(call.input.glob)
      const outputMode = asString(call.input.output_mode)
      const type = asString(call.input.type)
      const headLimit = asNumber(call.input.head_limit)
      const multiline = asBoolean(call.input.multiline)
      return {
        kind: 'grep',
        rawName: call.name,
        ...(pattern !== undefined && { pattern }),
        ...(path !== undefined && { path }),
        ...(glob !== undefined && { glob }),
        ...(outputMode !== undefined && { outputMode }),
        ...(type !== undefined && { type }),
        ...(headLimit !== undefined && { headLimit }),
        ...(multiline !== undefined && { multiline }),
        ...(output !== undefined && { output })
      }
    }
    case 'Glob': {
      const pattern = asString(call.input.pattern)
      const path = asString(call.input.path)
      return {
        kind: 'glob',
        rawName: call.name,
        ...(pattern !== undefined && { pattern }),
        ...(path !== undefined && { path }),
        ...(output !== undefined && { output })
      }
    }
    case 'Bash': {
      const command = asString(call.input.command)
      const description = asString(call.input.description)
      const timeout = asNumber(call.input.timeout)
      const background = asBoolean(call.input.run_in_background)
      return {
        kind: 'shell',
        rawName: call.name,
        ...(command !== undefined && { command }),
        ...(description !== undefined && { description }),
        ...(timeout !== undefined && { timeout }),
        ...(background !== undefined && { background }),
        ...(output !== undefined && { output })
      }
    }
    case 'BashOutput': {
      const bashId = asString(call.input.bash_id)
      const taskId = asString(call.input.task_id)
      const filter = asString(call.input.filter)
      const block = asBoolean(call.input.block)
      const timeout = asNumber(call.input.timeout)
      return {
        kind: 'shell_output',
        rawName: call.name,
        ...(bashId !== undefined && { bashId }),
        ...(taskId !== undefined && { taskId }),
        ...(filter !== undefined && { filter }),
        ...(block !== undefined && { block }),
        ...(timeout !== undefined && { timeout }),
        ...(output !== undefined && { output })
      }
    }
    case 'WebSearch': {
      const query = asString(call.input.query)
      const allowedDomains = asStringArray(call.input.allowed_domains)
      const blockedDomains = asStringArray(call.input.blocked_domains)
      return {
        kind: 'web_search',
        rawName: call.name,
        ...(query !== undefined && { query }),
        ...(allowedDomains && { allowedDomains }),
        ...(blockedDomains && { blockedDomains }),
        ...(output !== undefined && { output })
      }
    }
    case 'WebFetch': {
      const url = asString(call.input.url)
      const prompt = asString(call.input.prompt)
      return {
        kind: 'web_fetch',
        rawName: call.name,
        ...(url !== undefined && { url }),
        ...(prompt !== undefined && { prompt }),
        ...(output !== undefined && { output })
      }
    }
    case 'TodoWrite':
      return {
        kind: 'todo_write',
        rawName: call.name,
        todos: normalizeTodoItems(call.input.todos),
        ...(output !== undefined && { output })
      }
    case 'EnterPlanMode':
      return genericFallback(call.name, 'Enter Plan Mode', 'plan', call.input, output)
    case 'ExitPlanMode': {
      const plan = asString((call.input as Record<string, unknown>).plan)
      return {
        kind: 'exit_plan_mode',
        rawName: call.name,
        ...(plan !== undefined && { plan }),
        ...(Array.isArray(call.input.allowedPrompts) && { allowedPrompts: call.input.allowedPrompts }),
        ...(output !== undefined && { output })
      }
    }
    case 'Task':
    case 'Agent': {
      const description = nonEmptyString(call.input.description)
      const prompt = asString(call.input.prompt)
      const subagentType = nonEmptyString(call.input.subagent_type)
      const model = nonEmptyString(call.input.model)
      const runInBackground = asBoolean(call.input.run_in_background)
      const outputRecord = isPlainRecord(output) ? output : undefined
      const inputRecord = call.input as Record<string, unknown>
      const sessionId = nonEmptyString(inputRecord.resume) ?? nonEmptyString(outputRecord?.agentId)
      return {
        kind: 'subagent',
        rawName: call.name,
        ...(description && { description }),
        ...(prompt !== undefined && { prompt }),
        ...(subagentType && { subagentType }),
        ...(model && { model }),
        ...(runInBackground !== undefined && { runInBackground }),
        ...(sessionId && { sessionId }),
        ...(output !== undefined && { output })
      }
    }
    case 'Skill': {
      const skillName = nonEmptyString(call.input.skill)
      const skillArgs = asString(call.input.args)
      return {
        kind: 'skill',
        rawName: call.name,
        ...(skillName && { name: skillName }),
        ...(skillArgs !== undefined && { args: skillArgs }),
        ...(output !== undefined && { output })
      }
    }
    case 'TaskCreate':
    case 'TaskGet':
    case 'TaskUpdate':
    case 'TaskList':
    case 'TaskOutput':
    case 'TaskStop': {
      const actionMap = {
        TaskCreate: 'create',
        TaskGet: 'get',
        TaskUpdate: 'update',
        TaskList: 'list',
        TaskOutput: 'output',
        TaskStop: 'stop'
      } as const
      const raw = call.input as Record<string, unknown>
      const taskId = nonEmptyString(raw.taskId ?? raw.task_id)
      const subject = nonEmptyString(raw.subject)
      const description = nonEmptyString(raw.description)
      const statusValue = nonEmptyString(raw.status)
      return {
        kind: 'task_control',
        rawName: call.name,
        action: actionMap[call.name],
        ...(taskId && { taskId }),
        ...(subject && { subject }),
        ...(description && { description }),
        ...(statusValue && { statusValue }),
        ...(Object.keys(raw).length > 0 && { rawInput: raw }),
        ...(output !== undefined && { output })
      }
    }
    case 'AskUserQuestion': {
      const questions = normalizeAskUserQuestions(call.input.questions)
      if (questions.length === 0) {
        return genericFallback(call.name, call.name, 'plan', call.input, output)
      }
      const answers =
        isPlainRecord(output) && isPlainRecord(output.answers)
          ? Object.fromEntries(
              Object.entries(output.answers).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
            )
          : undefined
      return {
        kind: 'ask_user_question',
        rawName: call.name,
        questions,
        ...(answers && Object.keys(answers).length > 0 && { answers }),
        ...(output !== undefined && { output })
      }
    }
    case 'NotebookEdit': {
      const notebookPath = nonEmptyString(call.input.notebook_path)
      return {
        kind: 'custom',
        customType: 'claude:notebook_edit',
        payload: call.input,
        ...(output !== undefined && { output }),
        fallback: genericFallback(
          call.name,
          notebookPath ?? 'NotebookEdit',
          'file',
          call.input,
          output,
          notebookPath ? [notebookPath] : undefined
        )
      }
    }
    case 'Workflow': {
      const workflowName = nonEmptyString(call.input.name) ?? nonEmptyString(call.input.description) ?? 'Workflow'
      return {
        kind: 'custom',
        customType: 'claude:workflow',
        payload: call.input,
        ...(output !== undefined && { output }),
        fallback: genericFallback(call.name, workflowName, 'subagent', call.input, output)
      }
    }
    case 'SendMessage': {
      const target = nonEmptyString(call.input.to)
      const message = asString(call.input.message)
      const summary = nonEmptyString(call.input.summary)
      return {
        kind: 'subagent_control',
        rawName: call.name,
        action: 'message',
        ...(summary && { title: summary }),
        ...(target && { targetIds: [target], targetLabel: target }),
        ...(message !== undefined && { message }),
        ...(output !== undefined && { output })
      }
    }
    default: {
      const _exhaustive: never = call
      return genericFallback(name, name, 'other', _exhaustive, output)
    }
  }
}

export function projectClaudeToolCall(toolName: string, input: unknown, output?: unknown): CanonicalToolCall {
  if (isClaudeBuiltinToolName(toolName)) {
    const typedInput = isPlainRecord(input) ? input : {}
    return projectClaudeBuiltinToolCall({
      name: toolName,
      input: typedInput as Partial<ClaudeBuiltinToolMap[typeof toolName]['input']>,
      output
    } as ClaudeBuiltinToolCall)
  }
  return genericFallback(toolName, toolName, 'other', input, output)
}
