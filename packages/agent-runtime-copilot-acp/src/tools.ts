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

export type CopilotToolName =
  | 'view'
  | 'read_file'
  | 'create'
  | 'write_file'
  | 'edit'
  | 'edit_file'
  | 'bash'
  | 'powershell'
  | 'grep'
  | 'glob'
  | 'web_fetch'
  | 'web_search'
  | 'ask_user'
  | 'update_todo'
  | 'task'
  | 'agent'

const COPILOT_TOOL_NAMES = new Set<string>([
  'view',
  'read_file',
  'create',
  'write_file',
  'edit',
  'edit_file',
  'bash',
  'powershell',
  'grep',
  'glob',
  'web_fetch',
  'web_search',
  'ask_user',
  'update_todo',
  'task',
  'agent'
] satisfies CopilotToolName[])

export function projectCopilotToolCall(tool: AcpToolCallState, output?: unknown): CanonicalToolCall | undefined {
  const name = resolveAcpToolName(tool)
  if (!name || !COPILOT_TOOL_NAMES.has(name)) return undefined
  const typedName = name as CopilotToolName
  const args = isPlainRecord(tool.rawInput) ? tool.rawInput : {}
  const resolvedOutput = output ?? tool.rawOutput ?? tool.content
  const common = commonAcpToolFields(tool)
  const filePath = tool.locations?.[0]?.path ?? extractAcpFirstString(args, ['path', 'file_path'])

  switch (typedName) {
    case 'view':
    case 'read_file': {
      const viewRange = Array.isArray(args.view_range) ? args.view_range : undefined
      const startLine = asNumber(args.offset ?? viewRange?.[0])
      const endLine = asNumber(viewRange?.[1])
      const limit =
        startLine !== undefined && endLine !== undefined && endLine >= startLine
          ? endLine - startLine + 1
          : asNumber(args.limit)
      return {
        kind: 'read',
        ...common,
        ...(filePath && { filePath }),
        ...(startLine !== undefined && { offset: startLine }),
        ...(limit !== undefined && { limit }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'create':
    case 'write_file':
      return {
        kind: 'write',
        ...common,
        ...(filePath && { filePath }),
        ...(asString(args.file_text ?? args.content) !== undefined && {
          content: asString(args.file_text ?? args.content)
        }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'edit':
    case 'edit_file': {
      const oldString = asString(args.old_str ?? args.old_string)
      const newString = asString(args.new_str ?? args.new_string)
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
    case 'bash':
    case 'powershell':
      return {
        kind: 'shell',
        ...common,
        ...(extractAcpFirstString(args, ['command', 'cmd']) && {
          command: extractAcpFirstString(args, ['command', 'cmd'])
        }),
        ...(asString(args.cwd) !== undefined && { cwd: asString(args.cwd) }),
        ...(asNumber(args.timeout ?? args.initial_wait) !== undefined && {
          timeout: asNumber(args.timeout ?? args.initial_wait)
        }),
        ...resolveAcpShellFields(tool, output)
      }
    case 'grep':
      return {
        kind: 'grep',
        ...common,
        ...(asString(args.pattern) !== undefined && { pattern: asString(args.pattern) }),
        ...(asString(args.path) !== undefined && { path: asString(args.path) }),
        ...(asString(args.glob) !== undefined && { glob: asString(args.glob) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'glob':
      return {
        kind: 'glob',
        ...common,
        ...(asString(args.pattern) !== undefined && { pattern: asString(args.pattern) }),
        ...(asString(args.path) !== undefined && { path: asString(args.path) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'web_fetch':
      return {
        kind: 'web_fetch',
        ...common,
        ...(asString(args.url) !== undefined && { url: asString(args.url) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'web_search':
      return {
        kind: 'web_search',
        ...common,
        ...(asString(args.query) !== undefined && { query: asString(args.query) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'ask_user': {
      const askUser = extractAcpAskUserQuestion(tool, output)
      if (!askUser) return undefined
      return {
        kind: 'ask_user_question',
        ...common,
        questions: askUser.questions,
        ...((askUser.outputAnswers ?? askUser.answers) ? { answers: askUser.outputAnswers ?? askUser.answers } : {})
      }
    }
    case 'update_todo':
      return {
        kind: 'todo_write',
        ...common,
        todos: normalizeAcpTodoItems(args.todos),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'task':
    case 'agent': {
      const sessionId = resolveAcpSubagentSessionId(tool, resolvedOutput)
      return {
        kind: 'subagent',
        ...common,
        ...(nonEmptyString(args.description) && { description: nonEmptyString(args.description) }),
        ...(asString(args.prompt) !== undefined && { prompt: asString(args.prompt) }),
        ...(nonEmptyString(args.agent_type ?? args.subagent_type) && {
          subagentType: nonEmptyString(args.agent_type ?? args.subagent_type)
        }),
        ...(nonEmptyString(args.model) && { model: nonEmptyString(args.model) }),
        ...(sessionId && { sessionId }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
  }
}
