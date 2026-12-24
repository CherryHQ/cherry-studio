import {
  type AcpToolCallState,
  asNumber,
  asString,
  type CanonicalToolCall,
  commonAcpToolFields,
  projectAcpV4APatch,
  extractAcpAskUserQuestion,
  extractAcpFirstString,
  isPlainRecord,
  nonEmptyString,
  projectAcpSameFileDiffFallback,
  resolveAcpShellFields,
  resolveAcpSubagentSessionId,
  resolveAcpToolName
} from '@cherrystudio/agent-runtime-acp/tools'

const CLINE_SEARCH_START_RE = /^[-<]{7}\s+SEARCH\s*$/
const CLINE_DIVIDER_RE = /^={7}\s*$/
const CLINE_REPLACE_END_RE = /^[+>]{7}\s+REPLACE\s*$/

function parseClineSearchReplaceDiff(diffText: string): Array<{ oldString: string; newString: string }> | null {
  const lines = diffText.split(/\r?\n/)
  const blocks: Array<{ oldString: string; newString: string }> = []
  let state: 'outside' | 'search' | 'replace' = 'outside'
  let searchLines: string[] = []
  let replaceLines: string[] = []

  for (const line of lines) {
    if (state === 'outside') {
      if (CLINE_SEARCH_START_RE.test(line)) {
        searchLines = []
        replaceLines = []
        state = 'search'
      }
      continue
    }
    if (state === 'search') {
      if (CLINE_DIVIDER_RE.test(line)) {
        state = 'replace'
      } else {
        searchLines.push(line)
      }
      continue
    }
    if (CLINE_REPLACE_END_RE.test(line)) {
      blocks.push({ oldString: searchLines.join('\n'), newString: replaceLines.join('\n') })
      state = 'outside'
    } else {
      replaceLines.push(line)
    }
  }

  return state === 'outside' && blocks.length > 0 ? blocks : null
}

export type ClineToolName =
  | 'read_file'
  | 'write_to_file'
  | 'replace_in_file'
  | 'execute_command'
  | 'search_files'
  | 'list_files'
  | 'list_code_definition_names'
  | 'web_fetch'
  | 'web_search'
  | 'ask_followup_question'
  | 'new_task'

const CLINE_TOOL_NAMES = new Set<string>([
  'read_file',
  'write_to_file',
  'replace_in_file',
  'execute_command',
  'search_files',
  'list_files',
  'list_code_definition_names',
  'web_fetch',
  'web_search',
  'ask_followup_question',
  'new_task'
] satisfies ClineToolName[])

export function projectClineToolCall(tool: AcpToolCallState, output?: unknown): CanonicalToolCall | undefined {
  const name = resolveAcpToolName(tool)
  if (
    (name === 'apply_patch' || name?.startsWith('apply_patch:')) &&
    isPlainRecord(tool.rawInput) &&
    typeof tool.rawInput.input === 'string'
  ) {
    return (
      projectAcpV4APatch(
        tool.rawInput.input,
        tool,
        commonAcpToolFields(tool),
        tool.locations?.[0]?.path,
        tool.rawInput,
        output ?? tool.rawOutput ?? tool.content
      ) ?? undefined
    )
  }
  if (!name || !CLINE_TOOL_NAMES.has(name)) return undefined
  const typedName = name as ClineToolName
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
    case 'write_to_file':
      return {
        kind: 'write',
        ...common,
        ...(filePath && { filePath }),
        ...(asString(args.content) !== undefined && { content: asString(args.content) }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'replace_in_file': {
      const explicitOld = asString(args.old_string)
      const explicitNew = asString(args.new_string)
      if (explicitOld !== undefined || explicitNew !== undefined) {
        return {
          kind: 'edit',
          ...common,
          ...(filePath && { filePath }),
          ...(explicitOld !== undefined && { oldString: explicitOld }),
          ...(explicitNew !== undefined && { newString: explicitNew }),
          ...(resolvedOutput !== undefined && { output: resolvedOutput })
        }
      }
      const rawDiff = asString(args.diff)
      if (rawDiff !== undefined) {
        const parsedBlocks = parseClineSearchReplaceDiff(rawDiff)
        if (parsedBlocks && parsedBlocks.length > 1) {
          return {
            kind: 'multi_edit',
            ...common,
            ...(filePath && { filePath }),
            edits: parsedBlocks,
            ...(resolvedOutput !== undefined && { output: resolvedOutput })
          }
        }
        if (parsedBlocks && parsedBlocks.length === 1) {
          return {
            kind: 'edit',
            ...common,
            ...(filePath && { filePath }),
            oldString: parsedBlocks[0].oldString,
            newString: parsedBlocks[0].newString,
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
        ...(rawDiff !== undefined && { newString: rawDiff }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    case 'execute_command':
      return {
        kind: 'shell',
        ...common,
        ...(extractAcpFirstString(args, ['command', 'cmd']) && {
          command: extractAcpFirstString(args, ['command', 'cmd'])
        }),
        ...(asString(args.cwd) !== undefined && { cwd: asString(args.cwd) }),
        ...resolveAcpShellFields(tool, output)
      }
    case 'search_files':
      return {
        kind: 'grep',
        ...common,
        ...(asString(args.regex ?? args.pattern) !== undefined && { pattern: asString(args.regex ?? args.pattern) }),
        ...(asString(args.path) !== undefined && { path: asString(args.path) }),
        ...(asString(args.file_pattern ?? args.glob) !== undefined && {
          glob: asString(args.file_pattern ?? args.glob)
        }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    case 'list_files':
    case 'list_code_definition_names': {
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
    case 'ask_followup_question': {
      const askUser = extractAcpAskUserQuestion(tool, output)
      if (askUser) {
        return {
          kind: 'ask_user_question',
          ...common,
          questions: askUser.questions,
          ...((askUser.outputAnswers ?? askUser.answers) ? { answers: askUser.outputAnswers ?? askUser.answers } : {})
        }
      }
      const questionText = nonEmptyString(args.question)
      if (!questionText) return undefined
      const rawOpts = Array.isArray(args.options) ? args.options : []
      const options = rawOpts
        .map((opt) => nonEmptyString(opt))
        .filter((label): label is string => Boolean(label))
        .map((label) => ({ label }))
      return {
        kind: 'ask_user_question',
        ...common,
        questions: [{ question: questionText, header: questionText, options, multiSelect: false }],
        ...(typeof resolvedOutput === 'string' && resolvedOutput.trim()
          ? { answers: { [questionText]: resolvedOutput.trim() } }
          : {})
      }
    }
    case 'new_task': {
      const sessionId = resolveAcpSubagentSessionId(tool, resolvedOutput)
      const context = asString(args.context ?? args.prompt ?? args.task)
      return {
        kind: 'subagent',
        ...common,
        ...(nonEmptyString(args.description) && { description: nonEmptyString(args.description) }),
        ...(context !== undefined && { prompt: context }),
        ...(sessionId && { sessionId }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
  }
}
