import {
  type AcpToolCallState,
  asBoolean,
  asNumber,
  asString,
  type CanonicalToolCall,
  commonAcpToolFields,
  extractAcpFirstString,
  isPlainRecord,
  nonEmptyString,
  normalizeAcpTodoItems,
  projectAcpSameFileDiffFallback,
  resolveAcpShellFields,
  resolveAcpSubagentSessionId,
  resolveAcpToolName
} from '@cherrystudio/agent-runtime-acp/tools'

export type FactoryToolName =
  | 'Read'
  | 'Create'
  | 'Edit'
  | 'MultiEdit'
  | 'Execute'
  | 'Grep'
  | 'Glob'
  | 'LS'
  | 'WebSearch'
  | 'FetchUrl'
  | 'TodoWrite'
  | 'Task'

const FACTORY_TOOL_NAMES = new Set<string>([
  'Read',
  'Create',
  'Edit',
  'MultiEdit',
  'Execute',
  'Grep',
  'Glob',
  'LS',
  'WebSearch',
  'FetchUrl',
  'TodoWrite',
  'Task'
] satisfies FactoryToolName[])

export function projectFactoryToolCall(tool: AcpToolCallState, output?: unknown): CanonicalToolCall | undefined {
  const name = resolveAcpToolName(tool)
  if (!name || !FACTORY_TOOL_NAMES.has(name)) return undefined
  const typedName = name as FactoryToolName
  const args = isPlainRecord(tool.rawInput) ? tool.rawInput : {}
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
    case 'Create':
      return {
        kind: 'write',
        ...common,
        ...(filePath && { filePath }),
        ...(asString(args.content) !== undefined && { content: asString(args.content) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'Edit': {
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
        ...(asBoolean(args.change_all ?? args.replace_all) !== undefined && {
          replaceAll: asBoolean(args.change_all ?? args.replace_all)
        }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'MultiEdit': {
      const edits = Array.isArray(args.edits)
        ? args.edits.flatMap((entry) => {
            if (!isPlainRecord(entry)) return []
            const oldString = asString(entry.old_str ?? entry.old_string)
            const newString = asString(entry.new_str ?? entry.new_string)
            if (oldString === undefined || newString === undefined) return []
            return [
              {
                oldString,
                newString,
                ...(typeof (entry.change_all ?? entry.replace_all) === 'boolean' && {
                  replaceAll: (entry.change_all ?? entry.replace_all) as boolean
                })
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
    case 'Execute':
      return {
        kind: 'shell',
        ...common,
        ...(extractAcpFirstString(args, ['command', 'cmd']) && {
          command: extractAcpFirstString(args, ['command', 'cmd'])
        }),
        ...(asString(args.cwd) !== undefined && { cwd: asString(args.cwd) }),
        ...(asNumber(args.timeout) !== undefined && { timeout: asNumber(args.timeout) }),
        ...resolveAcpShellFields(tool, output)
      }
    case 'Grep':
      return {
        kind: 'grep',
        ...common,
        ...(asString(args.pattern) !== undefined && { pattern: asString(args.pattern) }),
        ...(asString(args.path) !== undefined && { path: asString(args.path) }),
        ...(asString(args.glob_pattern ?? args.glob) !== undefined && {
          glob: asString(args.glob_pattern ?? args.glob)
        }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'Glob':
      return {
        kind: 'glob',
        ...common,
        ...(Array.isArray(args.patterns)
          ? nonEmptyString(args.patterns[0]) && { pattern: nonEmptyString(args.patterns[0]) }
          : asString(args.pattern) !== undefined && { pattern: asString(args.pattern) }),
        ...(asString(args.folder ?? args.path) !== undefined && { path: asString(args.folder ?? args.path) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'LS': {
      const dir = extractAcpFirstString(args, ['directory_path', 'path'])
      return {
        kind: 'generic',
        name,
        title: tool.title || dir || name,
        category: 'search',
        ...(tool.status && { status: tool.status }),
        ...(tool.turnEnded !== undefined && { turnEnded: tool.turnEnded }),
        ...(dir && { locations: [{ path: dir }] }),
        args,
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'WebSearch':
      return {
        kind: 'web_search',
        ...common,
        ...(asString(args.query) !== undefined && { query: asString(args.query) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'FetchUrl':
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
    case 'Task': {
      const sessionId = resolveAcpSubagentSessionId(tool, resolvedOutput)
      return {
        kind: 'subagent',
        ...common,
        ...(nonEmptyString(args.description) && { description: nonEmptyString(args.description) }),
        ...(asString(args.prompt) !== undefined && { prompt: asString(args.prompt) }),
        ...(nonEmptyString(args.subagent_type) && { subagentType: nonEmptyString(args.subagent_type) }),
        ...(nonEmptyString(args.model) && { model: nonEmptyString(args.model) }),
        ...(sessionId && { sessionId }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
  }
}
