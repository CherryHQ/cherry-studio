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
  resolveAcpToolName,
  parseAcpUnifiedDiff,
  projectAcpV4APatch
} from '@cherrystudio/agent-runtime-acp/tools'

export type HermesToolName =
  | 'read_file'
  | 'write_file'
  | 'patch'
  | 'search_files'
  | 'terminal'
  | 'process'
  | 'execute_code'
  | 'web_search'
  | 'web_extract'
  | 'todo'
  | 'delegate_task'
  | 'skill_view'
  | 'skills_list'
  | 'skill_manage'
  | 'clarify'

const HERMES_TOOL_NAMES = new Set<string>([
  'read_file',
  'write_file',
  'patch',
  'search_files',
  'terminal',
  'process',
  'execute_code',
  'web_search',
  'web_extract',
  'todo',
  'delegate_task',
  'skill_view',
  'skills_list',
  'skill_manage',
  'clarify'
] satisfies HermesToolName[])

export function projectHermesToolCall(tool: AcpToolCallState, output?: unknown): CanonicalToolCall | undefined {
  const name = resolveAcpToolName(tool)
  if (!name || !HERMES_TOOL_NAMES.has(name)) return undefined
  const typedName = name as HermesToolName
  const args = isPlainRecord(tool.rawInput) ? tool.rawInput : {}
  const resolvedOutput = output ?? tool.rawOutput ?? tool.content
  const common = commonAcpToolFields(tool)
  const filePath = tool.locations?.[0]?.path ?? extractAcpFirstString(args, ['path', 'file_path'])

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
    case 'write_file':
      return {
        kind: 'write',
        ...common,
        ...(filePath && { filePath }),
        ...(asString(args.content) !== undefined && { content: asString(args.content) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'patch': {
      const explicitOld = asString(args.old_string ?? args.oldText)
      const explicitNew = asString(args.new_string ?? args.newText)
      const replaceAll = asBoolean(args.replace_all)
      if (explicitOld !== undefined || explicitNew !== undefined) {
        return {
          kind: 'edit',
          ...common,
          ...(filePath && { filePath }),
          ...(explicitOld !== undefined && { oldString: explicitOld }),
          ...(explicitNew !== undefined && { newString: explicitNew }),
          ...(replaceAll !== undefined && { replaceAll }),
          ...(resolvedOutput !== undefined && { output: resolvedOutput })
        }
      }
      const rawPatch = asString(args.patch)
      if (rawPatch !== undefined) {
        const v4a = projectAcpV4APatch(rawPatch, tool, common, filePath, args, resolvedOutput)
        if (v4a) return v4a
        const unified = parseAcpUnifiedDiff(rawPatch)
        if (unified && unified.length > 1) {
          return {
            kind: 'multi_edit',
            ...common,
            ...(filePath && { filePath }),
            edits: unified,
            ...(resolvedOutput !== undefined && { output: resolvedOutput })
          }
        }
        if (unified && unified.length === 1) {
          const only = unified[0]
          return {
            kind: 'edit',
            ...common,
            ...(filePath && { filePath }),
            oldString: only.oldString,
            newString: only.newString,
            ...(only.oldStartLine !== undefined && { oldStartLine: only.oldStartLine }),
            ...(only.newStartLine !== undefined && { newStartLine: only.newStartLine }),
            ...(resolvedOutput !== undefined && { output: resolvedOutput })
          }
        }
      }
      const acpFallback = projectAcpSameFileDiffFallback(tool, common, filePath, resolvedOutput)
      if (acpFallback) return acpFallback
      return {
        kind: 'edit',
        ...common,
        ...(filePath && { filePath }),
        ...(rawPatch !== undefined && { newString: rawPatch }),
        ...(replaceAll !== undefined && { replaceAll }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'search_files': {
      const target = nonEmptyString(args.target)
      if (target === 'files') {
        return {
          kind: 'glob',
          ...common,
          ...(asString(args.pattern) !== undefined && { pattern: asString(args.pattern) }),
          ...(asString(args.path) !== undefined && { path: asString(args.path) }),
          ...(resolvedOutput !== undefined && { output: resolvedOutput })
        }
      }
      return {
        kind: 'grep',
        ...common,
        ...(asString(args.pattern ?? args.query) !== undefined && { pattern: asString(args.pattern ?? args.query) }),
        ...(asString(args.path) !== undefined && { path: asString(args.path) }),
        ...(asString(args.file_glob) !== undefined && { glob: asString(args.file_glob) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'terminal':
    case 'process':
    case 'execute_code':
      return {
        kind: 'shell',
        ...common,
        ...(extractAcpFirstString(args, ['command', 'code', 'cmd']) && {
          command: extractAcpFirstString(args, ['command', 'code', 'cmd'])
        }),
        ...(asString(args.workdir ?? args.cwd) !== undefined && { cwd: asString(args.workdir ?? args.cwd) }),
        ...(asNumber(args.timeout) !== undefined && { timeout: asNumber(args.timeout) }),
        ...resolveAcpShellFields(tool, output)
      }
    case 'web_search':
      return {
        kind: 'web_search',
        ...common,
        ...(asString(args.query) !== undefined && { query: asString(args.query) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'web_extract': {
      const url =
        extractAcpFirstString(args, ['url']) ?? (Array.isArray(args.urls) ? nonEmptyString(args.urls[0]) : undefined)
      return {
        kind: 'web_fetch',
        ...common,
        ...(url && { url }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'todo':
      return {
        kind: 'todo_write',
        ...common,
        todos: normalizeAcpTodoItems(args.todos ?? args.items),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'delegate_task': {
      const sessionId = resolveAcpSubagentSessionId(tool, resolvedOutput)
      const prompt = asString(args.goal ?? args.prompt ?? args.task)
      const description = nonEmptyString(args.description ?? args.goal ?? args.toolset)
      const subagentType = nonEmptyString(args.subagent_type ?? args.toolset)
      const model = nonEmptyString(args.model)
      return {
        kind: 'subagent',
        ...common,
        ...(description && { description }),
        ...(prompt !== undefined && { prompt }),
        ...(subagentType && { subagentType }),
        ...(model && { model }),
        ...(sessionId && { sessionId }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'skill_view':
      return {
        kind: 'skill',
        ...common,
        ...(nonEmptyString(args.name ?? args.skill) && { name: nonEmptyString(args.name ?? args.skill) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'skills_list':
    case 'skill_manage':
      return {
        kind: 'generic',
        name: typedName,
        title: tool.title || nonEmptyString(args.name) || typedName,
        category: typedName === 'skills_list' ? 'search' : 'other',
        ...(tool.status && { status: tool.status }),
        ...(tool.turnEnded !== undefined && { turnEnded: tool.turnEnded }),
        args,
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'clarify': {
      const askUser = extractAcpAskUserQuestion(tool, output)
      if (!askUser) return undefined
      return {
        kind: 'ask_user_question',
        ...common,
        questions: askUser.questions,
        ...((askUser.outputAnswers ?? askUser.answers) ? { answers: askUser.outputAnswers ?? askUser.answers } : {})
      }
    }
  }
}
