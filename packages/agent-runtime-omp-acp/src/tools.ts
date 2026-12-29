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

export type OmpToolName =
  | 'read'
  | 'write'
  | 'edit'
  | 'bash'
  | 'grep'
  | 'find'
  | 'ls'
  | 'web_search'
  | 'web_fetch'
  | 'todo_write'
  | 'task'
  | 'subagent'

const OMP_TOOL_NAMES = new Set<string>([
  'read',
  'write',
  'edit',
  'bash',
  'grep',
  'find',
  'ls',
  'web_search',
  'web_fetch',
  'todo_write',
  'task',
  'subagent'
] satisfies OmpToolName[])

export function projectOmpToolCall(tool: AcpToolCallState, output?: unknown): CanonicalToolCall | undefined {
  const name = resolveAcpToolName(tool)
  if (!name || !OMP_TOOL_NAMES.has(name)) return undefined
  const typedName = name as OmpToolName
  const args = isPlainRecord(tool.rawInput) ? tool.rawInput : {}
  const resolvedOutput = output ?? tool.rawOutput ?? tool.content
  const common = commonAcpToolFields(tool)
  const filePath = tool.locations?.[0]?.path ?? extractAcpFirstString(args, ['path', 'file_path'])

  switch (typedName) {
    case 'read':
      return {
        kind: 'read',
        ...common,
        ...(filePath && { filePath }),
        ...(asNumber(args.offset) !== undefined && { offset: asNumber(args.offset) }),
        ...(asNumber(args.limit) !== undefined && { limit: asNumber(args.limit) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'write':
      return {
        kind: 'write',
        ...common,
        ...(filePath && { filePath }),
        ...(asString(args.content) !== undefined && { content: asString(args.content) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'edit': {
      if (Array.isArray(args.edits)) {
        const edits = args.edits.flatMap((entry) => {
          if (!isPlainRecord(entry)) return []
          const oldString = asString(entry.oldText ?? entry.old_string)
          const newString = asString(entry.newText ?? entry.new_string)
          if (oldString === undefined || newString === undefined) return []
          return [{ oldString, newString }]
        })
        return {
          kind: 'multi_edit',
          ...common,
          ...(filePath && { filePath }),
          edits,
          ...(resolvedOutput !== undefined && { output: resolvedOutput })
        }
      }
      const oldString = asString(args.oldText ?? args.old_string)
      const newString = asString(args.newText ?? args.new_string)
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
    case 'bash':
      return {
        kind: 'shell',
        ...common,
        ...(asString(args.command) !== undefined && { command: asString(args.command) }),
        ...(asString(args.cwd) !== undefined && { cwd: asString(args.cwd) }),
        ...(asNumber(args.timeout) !== undefined && { timeout: asNumber(args.timeout) }),
        ...resolveAcpShellFields(tool, output)
      }
    case 'grep':
      return {
        kind: 'grep',
        ...common,
        ...(asString(args.pattern) !== undefined && { pattern: asString(args.pattern) }),
        ...(asString(args.path) !== undefined && { path: asString(args.path) }),
        ...(asString(args.glob) !== undefined && { glob: asString(args.glob) }),
        ...(asNumber(args.limit) !== undefined && { headLimit: asNumber(args.limit) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'find':
      return {
        kind: 'glob',
        ...common,
        ...(asString(args.pattern) !== undefined && { pattern: asString(args.pattern) }),
        ...(asString(args.path) !== undefined && { path: asString(args.path) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'ls':
      return {
        kind: 'generic',
        name,
        title: tool.title || filePath || name,
        category: 'search',
        ...(tool.status && { status: tool.status }),
        ...(tool.turnEnded !== undefined && { turnEnded: tool.turnEnded }),
        ...(filePath && { locations: [{ path: filePath }] }),
        args,
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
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
    case 'subagent': {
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
  }
}
