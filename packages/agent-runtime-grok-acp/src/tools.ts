import {
  type AcpToolCallContent,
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
  projectAcpToolCall,
  resolveAcpShellFields,
  resolveAcpSubagentSessionId,
  resolveAcpToolName,
  type ToolContentBlock
} from '@cherrystudio/agent-runtime-acp/tools'

export type GrokToolName =
  | 'bash'
  | 'shell'
  | 'run_command'
  | 'read_file'
  | 'view_file'
  | 'write_file'
  | 'create_file'
  | 'edit_file'
  | 'replace'
  | 'glob'
  | 'find_files'
  | 'grep'
  | 'search'
  | 'web_search'
  | 'web_fetch'
  | 'todo_write'
  | 'task'
  | 'spawn_subagent'
  | 'kill_command_or_subagent'
  | 'ask_user_question'
  | 'exit_plan_mode'

const GROK_TOOL_NAMES = new Set<string>([
  'bash',
  'shell',
  'run_command',
  'read_file',
  'view_file',
  'write_file',
  'create_file',
  'edit_file',
  'replace',
  'glob',
  'find_files',
  'grep',
  'search',
  'web_search',
  'web_fetch',
  'todo_write',
  'task',
  'spawn_subagent',
  'kill_command_or_subagent',
  'ask_user_question',
  'exit_plan_mode'
] satisfies GrokToolName[])

function resolveGrokToolName(tool: AcpToolCallState): GrokToolName | undefined {
  const xaiTool = isPlainRecord(tool._meta?.['x.ai/tool']) ? tool._meta['x.ai/tool'] : undefined
  const metaName = nonEmptyString(xaiTool?.name)?.toLowerCase()
  if (metaName && GROK_TOOL_NAMES.has(metaName)) return metaName as GrokToolName
  if (xaiTool?.kind === 'task' || (isPlainRecord(tool.rawInput) && tool.rawInput.variant === 'Task')) {
    return 'spawn_subagent'
  }
  const fallback = resolveAcpToolName(tool)?.toLowerCase()
  return fallback && GROK_TOOL_NAMES.has(fallback) ? (fallback as GrokToolName) : undefined
}

export function projectGrokToolCall(tool: AcpToolCallState, output?: unknown): CanonicalToolCall | undefined {
  const typedName = resolveGrokToolName(tool)
  if (!typedName) return undefined
  const args = isPlainRecord(tool.rawInput) ? tool.rawInput : {}
  const resolvedOutput = output ?? tool.rawOutput ?? tool.content
  const outputRecord = isPlainRecord(resolvedOutput) ? resolvedOutput : undefined
  const common = commonAcpToolFields(tool)
  const filePath = tool.locations?.[0]?.path ?? extractAcpFirstString(args, ['path', 'file_path', 'filePath'])

  switch (typedName) {
    case 'bash':
    case 'shell':
    case 'run_command':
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
    case 'read_file':
    case 'view_file':
      return {
        kind: 'read',
        ...common,
        ...(filePath && { filePath }),
        ...(asNumber(args.offset) !== undefined && { offset: asNumber(args.offset) }),
        ...(asNumber(args.limit) !== undefined && { limit: asNumber(args.limit) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'write_file':
    case 'create_file':
      return {
        kind: 'write',
        ...common,
        ...(filePath && { filePath }),
        ...(asString(args.content) !== undefined && { content: asString(args.content) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'edit_file':
    case 'replace': {
      const oldString = asString(args.old_string ?? args.old_text ?? args.oldString)
      const newString = asString(args.new_string ?? args.new_text ?? args.newString)
      const replaceAll = asBoolean(args.replace_all ?? args.replaceAll)
      if (oldString === undefined && newString === undefined) {
        const blocks = mapAcpContentBlocks(
          tool,
          Array.isArray(resolvedOutput) && tool.rawOutput == null
            ? (resolvedOutput as AcpToolCallContent[])
            : tool.content
        )
        const diffBlocks = blocks.filter((b): b is Extract<ToolContentBlock, { type: 'diff' }> => b.type === 'diff')
        const targetPath = filePath ?? diffBlocks[0]?.path
        if (diffBlocks.length > 1) {
          if (targetPath && diffBlocks.every((d) => d.path === targetPath)) {
            return {
              kind: 'multi_edit',
              ...common,
              filePath: targetPath,
              edits: diffBlocks.map((d) => ({ oldString: d.oldText ?? '', newString: d.newText })),
              ...(resolvedOutput !== undefined && { output: resolvedOutput })
            }
          }
          return projectAcpToolCall(tool, resolvedOutput)
        }
        if (diffBlocks.length === 1) {
          const only = diffBlocks[0]
          return {
            kind: 'edit',
            ...common,
            filePath: filePath ?? only.path,
            ...(only.oldText != null && { oldString: only.oldText }),
            newString: only.newText,
            ...(replaceAll !== undefined && { replaceAll }),
            ...(resolvedOutput !== undefined && { output: resolvedOutput })
          }
        }
      }
      return {
        kind: 'edit',
        ...common,
        ...(filePath && { filePath }),
        ...(oldString !== undefined && { oldString }),
        ...(newString !== undefined && { newString }),
        ...(replaceAll !== undefined && { replaceAll }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'glob':
    case 'find_files':
      return {
        kind: 'glob',
        ...common,
        ...(asString(args.pattern) !== undefined && { pattern: asString(args.pattern) }),
        ...(asString(args.path) !== undefined && { path: asString(args.path) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'grep':
    case 'search':
      return {
        kind: 'grep',
        ...common,
        ...(asString(args.pattern ?? args.query) !== undefined && { pattern: asString(args.pattern ?? args.query) }),
        ...(asString(args.path) !== undefined && { path: asString(args.path) }),
        ...(asString(args.glob) !== undefined && { glob: asString(args.glob) }),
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
    case 'spawn_subagent': {
      const sessionId = resolveAcpSubagentSessionId(tool, resolvedOutput) ?? nonEmptyString(outputRecord?.subagent_id)
      const model = nonEmptyString(tool._meta?.['x.ai/subagentModelName']) ?? nonEmptyString(args.model)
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
    case 'kill_command_or_subagent': {
      const taskId = nonEmptyString(args.task_id ?? args.taskId ?? args.subagent_id ?? args.id)
      return {
        kind: 'task_control',
        action: 'stop',
        ...common,
        ...(taskId && { taskId }),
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
        ...(asString(args.plan ?? args.planContent) !== undefined && {
          plan: asString(args.plan ?? args.planContent)
        }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
  }
}
