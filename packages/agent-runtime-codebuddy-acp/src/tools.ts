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
  nonEmptyString,
  normalizeAcpTodoItems,
  projectAcpSameFileDiffFallback,
  resolveAcpShellFields,
  resolveAcpSubagentSessionId,
  resolveAcpToolName
} from '@cherrystudio/agent-runtime-acp/tools'

export type CodeBuddyToolName =
  | 'Read'
  | 'Write'
  | 'Edit'
  | 'MultiEdit'
  | 'Bash'
  | 'Glob'
  | 'Grep'
  | 'WebSearch'
  | 'WebFetch'
  | 'TodoWrite'
  | 'TaskCreate'
  | 'TaskUpdate'
  | 'TaskList'
  | 'TaskGet'
  | 'Task'
  | 'Agent'
  | 'AskUserQuestion'
  | 'ExitPlanMode'
  | 'Skill'

const CODEBUDDY_TOOL_NAMES = new Set<string>([
  'Read',
  'Write',
  'Edit',
  'MultiEdit',
  'Bash',
  'Glob',
  'Grep',
  'WebSearch',
  'WebFetch',
  'TodoWrite',
  'TaskCreate',
  'TaskUpdate',
  'TaskList',
  'TaskGet',
  'Task',
  'Agent',
  'AskUserQuestion',
  'ExitPlanMode',
  'Skill'
] satisfies CodeBuddyToolName[])

function unwrapCodeBuddyTool(
  tool: AcpToolCallState
): { name: CodeBuddyToolName; args: Record<string, unknown> } | undefined {
  const raw = isPlainRecord(tool.rawInput) ? tool.rawInput : {}
  const resolvedName = resolveAcpToolName(tool)
  if (resolvedName === 'DeferExecuteTool') {
    const deferred = nonEmptyString(raw.toolName)
    if (deferred && CODEBUDDY_TOOL_NAMES.has(deferred)) {
      return { name: deferred as CodeBuddyToolName, args: isPlainRecord(raw.input) ? raw.input : raw }
    }
    return undefined
  }
  if (resolvedName && CODEBUDDY_TOOL_NAMES.has(resolvedName)) {
    return { name: resolvedName as CodeBuddyToolName, args: raw }
  }
  return undefined
}

export function projectCodeBuddyToolCall(tool: AcpToolCallState, output?: unknown): CanonicalToolCall | undefined {
  const resolved = unwrapCodeBuddyTool(tool)
  if (!resolved) return undefined
  const { name: typedName, args } = resolved
  const resolvedOutput = output ?? tool.rawOutput ?? tool.content
  const common = commonAcpToolFields(tool)
  const filePath = tool.locations?.[0]?.path ?? extractAcpFirstString(args, ['file_path', 'path'])

  switch (typedName) {
    case 'Read':
      return {
        kind: 'read',
        ...common,
        ...(filePath && { filePath }),
        ...(asNumber(args.offset) !== undefined && { offset: asNumber(args.offset) }),
        ...(asNumber(args.limit) !== undefined && { limit: asNumber(args.limit) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'Write':
      return {
        kind: 'write',
        ...common,
        ...(filePath && { filePath }),
        ...(asString(args.content) !== undefined && { content: asString(args.content) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'Edit': {
      const oldString = asString(args.old_string)
      const newString = asString(args.new_string)
      if (oldString === undefined && newString === undefined) {
        const acpFallback = projectAcpSameFileDiffFallback(tool, common, filePath, resolvedOutput)
        if (acpFallback) return acpFallback
      }
      return {
        kind: 'edit',
        ...common,
        ...(filePath && { filePath }),
        ...(oldString !== undefined && { oldString }),
        ...(newString !== undefined && { newString }),
        ...(asBoolean(args.replace_all) !== undefined && { replaceAll: asBoolean(args.replace_all) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'MultiEdit': {
      const edits = Array.isArray(args.edits)
        ? args.edits.flatMap((entry) => {
            if (!isPlainRecord(entry)) return []
            const oldString = asString(entry.old_string)
            const newString = asString(entry.new_string)
            if (oldString === undefined || newString === undefined) return []
            return [
              {
                oldString,
                newString,
                ...(typeof entry.replace_all === 'boolean' && { replaceAll: entry.replace_all })
              }
            ]
          })
        : []
      return {
        kind: 'multi_edit',
        ...common,
        ...(filePath && { filePath }),
        edits,
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'Bash':
      return {
        kind: 'shell',
        ...common,
        ...(asString(args.command) !== undefined && { command: asString(args.command) }),
        ...(asString(args.description) !== undefined && { description: asString(args.description) }),
        ...(asNumber(args.timeout) !== undefined && { timeout: asNumber(args.timeout) }),
        ...resolveAcpShellFields(tool, output)
      }
    case 'Glob':
      return {
        kind: 'glob',
        ...common,
        ...(asString(args.pattern) !== undefined && { pattern: asString(args.pattern) }),
        ...(asString(args.path) !== undefined && { path: asString(args.path) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'Grep':
      return {
        kind: 'grep',
        ...common,
        ...(asString(args.pattern) !== undefined && { pattern: asString(args.pattern) }),
        ...(asString(args.path) !== undefined && { path: asString(args.path) }),
        ...(asString(args.glob) !== undefined && { glob: asString(args.glob) }),
        ...(asString(args.output_mode) !== undefined && { outputMode: asString(args.output_mode) }),
        ...(asNumber(args.head_limit) !== undefined && { headLimit: asNumber(args.head_limit) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'WebSearch':
      return {
        kind: 'web_search',
        ...common,
        ...(asString(args.query) !== undefined && { query: asString(args.query) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'WebFetch':
      return {
        kind: 'web_fetch',
        ...common,
        ...(asString(args.url) !== undefined && { url: asString(args.url) }),
        ...(asString(args.prompt) !== undefined && { prompt: asString(args.prompt) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'TodoWrite':
      return {
        kind: 'todo_write',
        ...common,
        todos: normalizeAcpTodoItems(args.todos),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'TaskCreate':
    case 'TaskUpdate':
    case 'TaskList':
    case 'TaskGet': {
      const actionMap = {
        TaskCreate: 'create',
        TaskUpdate: 'update',
        TaskList: 'list',
        TaskGet: 'get'
      } as const
      const taskId = nonEmptyString(args.taskId ?? args.task_id ?? args.id)
      const subject = nonEmptyString(args.subject)
      const description = nonEmptyString(args.description)
      const statusValue = nonEmptyString(args.status)
      return {
        kind: 'task_control',
        action: actionMap[typedName],
        ...common,
        ...(taskId && { taskId }),
        ...(subject && { subject }),
        ...(description && { description }),
        ...(statusValue && { statusValue }),
        ...(Object.keys(args).length > 0 && { rawInput: args }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'Task':
    case 'Agent': {
      const sessionId = resolveAcpSubagentSessionId(tool, resolvedOutput)
      return {
        kind: 'subagent',
        ...common,
        ...(nonEmptyString(args.description) && { description: nonEmptyString(args.description) }),
        ...(asString(args.prompt) !== undefined && { prompt: asString(args.prompt) }),
        ...(nonEmptyString(args.subagent_type) && { subagentType: nonEmptyString(args.subagent_type) }),
        ...(nonEmptyString(args.model) && { model: nonEmptyString(args.model) }),
        ...(asBoolean(args.run_in_background) !== undefined && { runInBackground: asBoolean(args.run_in_background) }),
        ...(sessionId && { sessionId }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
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
  }
}
