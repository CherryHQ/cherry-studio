import {
  type AcpToolCallState,
  asBoolean,
  asNumber,
  asString,
  type CanonicalToolCall,
  commonAcpToolFields,
  acpResultRecord,
  extractAcpFirstString,
  isPlainRecord,
  nonEmptyString,
  normalizeAcpTodoItems,
  projectAcpSameFileDiffFallback,
  resolveAcpShellFields,
  resolveAcpSubagentSessionId,
  resolveAcpToolName
} from '@cherrystudio/agent-runtime-acp/tools'

export type AmpToolName =
  | 'Read'
  | 'read_file'
  | 'create_file'
  | 'edit_file'
  | 'Bash'
  | 'Grep'
  | 'glob'
  | 'web_search'
  | 'read_web_page'
  | 'todo_write'
  | 'Task'
  | 'oracle'
  | 'librarian'

const AMP_TOOL_NAMES = new Set<string>([
  'Read',
  'read_file',
  'create_file',
  'edit_file',
  'Bash',
  'Grep',
  'glob',
  'web_search',
  'read_web_page',
  'todo_write',
  'Task',
  'oracle',
  'librarian'
] satisfies AmpToolName[])

export function projectAmpToolCall(tool: AcpToolCallState, output?: unknown): CanonicalToolCall | undefined {
  const name = resolveAcpToolName(tool)
  if (!name || !AMP_TOOL_NAMES.has(name)) return undefined
  const typedName = name as AmpToolName
  const args = isPlainRecord(tool.rawInput) ? tool.rawInput : {}
  const resolvedOutput = output ?? tool.rawOutput ?? tool.content
  const common = commonAcpToolFields(tool)
  const filePath = tool.locations?.[0]?.path ?? extractAcpFirstString(args, ['path', 'file_path'])

  switch (typedName) {
    case 'Read':
    case 'read_file': {
      const readRange = Array.isArray(args.read_range) ? args.read_range : undefined
      const startLine = asNumber(args.offset ?? readRange?.[0])
      const endLine = asNumber(readRange?.[1])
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
    case 'create_file':
      return {
        kind: 'write',
        ...common,
        ...(filePath && { filePath }),
        ...(asString(args.content) !== undefined && { content: asString(args.content) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'edit_file': {
      const oldString = asString(args.old_str ?? args.old_string)
      const newString = asString(args.new_str ?? args.new_string)
      if (oldString === undefined && newString === undefined) {
        const acpFallback = projectAcpSameFileDiffFallback(tool, common, filePath, resolvedOutput)
        if (acpFallback) return acpFallback
      }
      const range = acpResultRecord(tool.rawOutput)?.lineRange
      const start =
        tool.status === 'completed' &&
        !args.replace_all &&
        Array.isArray(range) &&
        range.length === 2 &&
        Number.isSafeInteger(range[0]) &&
        range[0] > 0 &&
        newString &&
        range[1] === range[0] + newString.split(/\r?\n/).length - 1
          ? range[0]
          : undefined
      return {
        kind: 'edit',
        ...(start && { newStartLine: start }),
        ...common,
        ...(filePath && { filePath }),
        ...(oldString !== undefined && { oldString }),
        ...(newString !== undefined && { newString }),
        ...(asBoolean(args.replace_all) !== undefined && { replaceAll: asBoolean(args.replace_all) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'Bash':
      return {
        kind: 'shell',
        ...common,
        ...(extractAcpFirstString(args, ['cmd', 'command']) && {
          command: extractAcpFirstString(args, ['cmd', 'command'])
        }),
        ...(asString(args.cwd) !== undefined && { cwd: asString(args.cwd) }),
        ...resolveAcpShellFields(tool, output)
      }
    case 'Grep':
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
        ...(asString(args.filePattern ?? args.pattern) !== undefined && {
          pattern: asString(args.filePattern ?? args.pattern)
        }),
        ...(asString(args.path) !== undefined && { path: asString(args.path) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'web_search':
      return {
        kind: 'web_search',
        ...common,
        ...(asString(args.objective ?? args.query) !== undefined && {
          query: asString(args.objective ?? args.query)
        }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'read_web_page':
      return {
        kind: 'web_fetch',
        ...common,
        ...(asString(args.url) !== undefined && { url: asString(args.url) }),
        ...(asString(args.prompt ?? args.objective) !== undefined && {
          prompt: asString(args.prompt ?? args.objective)
        }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'todo_write':
      return {
        kind: 'todo_write',
        ...common,
        todos: normalizeAcpTodoItems(args.todos),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'Task':
    case 'oracle':
    case 'librarian': {
      const sessionId = resolveAcpSubagentSessionId(tool, resolvedOutput)
      const prompt = asString(args.prompt ?? args.task ?? args.query)
      const description = nonEmptyString(args.description ?? args.task)
      const subagentType =
        typedName === 'oracle' || typedName === 'librarian' ? typedName : nonEmptyString(args.subagent_type)
      return {
        kind: 'subagent',
        ...common,
        ...(description && { description }),
        ...(prompt !== undefined && { prompt }),
        ...(subagentType && { subagentType }),
        ...(sessionId && { sessionId }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
  }
}
