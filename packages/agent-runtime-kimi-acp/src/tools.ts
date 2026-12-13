import {
  type AcpToolCallState,
  asBoolean,
  asNumber,
  asString,
  type CanonicalToolCall,
  commonAcpToolFields,
  extractAcpAskUserQuestion,
  extractAcpFirstString,
  isPlainRecord,
  mapAcpContentBlocks,
  nonEmptyString,
  normalizeAcpTodoItems,
  resolveAcpShellFields,
  resolveAcpSubagentSessionId,
  resolveAcpToolName
} from '@cherrystudio/agent-runtime-acp/tools'

export type KimiToolName =
  | 'Read'
  | 'ReadFile'
  | 'ReadMediaFile'
  | 'Write'
  | 'WriteFile'
  | 'Edit'
  | 'StrReplaceFile'
  | 'Bash'
  | 'Shell'
  | 'Terminal'
  | 'Glob'
  | 'Find'
  | 'Grep'
  | 'FetchURL'
  | 'WebFetch'
  | 'SearchWeb'
  | 'WebSearch'
  | 'Agent'
  | 'Task'
  | 'Subagent'
  | 'AgentSwarm'
  | 'TodoList'
  | 'SetTodoList'
  | 'TodoWrite'
  | 'AskUserQuestion'
  | 'ExitPlanMode'
  | 'Skill'
  | 'TaskList'
  | 'TaskOutput'
  | 'TaskStop'

const KIMI_TOOL_NAMES = new Set<string>([
  'Read',
  'ReadFile',
  'ReadMediaFile',
  'Write',
  'WriteFile',
  'Edit',
  'StrReplaceFile',
  'Bash',
  'Shell',
  'Terminal',
  'Glob',
  'Find',
  'Grep',
  'FetchURL',
  'WebFetch',
  'SearchWeb',
  'WebSearch',
  'Agent',
  'Task',
  'Subagent',
  'AgentSwarm',
  'TodoList',
  'SetTodoList',
  'TodoWrite',
  'AskUserQuestion',
  'ExitPlanMode',
  'Skill',
  'TaskList',
  'TaskOutput',
  'TaskStop'
] satisfies KimiToolName[])

function resolveKimiToolName(tool: AcpToolCallState, output?: unknown): KimiToolName | undefined {
  const candidate = resolveAcpToolName(tool)
  if (candidate && KIMI_TOOL_NAMES.has(candidate)) return candidate as KimiToolName
  if (resolveAcpSubagentSessionId(tool, output)) return 'Agent'
  if (
    tool.kind === 'other' &&
    isPlainRecord(tool.rawInput) &&
    nonEmptyString(tool.rawInput.prompt) &&
    (nonEmptyString(tool.rawInput.subagent_type) ||
      nonEmptyString(tool.rawInput.subagent_name) ||
      nonEmptyString(tool.rawInput.description))
  ) {
    return 'Agent'
  }
  return undefined
}

export function projectKimiToolCall(tool: AcpToolCallState, output?: unknown): CanonicalToolCall | undefined {
  const typedName = resolveKimiToolName(tool, output)
  if (!typedName) return undefined
  const args = isPlainRecord(tool.rawInput) ? tool.rawInput : {}
  const resolvedOutput = output ?? tool.rawOutput ?? tool.content
  const common = commonAcpToolFields(tool)
  const filePath = tool.locations?.[0]?.path ?? extractAcpFirstString(args, ['file_path', 'path'])

  switch (typedName) {
    case 'Read':
    case 'ReadFile':
    case 'ReadMediaFile':
      return {
        kind: 'read',
        ...common,
        ...(filePath && { filePath }),
        ...(asNumber(args.offset ?? args.line_offset) !== undefined && {
          offset: asNumber(args.offset ?? args.line_offset)
        }),
        ...(asNumber(args.limit ?? args.n_lines) !== undefined && {
          limit: asNumber(args.limit ?? args.n_lines)
        }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'Write':
    case 'WriteFile':
      return {
        kind: 'write',
        ...common,
        ...(filePath && { filePath }),
        ...(asString(args.content) !== undefined && { content: asString(args.content) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'Edit':
    case 'StrReplaceFile': {
      if (Array.isArray(args.edits)) {
        const edits = args.edits.flatMap((entry) => {
          if (!isPlainRecord(entry)) return []
          const oldString = asString(entry.old ?? entry.old_string ?? entry.oldText)
          const newString = asString(entry.new ?? entry.new_string ?? entry.newText)
          if (oldString === undefined || newString === undefined) return []
          return [
            {
              oldString,
              newString,
              ...(typeof entry.replace_all === 'boolean' && { replaceAll: entry.replace_all })
            }
          ]
        })
        if (edits.length > 0) {
          return {
            kind: 'multi_edit',
            ...common,
            ...(filePath && { filePath }),
            edits,
            ...(resolvedOutput !== undefined && { output: resolvedOutput })
          }
        }
      }
      const diff = mapAcpContentBlocks(tool, tool.content).find((b) => b.type === 'diff')
      const singleEdit = isPlainRecord(args.edit) ? args.edit : args
      const oldString =
        asString(singleEdit.old ?? singleEdit.old_string ?? singleEdit.oldText) ??
        (diff?.type === 'diff' && diff.oldText != null ? diff.oldText : undefined)
      const newString =
        asString(singleEdit.new ?? singleEdit.new_string ?? singleEdit.newText) ??
        (diff?.type === 'diff' ? diff.newText : undefined)
      return {
        kind: 'edit',
        ...common,
        ...(filePath && { filePath }),
        ...(oldString !== undefined && { oldString }),
        ...(newString !== undefined && { newString }),
        ...(asBoolean(singleEdit.replace_all ?? singleEdit.replaceAll) !== undefined && {
          replaceAll: asBoolean(singleEdit.replace_all ?? singleEdit.replaceAll)
        }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'Bash':
    case 'Shell':
    case 'Terminal':
      return {
        kind: 'shell',
        ...common,
        ...(extractAcpFirstString(args, ['command', 'cmd']) && {
          command: extractAcpFirstString(args, ['command', 'cmd'])
        }),
        ...(asString(args.description) !== undefined && { description: asString(args.description) }),
        ...(asString(args.cwd) !== undefined && { cwd: asString(args.cwd) }),
        ...(asNumber(args.timeout) !== undefined && { timeout: asNumber(args.timeout) }),
        ...resolveAcpShellFields(tool, output)
      }
    case 'Glob':
    case 'Find':
      return {
        kind: 'glob',
        ...common,
        ...(asString(args.pattern) !== undefined && { pattern: asString(args.pattern) }),
        ...(extractAcpFirstString(args, ['path', 'directory']) && {
          path: extractAcpFirstString(args, ['path', 'directory'])
        }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'Grep':
      return {
        kind: 'grep',
        ...common,
        ...(asString(args.pattern) !== undefined && { pattern: asString(args.pattern) }),
        ...(extractAcpFirstString(args, ['path', 'directory']) && {
          path: extractAcpFirstString(args, ['path', 'directory'])
        }),
        ...(asString(args.glob) !== undefined && { glob: asString(args.glob) }),
        ...(asString(args.output_mode) !== undefined && { outputMode: asString(args.output_mode) }),
        ...(asNumber(args.head_limit) !== undefined && { headLimit: asNumber(args.head_limit) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'FetchURL':
    case 'WebFetch':
      return {
        kind: 'web_fetch',
        ...common,
        ...(asString(args.url) !== undefined && { url: asString(args.url) }),
        ...(asString(args.prompt) !== undefined && { prompt: asString(args.prompt) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'SearchWeb':
    case 'WebSearch':
      return {
        kind: 'web_search',
        ...common,
        ...(asString(args.query) !== undefined && { query: asString(args.query) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'Agent':
    case 'Task':
    case 'Subagent':
    case 'AgentSwarm': {
      const sessionId = resolveAcpSubagentSessionId(tool, resolvedOutput)
      const subagentType = nonEmptyString(args.subagent_name ?? args.subagent_type ?? args.subagentType)
      const model = nonEmptyString(args.model)
      const runInBackground = asBoolean(args.run_in_background)
      return {
        kind: 'subagent',
        ...common,
        ...(nonEmptyString(args.description) && { description: nonEmptyString(args.description) }),
        ...(asString(args.prompt) !== undefined && { prompt: asString(args.prompt) }),
        ...(subagentType && { subagentType }),
        ...(model && { model }),
        ...(runInBackground !== undefined && { runInBackground }),
        ...(sessionId && { sessionId }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'TodoList':
    case 'SetTodoList':
    case 'TodoWrite':
      return {
        kind: 'todo_write',
        ...common,
        todos: normalizeAcpTodoItems(args.todos ?? args.items),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'AskUserQuestion': {
      const askUser = extractAcpAskUserQuestion(tool, output)
      if (!askUser) return undefined
      return {
        kind: 'ask_user_question',
        ...common,
        questions: askUser.questions,
        ...((askUser.outputAnswers ?? askUser.answers) ? { answers: askUser.outputAnswers ?? askUser.answers } : {})
      }
    }
    case 'ExitPlanMode':
      return {
        kind: 'exit_plan_mode',
        ...common,
        ...(asString(args.plan) !== undefined && { plan: asString(args.plan) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'Skill':
      return {
        kind: 'skill',
        ...common,
        ...(nonEmptyString(args.skill ?? args.name) && { name: nonEmptyString(args.skill ?? args.name) }),
        ...(asString(args.args) !== undefined && { args: asString(args.args) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'TaskList':
      return {
        kind: 'task_control',
        action: 'list',
        ...common,
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'TaskOutput':
      return {
        kind: 'task_control',
        action: 'output',
        ...common,
        ...(nonEmptyString(args.task_id ?? args.taskId) && { taskId: nonEmptyString(args.task_id ?? args.taskId) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'TaskStop':
      return {
        kind: 'task_control',
        action: 'stop',
        ...common,
        ...(nonEmptyString(args.task_id ?? args.taskId) && { taskId: nonEmptyString(args.task_id ?? args.taskId) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
  }
}
