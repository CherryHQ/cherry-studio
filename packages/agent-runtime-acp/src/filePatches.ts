import { nonEmptyString, type CanonicalToolCall, type ToolContentBlock } from '@cherrystudio/agent-runtime/tools'

import type { AcpToolCallState, commonAcpToolFields } from './tools'

type AcpParsedHunk = {
  oldString: string
  newString: string
  oldStartLine?: number
  newStartLine?: number
}

const UNIFIED_HUNK_LINE_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/
const UNIFIED_HEADER_RE = new RegExp(UNIFIED_HUNK_LINE_RE.source, 'm')
const V4A_HEADER_RE = /^\*\*\* (?:Begin Patch|(?:Update|Add|Delete) File:\s+.+)\s*$/m
const V4A_UPDATE_RE = /^\*\*\* Update File:\s+(.+?)\s*$/
const V4A_ADD_RE = /^\*\*\* Add File:\s+(.+?)\s*$/
const V4A_DELETE_RE = /^\*\*\* Delete File:\s+(.+?)\s*$/
const V4A_MOVE_RE = /^\*\*\* Move to:\s+(.+?)\s*$/

function buildAcpHunk(current: {
  oldLines: string[]
  newLines: string[]
  oldStartLine?: number
  newStartLine?: number
}): AcpParsedHunk {
  return {
    oldString: current.oldLines.join('\n'),
    newString: current.newLines.join('\n'),
    ...(current.oldStartLine !== undefined && { oldStartLine: current.oldStartLine }),
    ...(current.newStartLine !== undefined && { newStartLine: current.newStartLine })
  }
}

export function parseAcpUnifiedDiff(patchText: string, strict = false): AcpParsedHunk[] | null {
  if (!UNIFIED_HEADER_RE.test(patchText)) return null
  const lines = patchText.split(/\r?\n/)
  const hunks: AcpParsedHunk[] = []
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
    const headerMatch = UNIFIED_HUNK_LINE_RE.exec(line)
    if (headerMatch) {
      if (strict && current && (current.oldRemaining || current.newRemaining)) return null
      if (current) hunks.push(buildAcpHunk(current))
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
        UNIFIED_HUNK_LINE_RE.test(lines[i + 2] ?? ''))
    ) {
      hunks.push(buildAcpHunk(current))
      current = null
      continue
    }
    if (
      strict &&
      (!/^[ +-]/.test(line) ||
        (!line.startsWith('+') && !current.oldRemaining) ||
        (!line.startsWith('-') && !current.newRemaining))
    )
      return null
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

  if (strict && current && (current.oldRemaining || current.newRemaining)) return null
  if (current) hunks.push(buildAcpHunk(current))
  return hunks.length > 0 ? hunks : null
}

export function projectAcpV4APatch(
  patchText: string,
  tool: AcpToolCallState,
  common: ReturnType<typeof commonAcpToolFields>,
  fallbackFilePath: string | undefined,
  args: Record<string, unknown>,
  resolvedOutput: unknown
): CanonicalToolCall | null {
  if (!V4A_HEADER_RE.test(patchText)) return null
  const lines = patchText.split(/\r?\n/)

  type V4AFileSection =
    | { kind: 'add'; path: string; addedLines: string[] }
    | { kind: 'delete'; path: string; deletedLines: string[] }
    | { kind: 'update'; path: string; moveTo?: string; hunks: AcpParsedHunk[] }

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
      currentFile.hunks.push(buildAcpHunk(currentHunk))
      currentHunk = null
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line === '*** Begin Patch' || line === '*** End Patch' || line === '*** End of File') {
      flushHunk()
      continue
    }
    const updateMatch = V4A_UPDATE_RE.exec(line)
    if (updateMatch) {
      flushHunk()
      currentFile = { kind: 'update', path: updateMatch[1], hunks: [] }
      files.push(currentFile)
      continue
    }
    const addMatch = V4A_ADD_RE.exec(line)
    if (addMatch) {
      flushHunk()
      currentFile = { kind: 'add', path: addMatch[1], addedLines: [] }
      files.push(currentFile)
      continue
    }
    const deleteMatch = V4A_DELETE_RE.exec(line)
    if (deleteMatch) {
      flushHunk()
      currentFile = { kind: 'delete', path: deleteMatch[1], deletedLines: [] }
      files.push(currentFile)
      continue
    }
    const moveMatch = V4A_MOVE_RE.exec(line)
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
      const headerMatch = UNIFIED_HUNK_LINE_RE.exec(line)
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
