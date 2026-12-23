import {
  type AcpToolCallState,
  asBoolean,
  asNumber,
  asString,
  type CanonicalToolCall,
  commonAcpToolFields,
  extractAcpAskUserQuestion,
  extractAcpFirstString,
  extractAcpTextFromOutput,
  isPlainRecord,
  nonEmptyString,
  normalizeAcpTodoItems,
  projectAcpSameFileDiffFallback,
  resolveAcpShellFields,
  resolveAcpSubagentSessionId,
  resolveAcpToolName
} from '@cherrystudio/agent-runtime-acp/tools'

export type OpenCodeToolName =
  | 'bash'
  | 'read'
  | 'write'
  | 'edit'
  | 'glob'
  | 'grep'
  | 'list'
  | 'webfetch'
  | 'websearch'
  | 'todowrite'
  | 'task'
  | 'skill'
  | 'question'

const OPENCODE_TOOL_NAMES = new Set<string>([
  'bash',
  'read',
  'write',
  'edit',
  'glob',
  'grep',
  'list',
  'webfetch',
  'websearch',
  'todowrite',
  'task',
  'skill',
  'question'
] satisfies OpenCodeToolName[])

function confirmsCreation(tool: AcpToolCallState, filePath: string | undefined): boolean {
  // OpenCode 2.4 reports creation in content while rawOutput only carries metadata.
  if (!filePath || tool.status !== 'completed' || tool.content?.length !== 1) return false
  const receipt = extractAcpTextFromOutput(tool.content)
  const target = /^Created file successfully: ([^\r\n]+)$/.exec(receipt ?? '')?.[1]
  if (!target) return false
  const path = filePath.replaceAll('\\', '/')
  const name = target.replaceAll('\\', '/')
  return path === name || (!name.startsWith('/') && path.endsWith('/' + name))
}

function getReplacementLine(tool: AcpToolCallState, filePath: string | undefined, before?: string, after?: string) {
  if (tool.status !== 'completed' || !before || !after || before === after) return undefined
  const diffs = tool.content?.filter((item) => item.type === 'diff')
  if (diffs?.length !== 1 || diffs[0].path !== filePath) return undefined
  const { oldText, newText } = diffs[0]
  if (!oldText) return undefined
  const offset = oldText.indexOf(before)
  if (offset < 0 || oldText.lastIndexOf(before) !== offset) return undefined
  // Only anchor a snippet when that replacement reproduces the complete recorded result.
  const prefix = oldText.slice(0, offset)
  if (prefix + after + oldText.slice(offset + before.length) !== newText) return undefined
  return prefix.split('\n').length
}

export function projectOpenCodeToolCall(tool: AcpToolCallState, output?: unknown): CanonicalToolCall | undefined {
  const name = resolveAcpToolName(tool)?.toLowerCase()
  if (!name || !OPENCODE_TOOL_NAMES.has(name)) return undefined
  const typedName = name as OpenCodeToolName
  const args = isPlainRecord(tool.rawInput) ? tool.rawInput : {}
  const resolvedOutput = output ?? tool.rawOutput ?? tool.content
  const common = commonAcpToolFields(tool)
  const filePath = tool.locations?.[0]?.path ?? extractAcpFirstString(args, ['filePath', 'file_path', 'path'])

  switch (typedName) {
    case 'bash':
      return {
        kind: 'shell',
        ...common,
        ...(asString(args.command) !== undefined && { command: asString(args.command) }),
        ...(asString(args.description) !== undefined && { description: asString(args.description) }),
        ...(extractAcpFirstString(args, ['workdir', 'cwd']) && {
          cwd: extractAcpFirstString(args, ['workdir', 'cwd'])
        }),
        ...(asNumber(args.timeout) !== undefined && { timeout: asNumber(args.timeout) }),
        ...resolveAcpShellFields(tool, output)
      }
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
        ...(confirmsCreation(tool, filePath) && { created: true }),
        ...common,
        ...(filePath && { filePath }),
        ...(asString(args.content) !== undefined && { content: asString(args.content) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'edit': {
      const oldString = asString(args.oldString ?? args.old_string)
      const newString = asString(args.newString ?? args.new_string)
      const replaceAll = asBoolean(args.replaceAll ?? args.replace_all)
      const line = replaceAll ? undefined : getReplacementLine(tool, filePath, oldString, newString)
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
        ...(line !== undefined && { oldStartLine: line, newStartLine: line }),
        ...(replaceAll !== undefined && { replaceAll }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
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
        ...(asString(args.include ?? args.glob) !== undefined && { glob: asString(args.include ?? args.glob) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'list': {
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
    case 'webfetch':
      return {
        kind: 'web_fetch',
        ...common,
        ...(asString(args.url) !== undefined && { url: asString(args.url) }),
        ...(asString(args.prompt) !== undefined && { prompt: asString(args.prompt) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'websearch':
      return {
        kind: 'web_search',
        ...common,
        ...(asString(args.query) !== undefined && { query: asString(args.query) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'todowrite':
      return {
        kind: 'todo_write',
        ...common,
        todos: normalizeAcpTodoItems(args.todos),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'task': {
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
        ...(nonEmptyString(args.name ?? args.skill) && { name: nonEmptyString(args.name ?? args.skill) }),
        ...(asString(args.args) !== undefined && { args: asString(args.args) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'question': {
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
