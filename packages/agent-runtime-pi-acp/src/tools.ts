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

export type PiAcpToolName =
  | 'read'
  | 'write'
  | 'edit'
  | 'bash'
  | 'grep'
  | 'find'
  | 'ls'
  | 'subagent'
  | 'subagent_fork'
  | 'todo_write'
  | 'task_create'
  | 'task_update'
  | 'task_list'

const PI_ACP_TOOL_NAMES = new Set<string>([
  'read',
  'write',
  'edit',
  'bash',
  'grep',
  'find',
  'ls',
  'subagent',
  'subagent_fork',
  'todo_write',
  'task_create',
  'task_update',
  'task_list'
] satisfies PiAcpToolName[])

export function projectPiAcpToolCall(tool: AcpToolCallState, output?: unknown): CanonicalToolCall | undefined {
  const name = resolveAcpToolName(tool)
  if (!name || !PI_ACP_TOOL_NAMES.has(name)) return undefined
  const typedName = name as PiAcpToolName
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
    case 'write': {
      // Pi reports an absolute location but keeps the original argument path in the diff.
      const diffs = tool.content?.filter((block) => block.type === 'diff')
      const diff =
        diffs?.length === 1 && (diffs[0].path === filePath || diffs[0].path === args.path) ? diffs[0] : undefined
      const content = diff?.newText ?? asString(args.content)
      return {
        kind: 'write',
        ...common,
        ...(filePath && { filePath }),
        ...(content !== undefined && { content }),
        ...(diff?.oldText === null && { created: true }),
        ...(typeof diff?.oldText === 'string' && { hunks: [{ oldString: diff.oldText, newString: diff.newText }] }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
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
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'bash':
      return {
        kind: 'shell',
        ...common,
        ...(asString(args.command) !== undefined && { command: asString(args.command) }),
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
    case 'subagent':
    case 'subagent_fork': {
      const details =
        isPlainRecord(resolvedOutput) && isPlainRecord(resolvedOutput.details) ? resolvedOutput.details : undefined
      const sessionId = resolveAcpSubagentSessionId(tool, resolvedOutput) ?? nonEmptyString(details?.sessionId)
      const description = nonEmptyString(args.description ?? args.title)
      const prompt = asString(args.prompt ?? args.task)
      const subagentType = nonEmptyString(args.subagent_type ?? args.role)
      const model = nonEmptyString(args.model)
      const runInBackground = asBoolean(args.background)
      return {
        kind: 'subagent',
        ...common,
        ...(description && { description }),
        ...(prompt !== undefined && { prompt }),
        ...(subagentType && { subagentType }),
        ...(model && { model }),
        ...(runInBackground !== undefined && { runInBackground }),
        ...(sessionId && { sessionId }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'todo_write':
      return {
        kind: 'todo_write',
        ...common,
        todos: normalizeAcpTodoItems(args.todos),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'task_create':
      return {
        kind: 'task_control',
        action: 'create',
        ...common,
        ...(nonEmptyString(args.subject) && { subject: nonEmptyString(args.subject) }),
        ...(asString(args.description) !== undefined && { description: asString(args.description) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'task_update':
      return {
        kind: 'task_control',
        action: 'update',
        ...common,
        ...(nonEmptyString(args.taskId ?? args.id) && { taskId: nonEmptyString(args.taskId ?? args.id) }),
        ...(nonEmptyString(args.status) && { statusValue: nonEmptyString(args.status) }),
        ...(nonEmptyString(args.subject) && { subject: nonEmptyString(args.subject) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'task_list':
      return {
        kind: 'task_control',
        action: 'list',
        ...common,
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
  }
}
