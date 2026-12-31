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

export type QwenToolName =
  | 'read_file'
  | 'read_many_files'
  | 'write_file'
  | 'replace'
  | 'edit'
  | 'run_shell_command'
  | 'shell'
  | 'bash'
  | 'glob'
  | 'grep'
  | 'grep_search'
  | 'search_file_content'
  | 'list_directory'
  | 'web_search'
  | 'web_fetch'
  | 'todo_write'
  | 'task'
  | 'subagent'
  | 'agent'
  | 'ask_user_question'
  | 'exit_plan_mode'
  | 'skill'

const QWEN_TOOL_NAMES = new Set<string>([
  'read_file',
  'read_many_files',
  'write_file',
  'replace',
  'edit',
  'run_shell_command',
  'shell',
  'bash',
  'glob',
  'grep',
  'grep_search',
  'search_file_content',
  'list_directory',
  'web_search',
  'web_fetch',
  'todo_write',
  'task',
  'subagent',
  'agent',
  'ask_user_question',
  'exit_plan_mode',
  'skill'
] satisfies QwenToolName[])

function resolveQwenToolAndArgs(
  tool: AcpToolCallState
): { name: QwenToolName; args: Record<string, unknown> } | undefined {
  const raw = isPlainRecord(tool.rawInput) ? tool.rawInput : {}
  const metaName = nonEmptyString(tool._meta?.toolName)
  if (metaName && QWEN_TOOL_NAMES.has(metaName)) {
    const args = isPlainRecord(raw.arguments) ? raw.arguments : raw
    return { name: metaName as QwenToolName, args }
  }
  const resolvedName = resolveAcpToolName(tool)
  if (resolvedName === 'tool_call') {
    const delegatedName = nonEmptyString(raw.name)
    if (delegatedName && QWEN_TOOL_NAMES.has(delegatedName)) {
      return { name: delegatedName as QwenToolName, args: isPlainRecord(raw.arguments) ? raw.arguments : raw }
    }
    if (
      tool._meta?.subagentSessionReady === true ||
      (isPlainRecord(raw.arguments) && nonEmptyString(raw.arguments.prompt))
    ) {
      return { name: 'agent', args: isPlainRecord(raw.arguments) ? raw.arguments : raw }
    }
  }
  if (resolvedName && QWEN_TOOL_NAMES.has(resolvedName)) {
    return { name: resolvedName as QwenToolName, args: raw }
  }
  if (tool._meta?.subagentSessionReady === true) {
    return { name: 'agent', args: raw }
  }
  return undefined
}

export function projectQwenToolCall(tool: AcpToolCallState, output?: unknown): CanonicalToolCall | undefined {
  const resolved = resolveQwenToolAndArgs(tool)
  if (!resolved) return undefined
  const { name: typedName, args } = resolved
  const resolvedOutput = output ?? tool.rawOutput ?? tool.content
  const common = commonAcpToolFields(tool)
  const filePath = tool.locations?.[0]?.path ?? extractAcpFirstString(args, ['file_path', 'absolute_path', 'path'])

  switch (typedName) {
    case 'read_file':
      return {
        kind: 'read',
        ...common,
        ...(filePath && { filePath }),
        ...(asNumber(args.offset) !== undefined && { offset: asNumber(args.offset) }),
        ...(asNumber(args.limit) !== undefined && { limit: asNumber(args.limit) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'read_many_files':
      return {
        kind: 'generic',
        name: typedName,
        title: tool.title || 'Read files',
        category: 'file',
        ...(tool.status && { status: tool.status }),
        ...(tool.turnEnded !== undefined && { turnEnded: tool.turnEnded }),
        args,
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'write_file':
      return {
        kind: 'write',
        ...common,
        ...(filePath && { filePath }),
        ...(asString(args.content) !== undefined && { content: asString(args.content) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'replace':
    case 'edit': {
      const oldString = asString(args.old_string ?? args.oldString)
      const newString = asString(args.new_string ?? args.newString)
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
        ...(asBoolean(args.replace_all ?? args.replaceAll) !== undefined && {
          replaceAll: asBoolean(args.replace_all ?? args.replaceAll)
        }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'run_shell_command':
    case 'shell':
    case 'bash':
      return {
        kind: 'shell',
        ...common,
        ...(extractAcpFirstString(args, ['command', 'cmd']) && {
          command: extractAcpFirstString(args, ['command', 'cmd'])
        }),
        ...(extractAcpFirstString(args, ['directory', 'cwd']) && {
          cwd: extractAcpFirstString(args, ['directory', 'cwd'])
        }),
        ...(asString(args.description) !== undefined && { description: asString(args.description) }),
        ...resolveAcpShellFields(tool, output)
      }
    case 'glob':
      return {
        kind: 'glob',
        ...common,
        ...(asString(args.pattern) !== undefined && { pattern: asString(args.pattern) }),
        ...(extractAcpFirstString(args, ['path', 'directory']) && {
          path: extractAcpFirstString(args, ['path', 'directory'])
        }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'grep':
    case 'grep_search':
    case 'search_file_content':
      return {
        kind: 'grep',
        ...common,
        ...(asString(args.pattern ?? args.query) !== undefined && { pattern: asString(args.pattern ?? args.query) }),
        ...(extractAcpFirstString(args, ['path', 'directory']) && {
          path: extractAcpFirstString(args, ['path', 'directory'])
        }),
        ...(asString(args.include ?? args.glob) !== undefined && { glob: asString(args.include ?? args.glob) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'list_directory': {
      const dir = extractAcpFirstString(args, ['path', 'directory'])
      return {
        kind: 'generic',
        name: typedName,
        title: tool.title || dir || typedName,
        category: 'search',
        ...(tool.status && { status: tool.status }),
        ...(tool.turnEnded !== undefined && { turnEnded: tool.turnEnded }),
        ...(dir && { locations: [{ path: dir }] }),
        args,
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'web_search':
      return {
        kind: 'web_search',
        ...common,
        ...(asString(args.query) !== undefined && { query: asString(args.query) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'web_fetch':
      return {
        kind: 'web_fetch',
        ...common,
        ...(asString(args.url) !== undefined && { url: asString(args.url) }),
        ...(asString(args.prompt) !== undefined && { prompt: asString(args.prompt) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'todo_write':
      return {
        kind: 'todo_write',
        ...common,
        todos: normalizeAcpTodoItems(args.todos),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'task':
    case 'subagent':
    case 'agent': {
      const sessionId = resolveAcpSubagentSessionId(tool, resolvedOutput)
      const model = nonEmptyString(args.model)
      return {
        kind: 'subagent',
        ...common,
        ...(nonEmptyString(args.description) && { description: nonEmptyString(args.description) }),
        ...(asString(args.prompt) !== undefined && { prompt: asString(args.prompt) }),
        ...(nonEmptyString(args.subagent_type) && { subagentType: nonEmptyString(args.subagent_type) }),
        ...(model && { model }),
        ...(sessionId && { sessionId }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'ask_user_question': {
      const askUser = extractAcpAskUserQuestion(tool, output)
      if (!askUser) return undefined
      return {
        kind: 'ask_user_question',
        ...common,
        questions: askUser.questions,
        ...((askUser.outputAnswers ?? askUser.answers) ? { answers: askUser.outputAnswers ?? askUser.answers } : {})
      }
    }
    case 'exit_plan_mode':
      return {
        kind: 'exit_plan_mode',
        ...common,
        ...(asString(args.plan) !== undefined && { plan: asString(args.plan) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'skill':
      return {
        kind: 'skill',
        ...common,
        ...(nonEmptyString(args.skill ?? args.name) && { name: nonEmptyString(args.skill ?? args.name) }),
        ...(asString(args.args) !== undefined && { args: asString(args.args) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
  }
}
