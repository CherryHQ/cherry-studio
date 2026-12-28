import {
  type AcpToolCallState,
  asBoolean,
  asNumber,
  asString,
  type CanonicalToolCall,
  commonAcpToolFields,
  extractAcpTextFromOutput,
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

export type DeepSeekHarnessToolName =
  | 'read'
  | 'write'
  | 'edit'
  | 'bash'
  | 'pwsh'
  | 'glob'
  | 'grep'
  | 'todo_write'
  | 'web_search'
  | 'web_fetch'
  | 'task'
  | 'agent'
  | 'skill'
  | 'ask_user_question'
  | 'exit_plan_mode'

const DSH_TOOL_NAMES = new Set<string>([
  'read',
  'write',
  'edit',
  'bash',
  'pwsh',
  'glob',
  'grep',
  'todo_write',
  'web_search',
  'web_fetch',
  'task',
  'agent',
  'skill',
  'ask_user_question',
  'exit_plan_mode'
] satisfies DeepSeekHarnessToolName[])

export function projectDeepSeekToolCall(tool: AcpToolCallState, output?: unknown): CanonicalToolCall | undefined {
  const name = resolveAcpToolName(tool)
  if (!name || !DSH_TOOL_NAMES.has(name)) return undefined
  const typedName = name as DeepSeekHarnessToolName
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
        ...(tool.status === 'completed' &&
          filePath &&
          extractAcpTextFromOutput(resolvedOutput) ===
            `<path>${filePath}</path>\n<type>file</type>\n<content>\nCreated file\n</content>` && { created: true }),
        ...common,
        ...(filePath && { filePath }),
        ...(asString(args.content) !== undefined && { content: asString(args.content) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'edit': {
      const oldString = asString(args.old_string ?? args.oldText)
      const newString = asString(args.new_string ?? args.newText)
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
    case 'pwsh':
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
    case 'glob':
      return {
        kind: 'glob',
        ...common,
        ...(asString(args.pattern) !== undefined && { pattern: asString(args.pattern) }),
        ...(asString(args.path) !== undefined && { path: asString(args.path) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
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
    case 'todo_write':
      return {
        kind: 'todo_write',
        ...common,
        todos: normalizeAcpTodoItems(args.todos),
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
    case 'task':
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
    case 'skill':
      return {
        kind: 'skill',
        ...common,
        ...(nonEmptyString(args.skill ?? args.name) && { name: nonEmptyString(args.skill ?? args.name) }),
        ...(asString(args.args) !== undefined && { args: asString(args.args) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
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
  }
}
