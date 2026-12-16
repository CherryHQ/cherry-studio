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
  type ToolContentBlock
} from '@cherrystudio/agent-runtime-acp/tools'

type HermesParsedHunk = {
  oldString: string
  newString: string
  oldStartLine?: number
  newStartLine?: number
}

const HERMES_UNIFIED_HUNK_LINE_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/
const HERMES_UNIFIED_HEADER_RE = new RegExp(HERMES_UNIFIED_HUNK_LINE_RE.source, 'm')
const HERMES_V4A_HEADER_RE = /^\*\*\* (?:Begin Patch|(?:Update|Add|Delete) File:\s+.+)\s*$/m
const HERMES_V4A_UPDATE_RE = /^\*\*\* Update File:\s+(.+?)\s*$/
const HERMES_V4A_ADD_RE = /^\*\*\* Add File:\s+(.+?)\s*$/
const HERMES_V4A_DELETE_RE = /^\*\*\* Delete File:\s+(.+?)\s*$/
const HERMES_V4A_MOVE_RE = /^\*\*\* Move to:\s+(.+?)\s*$/

function buildHermesHunk(current: {
  oldLines: string[]
  newLines: string[]
  oldStartLine?: number
  newStartLine?: number
}): HermesParsedHunk {
  return {
    oldString: current.oldLines.join('\n'),
    newString: current.newLines.join('\n'),
    ...(current.oldStartLine !== undefined && { oldStartLine: current.oldStartLine }),
    ...(current.newStartLine !== undefined && { newStartLine: current.newStartLine })
  }
}

function parseHermesUnifiedDiff(patchText: string): HermesParsedHunk[] | null {
  if (!HERMES_UNIFIED_HEADER_RE.test(patchText)) return null
  const lines = patchText.split(/\r?\n/)
  const hunks: HermesParsedHunk[] = []
  let current: {
    oldLines: string[]
    newLines: string[]
    oldRemaining: number
    newRemaining: number
    oldStartLine?: number
    newStartLine?: number
  } | null = null

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const headerMatch = HERMES_UNIFIED_HUNK_LINE_RE.exec(line)
    if (headerMatch) {
      if (current) hunks.push(buildHermesHunk(current))
      const oldStart = Number.parseInt(headerMatch[1], 10)
      const oldCount = headerMatch[2] !== undefined ? Number.parseInt(headerMatch[2], 10) : 1
      const newStart = Number.parseInt(headerMatch[3], 10)
      const newCount = headerMatch[4] !== undefined ? Number.parseInt(headerMatch[4], 10) : 1
      current = {
        oldLines: [],
        newLines: [],
        oldRemaining: oldCount,
        newRemaining: newCount,
        ...(oldStart >= 1 && { oldStartLine: oldStart }),
        ...(newStart >= 1 && { newStartLine: newStart })
      }
      continue
    }
    if (!current) continue
    if (i === lines.length - 1 && line === '') continue
    if (line === '\\ No newline at end of file') continue
    // End the active hunk at a new file header without dropping deleted `-- ` or added `++ ` lines inside a hunk.
    if (
      line.startsWith('diff --git ') ||
      line.startsWith('Index: ') ||
      (current.oldRemaining === 0 &&
        current.newRemaining === 0 &&
        line.startsWith('--- ') &&
        lines[i + 1]?.startsWith('+++ ') &&
        HERMES_UNIFIED_HUNK_LINE_RE.test(lines[i + 2] ?? ''))
    ) {
      hunks.push(buildHermesHunk(current))
      current = null
      continue
    }
    if (line.startsWith('-')) {
      current.oldLines.push(line.slice(1))
      if (current.oldRemaining > 0) current.oldRemaining--
    } else if (line.startsWith('+')) {
      current.newLines.push(line.slice(1))
      if (current.newRemaining > 0) current.newRemaining--
    } else {
      const text = line.startsWith(' ') ? line.slice(1) : line
      current.oldLines.push(text)
      current.newLines.push(text)
      if (current.oldRemaining > 0) current.oldRemaining--
      if (current.newRemaining > 0) current.newRemaining--
    }
  }

  if (current) hunks.push(buildHermesHunk(current))
  return hunks.length > 0 ? hunks : null
}

function projectHermesV4APatch(
  patchText: string,
  tool: AcpToolCallState,
  common: ReturnType<typeof commonAcpToolFields>,
  fallbackFilePath: string | undefined,
  args: Record<string, unknown>,
  resolvedOutput: unknown
): CanonicalToolCall | null {
  if (!HERMES_V4A_HEADER_RE.test(patchText)) return null
  const lines = patchText.split(/\r?\n/)

  type V4AFileSection =
    | { kind: 'add'; path: string; addedLines: string[] }
    | { kind: 'delete'; path: string; deletedLines: string[] }
    | { kind: 'update'; path: string; moveTo?: string; hunks: HermesParsedHunk[] }

  const files: V4AFileSection[] = []
  let currentFile: V4AFileSection | null = null
  let currentHunk: {
    oldLines: string[]
    newLines: string[]
    oldStartLine?: number
    newStartLine?: number
  } | null = null

  const flushHunk = () => {
    if (currentFile?.kind === 'update' && currentHunk) {
      currentFile.hunks.push(buildHermesHunk(currentHunk))
      currentHunk = null
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line === '*** Begin Patch' || line === '*** End Patch' || line === '*** End of File') {
      flushHunk()
      continue
    }
    const updateMatch = HERMES_V4A_UPDATE_RE.exec(line)
    if (updateMatch) {
      flushHunk()
      currentFile = { kind: 'update', path: updateMatch[1], hunks: [] }
      files.push(currentFile)
      continue
    }
    const addMatch = HERMES_V4A_ADD_RE.exec(line)
    if (addMatch) {
      flushHunk()
      currentFile = { kind: 'add', path: addMatch[1], addedLines: [] }
      files.push(currentFile)
      continue
    }
    const deleteMatch = HERMES_V4A_DELETE_RE.exec(line)
    if (deleteMatch) {
      flushHunk()
      currentFile = { kind: 'delete', path: deleteMatch[1], deletedLines: [] }
      files.push(currentFile)
      continue
    }
    const moveMatch = HERMES_V4A_MOVE_RE.exec(line)
    if (moveMatch && currentFile?.kind === 'update') {
      currentFile.moveTo = moveMatch[1]
      continue
    }
    if (!currentFile) continue
    if (i === lines.length - 1 && line === '') continue

    if (currentFile.kind === 'add') {
      currentFile.addedLines.push(line.startsWith('+') ? line.slice(1) : line)
      continue
    }
    if (currentFile.kind === 'delete') {
      currentFile.deletedLines.push(line.startsWith('-') ? line.slice(1) : line)
      continue
    }
    if (line.startsWith('@@')) {
      flushHunk()
      const headerMatch = HERMES_UNIFIED_HUNK_LINE_RE.exec(line)
      const oldStart = headerMatch ? Number.parseInt(headerMatch[1], 10) : 0
      const newStart = headerMatch ? Number.parseInt(headerMatch[3], 10) : 0
      currentHunk = {
        oldLines: [],
        newLines: [],
        ...(oldStart >= 1 && { oldStartLine: oldStart }),
        ...(newStart >= 1 && { newStartLine: newStart })
      }
      continue
    }
    if (!currentHunk && (line.startsWith('-') || line.startsWith('+') || line.startsWith(' '))) {
      currentHunk = { oldLines: [], newLines: [] }
    }
    if (!currentHunk) continue
    if (line.startsWith('-')) {
      currentHunk.oldLines.push(line.slice(1))
    } else if (line.startsWith('+')) {
      currentHunk.newLines.push(line.slice(1))
    } else if (line.startsWith(' ')) {
      const text = line.slice(1)
      currentHunk.oldLines.push(text)
      currentHunk.newLines.push(text)
    } else {
      currentHunk.oldLines.push(line)
      currentHunk.newLines.push(line)
    }
  }
  flushHunk()

  if (files.length === 0) return null

  if (files.length === 1) {
    const onlyFile = files[0]
    if (onlyFile.kind === 'add') {
      const targetPath = nonEmptyString(onlyFile.path) ?? fallbackFilePath
      return {
        kind: 'write',
        ...common,
        ...(targetPath && { filePath: targetPath }),
        content: onlyFile.addedLines.join('\n'),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
    if (onlyFile.kind === 'update' && !onlyFile.moveTo && onlyFile.hunks.length > 0) {
      const targetPath = nonEmptyString(onlyFile.path) ?? fallbackFilePath
      if (onlyFile.hunks.length > 1) {
        return {
          kind: 'multi_edit',
          ...common,
          ...(targetPath && { filePath: targetPath }),
          edits: onlyFile.hunks,
          ...(resolvedOutput !== undefined && { output: resolvedOutput })
        }
      }
      const only = onlyFile.hunks[0]
      return {
        kind: 'edit',
        ...common,
        ...(targetPath && { filePath: targetPath }),
        oldString: only.oldString,
        newString: only.newString,
        ...(only.oldStartLine !== undefined && { oldStartLine: only.oldStartLine }),
        ...(only.newStartLine !== undefined && { newStartLine: only.newStartLine }),
        ...(resolvedOutput !== undefined && { output: resolvedOutput })
      }
    }
  }

  const targetPaths = files.map((file) =>
    file.kind === 'update' ? (nonEmptyString(file.moveTo) ?? file.path) : file.path
  )
  const locations = Array.from(new Set(targetPaths)).map((p) => ({ path: p }))
  const writtenPaths = Array.from(
    new Set(
      files.flatMap((file) => {
        if (file.kind === 'delete') return []
        return [file.kind === 'update' ? (nonEmptyString(file.moveTo) ?? file.path) : file.path]
      })
    )
  )
  const blocks: ToolContentBlock[] = files.flatMap((file): ToolContentBlock[] => {
    if (file.kind === 'add') {
      return [
        {
          type: 'diff',
          path: file.path,
          newText: file.addedLines.join('\n'),
          newStartLine: 1
        }
      ]
    }
    if (file.kind === 'delete') {
      return [
        {
          type: 'diff',
          path: file.path,
          oldText: file.deletedLines.join('\n'),
          newText: '',
          ...(file.deletedLines.length > 0 && { oldStartLine: 1 })
        }
      ]
    }
    const targetPath = nonEmptyString(file.moveTo) ?? file.path
    return file.hunks.map((hunk) => ({
      type: 'diff' as const,
      path: targetPath,
      oldText: hunk.oldString,
      newText: hunk.newString,
      ...(hunk.oldStartLine !== undefined && { oldStartLine: hunk.oldStartLine }),
      ...(hunk.newStartLine !== undefined && { newStartLine: hunk.newStartLine })
    }))
  })

  return {
    kind: 'generic',
    name: 'patch',
    title:
      tool.title ||
      (locations.length === 1 ? locations[0].path : locations.length > 1 ? `Patch ${locations.length} files` : 'Patch'),
    category: 'file',
    ...(tool.status && { status: tool.status }),
    ...(tool.turnEnded !== undefined && { turnEnded: tool.turnEnded }),
    ...(locations.length > 0 && { locations }),
    writtenPaths,
    ...(blocks.length > 0 && { blocks }),
    args,
    ...(resolvedOutput !== undefined && { output: resolvedOutput })
  }
}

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
        const v4a = projectHermesV4APatch(rawPatch, tool, common, filePath, args, resolvedOutput)
        if (v4a) return v4a
        const unified = parseHermesUnifiedDiff(rawPatch)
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
