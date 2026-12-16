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
  projectAcpSameFileDiffFallback,
  resolveAcpShellFields,
  resolveAcpSubagentSessionId,
  resolveAcpToolName
} from '@cherrystudio/agent-runtime-acp/tools'

export type KiroToolName =
  | 'fs_read'
  | 'fs_write'
  | 'execute_bash'
  | 'grep'
  | 'glob'
  | 'web_search'
  | 'web_fetch'
  | 'use_subagent'
  | 'subagent'
  | 'task'

const KIRO_TOOL_NAMES = new Set<string>([
  'fs_read',
  'fs_write',
  'execute_bash',
  'grep',
  'glob',
  'web_search',
  'web_fetch',
  'use_subagent',
  'subagent',
  'task'
] satisfies KiroToolName[])

export function projectKiroToolCall(tool: AcpToolCallState, output?: unknown): CanonicalToolCall | undefined {
  const name = resolveAcpToolName(tool)
  if (!name || !KIRO_TOOL_NAMES.has(name)) return undefined
  const typedName = name as KiroToolName
  const args = isPlainRecord(tool.rawInput) ? tool.rawInput : {}
  const resolvedOutput = output ?? tool.rawOutput ?? tool.content
  const common = commonAcpToolFields(tool)
  const filePath = tool.locations?.[0]?.path ?? extractAcpFirstString(args, ['path', 'file_path'])

  switch (typedName) {
    case 'fs_read':
      return {
        kind: 'read',
        ...common,
        ...(filePath && { filePath }),
        ...(asNumber(args.offset ?? args.start_line) !== undefined && {
          offset: asNumber(args.offset ?? args.start_line)
        }),
        ...(asNumber(args.limit) !== undefined && { limit: asNumber(args.limit) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'fs_write': {
      const oldText = asString(args.old_str ?? args.old_string)
      const newText = asString(args.new_str ?? args.new_string)
      const fileContent = asString(args.file_text ?? args.content)
      if (oldText !== undefined && (newText !== undefined || fileContent !== undefined)) {
        return {
          kind: 'edit',
          ...common,
          ...(filePath && { filePath }),
          oldString: oldText,
          newString: newText ?? fileContent ?? '',
          ...(resolvedOutput !== undefined && { output: resolvedOutput })
        }
      }
      if (fileContent !== undefined || newText !== undefined) {
        return {
          kind: 'write',
          ...common,
          ...(filePath && { filePath }),
          content: fileContent ?? newText ?? '',
          ...(resolvedOutput !== undefined && { output: resolvedOutput })
        }
      }
      const acpFallback = projectAcpSameFileDiffFallback(tool, common, filePath, resolvedOutput)
      if (acpFallback) return acpFallback
      return {
        kind: 'write',
        ...common,
        ...(filePath && { filePath }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'execute_bash':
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
    case 'use_subagent':
    case 'subagent':
    case 'task': {
      const sessionId = resolveAcpSubagentSessionId(tool, resolvedOutput)
      return {
        kind: 'subagent',
        ...common,
        ...(nonEmptyString(args.description ?? args.title) && {
          description: nonEmptyString(args.description ?? args.title)
        }),
        ...(asString(args.query ?? args.prompt ?? args.task) !== undefined && {
          prompt: asString(args.query ?? args.prompt ?? args.task)
        }),
        ...(nonEmptyString(args.agent_name ?? args.subagent_type) && {
          subagentType: nonEmptyString(args.agent_name ?? args.subagent_type)
        }),
        ...(nonEmptyString(args.model) && { model: nonEmptyString(args.model) }),
        ...(asBoolean(args.run_in_background) !== undefined && { runInBackground: asBoolean(args.run_in_background) }),
        ...(sessionId && { sessionId }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
  }
}
