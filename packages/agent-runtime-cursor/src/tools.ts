import type { ToolCall as CursorToolCall, ToolType as CursorToolType } from '@cursor/sdk'

import {
  type CanonicalToolCall,
  type GenericToolCall,
  nonEmptyString,
  type ToolCallStatus,
  type ToolDiffHunk,
  type ToolTodoItem
} from '@cherrystudio/agent-runtime/tools'

export type { CursorToolCall, CursorToolType }

const CURSOR_DIFF_HUNK_LINE_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/
const CURSOR_DIFF_HEADER_RE = new RegExp(CURSOR_DIFF_HUNK_LINE_RE.source, 'm')

function buildCursorDiffHunk(current: {
  oldLines: string[]
  newLines: string[]
  oldStartLine?: number
  newStartLine?: number
}): ToolDiffHunk {
  return {
    oldString: current.oldLines.join('\n'),
    newString: current.newLines.join('\n'),
    ...(current.oldStartLine !== undefined && { oldStartLine: current.oldStartLine }),
    ...(current.newStartLine !== undefined && { newStartLine: current.newStartLine })
  }
}

function parseCursorDiffString(diffString: string): ToolDiffHunk[] | null {
  if (!CURSOR_DIFF_HEADER_RE.test(diffString)) return null
  const lines = diffString.split(/\r?\n/)
  const hunks: ToolDiffHunk[] = []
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
    const headerMatch = CURSOR_DIFF_HUNK_LINE_RE.exec(line)
    if (headerMatch) {
      if (current) hunks.push(buildCursorDiffHunk(current))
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
        CURSOR_DIFF_HUNK_LINE_RE.test(lines[i + 2] ?? ''))
    ) {
      hunks.push(buildCursorDiffHunk(current))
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

  if (current) hunks.push(buildCursorDiffHunk(current))
  return hunks.length > 0 ? hunks : null
}

function extractCursorToolResult(result: CursorToolCall['result']): { status?: ToolCallStatus; output?: unknown } {
  if (!result) return {}
  if (result.status === 'error') {
    return { status: 'failed', output: result.error }
  }
  const value = result.value
  const isError = typeof value === 'object' && value !== null && 'isError' in value && value.isError === true
  return { status: isError ? 'failed' : 'completed', output: value }
}

function mapCursorTodos(todos: unknown): ToolTodoItem[] {
  if (!Array.isArray(todos)) return []
  return todos.flatMap((item) => {
    if (typeof item !== 'object' || item === null) return []
    const entry = item as { content?: unknown; status?: unknown }
    if (typeof entry.content !== 'string') return []
    return [
      {
        content: entry.content,
        status: entry.status === 'inProgress' ? 'in_progress' : entry.status === 'completed' ? 'completed' : 'pending'
      }
    ]
  })
}

function genericFallback(
  name: string,
  title: string,
  category: GenericToolCall['category'],
  args: unknown,
  status: ToolCallStatus | undefined,
  output: unknown,
  extra?: Partial<Pick<GenericToolCall, 'locations' | 'writtenPaths' | 'blocks'>>
): GenericToolCall {
  return {
    kind: 'generic',
    name,
    title,
    category,
    ...(status && { status }),
    ...(extra?.locations && { locations: extra.locations }),
    ...(extra?.writtenPaths && { writtenPaths: extra.writtenPaths }),
    ...(extra?.blocks && { blocks: extra.blocks }),
    ...(args !== undefined && { args }),
    ...(output !== undefined && { output })
  }
}

export function projectCursorToolCall(toolCall: CursorToolCall): CanonicalToolCall {
  const { status, output } = extractCursorToolResult(toolCall.result)
  const rawName = toolCall.type.charAt(0).toUpperCase() + toolCall.type.slice(1)

  switch (toolCall.type) {
    case 'read':
      return {
        kind: 'read',
        rawName,
        ...(status && { status }),
        ...(nonEmptyString(toolCall.args.path) && { filePath: nonEmptyString(toolCall.args.path) }),
        ...(output !== undefined && { output })
      }
    case 'write':
      return {
        kind: 'write',
        rawName,
        ...(status && { status }),
        ...(nonEmptyString(toolCall.args.path) && { filePath: nonEmptyString(toolCall.args.path) }),
        content: toolCall.args.fileText,
        ...(output !== undefined && { output })
      }
    case 'edit': {
      const filePath = nonEmptyString(toolCall.args.path)
      const resultValue = toolCall.result?.status === 'success' ? toolCall.result.value : undefined
      const rawDiff =
        typeof resultValue === 'object' && resultValue !== null && 'diffString' in resultValue
          ? resultValue.diffString
          : undefined
      const diffString = typeof rawDiff === 'string' ? rawDiff : undefined
      const parsedHunks = diffString !== undefined ? parseCursorDiffString(diffString) : null
      if (parsedHunks && parsedHunks.length > 1) {
        return {
          kind: 'multi_edit',
          rawName,
          ...(status && { status }),
          ...(filePath && { filePath }),
          edits: parsedHunks.map((hunk) => ({
            oldString: hunk.oldString ?? '',
            newString: hunk.newString,
            ...(hunk.oldStartLine !== undefined && { oldStartLine: hunk.oldStartLine }),
            ...(hunk.newStartLine !== undefined && { newStartLine: hunk.newStartLine })
          })),
          ...(output !== undefined && { output })
        }
      }
      if (parsedHunks && parsedHunks.length === 1) {
        const only = parsedHunks[0]
        return {
          kind: 'edit',
          rawName,
          ...(status && { status }),
          ...(filePath && { filePath }),
          oldString: only.oldString ?? '',
          newString: only.newString,
          ...(only.oldStartLine !== undefined && { oldStartLine: only.oldStartLine }),
          ...(only.newStartLine !== undefined && { newStartLine: only.newStartLine }),
          ...(output !== undefined && { output })
        }
      }
      return {
        kind: 'edit',
        rawName,
        ...(status && { status }),
        ...(filePath && { filePath }),
        ...(output !== undefined && { output })
      }
    }
    case 'delete': {
      const filePath = nonEmptyString(toolCall.args.path)
      return genericFallback(
        rawName,
        filePath ?? 'Delete file',
        'file',
        toolCall.args,
        status,
        output,
        filePath ? { locations: [{ path: filePath }] } : undefined
      )
    }
    case 'shell':
      return {
        kind: 'shell',
        rawName,
        ...(status && { status }),
        command: toolCall.args.command,
        ...(nonEmptyString(toolCall.args.workingDirectory) && { cwd: nonEmptyString(toolCall.args.workingDirectory) }),
        ...(toolCall.args.timeout !== undefined && { timeout: toolCall.args.timeout }),
        ...(output !== undefined && { output })
      }
    case 'grep':
      return {
        kind: 'grep',
        rawName,
        ...(status && { status }),
        pattern: toolCall.args.pattern,
        ...(nonEmptyString(toolCall.args.path) && { path: nonEmptyString(toolCall.args.path) }),
        ...(nonEmptyString(toolCall.args.glob) && { glob: nonEmptyString(toolCall.args.glob) }),
        ...(nonEmptyString(toolCall.args.outputMode) && { outputMode: nonEmptyString(toolCall.args.outputMode) }),
        ...(nonEmptyString(toolCall.args.type) && { type: nonEmptyString(toolCall.args.type) }),
        ...(toolCall.args.headLimit !== undefined && { headLimit: toolCall.args.headLimit }),
        ...(toolCall.args.multiline !== undefined && { multiline: toolCall.args.multiline }),
        ...(output !== undefined && { output })
      }
    case 'glob':
      return {
        kind: 'glob',
        rawName,
        ...(status && { status }),
        pattern: toolCall.args.globPattern,
        ...(nonEmptyString(toolCall.args.targetDirectory) && { path: nonEmptyString(toolCall.args.targetDirectory) }),
        ...(output !== undefined && { output })
      }
    case 'ls': {
      const targetPath = nonEmptyString(toolCall.args.path)
      return genericFallback(
        rawName,
        targetPath ?? 'List directory',
        'search',
        toolCall.args,
        status,
        output,
        targetPath ? { locations: [{ path: targetPath }] } : undefined
      )
    }
    case 'readLints': {
      const paths = Array.isArray(toolCall.args.paths) ? toolCall.args.paths : []
      const locations = paths
        .filter((p): p is string => typeof p === 'string' && p.length > 0)
        .map((path) => ({ path }))
      return genericFallback(
        rawName,
        locations.length === 1 ? locations[0].path : `Read lints (${locations.length})`,
        'search',
        toolCall.args,
        status,
        output,
        locations.length > 0 ? { locations } : undefined
      )
    }
    case 'semSearch':
      return genericFallback(
        rawName,
        nonEmptyString(toolCall.args.query) ?? 'Semantic Search',
        'search',
        toolCall.args,
        status,
        output
      )
    case 'mcp': {
      const { providerIdentifier, toolName, args } = toolCall.args
      const name = providerIdentifier && toolName ? `${providerIdentifier}:${toolName}` : (toolName ?? 'MCP')
      const title = providerIdentifier && toolName ? `${providerIdentifier} · ${toolName}` : (toolName ?? 'MCP')
      return genericFallback(name, title, 'other', args ?? {}, status, output)
    }
    case 'generateImage': {
      const targetPath = nonEmptyString(toolCall.args.filePath)
      return genericFallback(
        rawName,
        nonEmptyString(toolCall.args.description) ?? targetPath ?? 'Generate Image',
        'other',
        toolCall.args,
        status,
        output,
        targetPath ? { locations: [{ path: targetPath }], writtenPaths: [targetPath] } : undefined
      )
    }
    case 'recordScreen':
      return genericFallback(rawName, `Record screen (${toolCall.args.mode})`, 'other', toolCall.args, status, output)
    case 'computerUse':
      return genericFallback(
        rawName,
        nonEmptyString(toolCall.args.description) ?? 'Computer Use',
        'other',
        toolCall.args,
        status,
        output
      )
    case 'createPlan':
      return {
        kind: 'exit_plan_mode',
        rawName,
        ...(status && { status }),
        plan: toolCall.args.plan,
        ...(output !== undefined && { output })
      }
    case 'updateTodos':
      return {
        kind: 'todo_write',
        rawName,
        ...(status && { status }),
        todos: mapCursorTodos(toolCall.args.todos),
        ...(output !== undefined && { output })
      }
    case 'task': {
      const resultValue = toolCall.result?.status === 'success' ? toolCall.result.value : undefined
      const resultAgentId =
        typeof resultValue === 'object' && resultValue !== null && 'agentId' in resultValue
          ? nonEmptyString(resultValue.agentId)
          : undefined
      const sessionId = nonEmptyString(toolCall.args.agentId) ?? resultAgentId
      return {
        kind: 'subagent',
        rawName,
        ...(status && { status }),
        description: toolCall.args.description,
        prompt: toolCall.args.prompt,
        ...(nonEmptyString(toolCall.args.subagentType?.name ?? toolCall.args.subagentType?.kind) && {
          subagentType: nonEmptyString(toolCall.args.subagentType?.name ?? toolCall.args.subagentType?.kind)
        }),
        ...(nonEmptyString(toolCall.args.model) && { model: nonEmptyString(toolCall.args.model) }),
        ...(sessionId && { sessionId }),
        ...(output !== undefined && { output })
      }
    }
    default: {
      const _exhaustive: never = toolCall
      return _exhaustive
    }
  }
}
