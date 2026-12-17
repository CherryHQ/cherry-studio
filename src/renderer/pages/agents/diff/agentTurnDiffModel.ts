import { isToolUIPart } from 'ai'

import { type CanonicalToolCall, type ToolContentBlock } from '@cherrystudio/agent-runtime/tools'
import type {
  AgentDiffSourceContext,
  AgentDiffSourceContribution,
  DiffFileChangeKind,
  DiffFileContent,
  DiffFileFullContents,
  DiffFileHunk,
  DiffFileSummary,
  DiffScopeDescriptor
} from '@cherrystudio/plugin-sdk/ui/agent'
import { projectToolCall } from '@renderer/components/chat/messages/tools/model/projectToolCall'
import { isToolCallError, type ToolCallView } from '@renderer/components/chat/messages/tools/model/toolCallView'
import { messagePartsAt, type MessagePartRows } from '@renderer/utils/message/messagePartRows'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'
import { isPlainRecord } from '@shared/utils/type'

export const SESSION_ALL_SCOPE_ID = 'session:all'
export const TURN_SCOPE_PREFIX = 'turn:'
export const TOOL_CALL_SCOPE_PREFIX = 'tool-call:'

export interface AgentToolDiffEntry {
  toolCallId: string
  turnId: string
  filePath: string
  displayPath: string
  kind: DiffFileChangeKind
  hunks: DiffFileHunk[]
  additions: number
  deletions: number
  files: DiffFileSummary[]
  fileHunks: ReadonlyMap<string, DiffFileHunk[]>
}

export interface AgentTurnDiffSummary {
  turnId: string
  turnNumber: number
  label: string
  files: DiffFileSummary[]
  fileHunks: ReadonlyMap<string, DiffFileHunk[]>
  totalAdditions: number
  totalDeletions: number
  toolCallIds: readonly string[]
  fingerprint: string
}

export interface AgentFileEditStep {
  turnId: string
  toolCallId: string
  changeKind: DiffFileChangeKind
  hunks: readonly DiffFileHunk[]
  replaceAll?: boolean
}

export interface AgentSessionTurnDiffModel {
  sessionFiles: DiffFileSummary[]
  sessionFileHunks: ReadonlyMap<string, DiffFileHunk[]>
  turns: readonly AgentTurnDiffSummary[]
  turnById: ReadonlyMap<string, AgentTurnDiffSummary>
  toolDiffById: ReadonlyMap<string, AgentToolDiffEntry>
  fileTimeline: ReadonlyMap<string, readonly AgentFileEditStep[]>
  totalAdditions: number
  totalDeletions: number
}

export interface BuiltInSessionDiffLabels {
  sessionAll: string
  turnLabel: (turnNumber: number, filesCount: number) => string
  emptyMessage: string
}

export interface BuiltInSessionDiffSourceOptions {
  readWorkspaceFile?: (filePath: string) => Promise<string | null>
}

const MAX_LCS_CELLS = 2_000_000

function splitNormalizedLines(text: string): string[] {
  if (!text) return []
  const normalized = text.replace(/\r\n/g, '\n')
  return normalized.endsWith('\n') ? normalized.slice(0, -1).split('\n') : normalized.split('\n')
}

function countMultisetOverlap(oldSlice: readonly string[], newSlice: readonly string[]): number {
  const counts = new Map<string, number>()
  for (const line of oldSlice) {
    counts.set(line, (counts.get(line) ?? 0) + 1)
  }
  let matched = 0
  for (const line of newSlice) {
    const remaining = counts.get(line) ?? 0
    if (remaining > 0) {
      counts.set(line, remaining - 1)
      matched++
    }
  }
  return matched
}

function computeLcsLength(oldSlice: readonly string[], newSlice: readonly string[]): number {
  const m = oldSlice.length
  const n = newSlice.length
  if (m === 0 || n === 0) return 0
  if (m * n > MAX_LCS_CELLS) {
    return countMultisetOverlap(oldSlice, newSlice)
  }
  const prev = new Uint32Array(n + 1)
  const curr = new Uint32Array(n + 1)
  for (let i = 1; i <= m; i++) {
    const a = oldSlice[i - 1]
    for (let j = 1; j <= n; j++) {
      curr[j] = a === newSlice[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], curr[j - 1])
    }
    prev.set(curr)
    curr.fill(0)
  }
  return prev[n]
}

export function computeHunkLineStats(oldString: string, newString: string): { additions: number; deletions: number } {
  if (oldString === newString) return { additions: 0, deletions: 0 }
  const oldLines = splitNormalizedLines(oldString)
  const newLines = splitNormalizedLines(newString)
  if (oldLines.length === 0) return { additions: newLines.length, deletions: 0 }
  if (newLines.length === 0) return { additions: 0, deletions: oldLines.length }

  let prefix = 0
  const minLen = Math.min(oldLines.length, newLines.length)
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++
  }

  let suffix = 0
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++
  }

  const oldSlice = oldLines.slice(prefix, oldLines.length - suffix)
  const newSlice = newLines.slice(prefix, newLines.length - suffix)
  const lcs = computeLcsLength(oldSlice, newSlice)
  return {
    additions: newSlice.length - lcs,
    deletions: oldSlice.length - lcs
  }
}

export function normalizeDiffDisplayPath(rawPath: string, workspacePath?: string | null): string {
  const cleanFile = rawPath.trim().replace(/\\/g, '/')
  if (!workspacePath?.trim()) return cleanFile
  const cleanRoot = workspacePath.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (!cleanRoot) return cleanFile

  // Windows drive prefixes may differ only in letter casing.
  const foldDrive = (p: string) => (/^[A-Za-z]:\//.test(p) ? `${p[0].toLowerCase()}${p.slice(1)}` : p)
  const comparableFile = foldDrive(cleanFile)
  const comparableRoot = foldDrive(cleanRoot)

  if (comparableFile === comparableRoot) return cleanFile
  if (comparableFile.startsWith(`${comparableRoot}/`)) {
    const relative = cleanFile.slice(cleanRoot.length + 1)
    return relative || cleanFile
  }
  return cleanFile
}

interface ExtractedEditPayload {
  filePath: string
  changeKind: DiffFileChangeKind
  hunks: DiffFileHunk[]
}

function toDiffHunk(hunk: {
  oldString?: string
  newString?: string
  oldStartLine?: number
  newStartLine?: number
}): DiffFileHunk {
  return {
    oldString: hunk.oldString ?? '',
    newString: hunk.newString ?? '',
    ...(hunk.oldStartLine !== undefined && hunk.oldStartLine >= 1 && { oldStartLine: hunk.oldStartLine }),
    ...(hunk.newStartLine !== undefined && hunk.newStartLine >= 1 && { newStartLine: hunk.newStartLine })
  }
}

export function getCanonicalDiffBlocks(
  canonical: CanonicalToolCall | undefined
): Extract<ToolContentBlock, { type: 'diff' }>[] {
  const target = canonical?.kind === 'custom' ? canonical.fallback : canonical
  if (target?.kind !== 'generic' || !Array.isArray(target.blocks)) return []
  return target.blocks.filter(
    (block): block is Extract<ToolContentBlock, { type: 'diff' }> =>
      block.type === 'diff' && Boolean(block.path?.trim())
  )
}

function collectLegacyEditsArray(edits: readonly unknown[]): DiffFileHunk[] {
  const hunks: DiffFileHunk[] = []
  for (const item of edits) {
    if (!isPlainRecord(item)) continue
    const oldRaw = item.old_string ?? item.oldText
    const newRaw = item.new_string ?? item.newText
    if (oldRaw === undefined && newRaw === undefined) continue
    hunks.push(
      toDiffHunk({
        oldString: typeof oldRaw === 'string' ? oldRaw : undefined,
        newString: typeof newRaw === 'string' ? newRaw : ''
      })
    )
  }
  return hunks
}

function extractEditPayloads(view: ToolCallView): ExtractedEditPayload[] {
  const canonical = view.canonical
  if (canonical) {
    if (canonical.kind === 'edit') {
      const filePath = canonical.filePath?.trim()
      if (!filePath) return []
      const hunks: DiffFileHunk[] = canonical.hunks?.length
        ? canonical.hunks.map((h) =>
            toDiffHunk({
              oldString: h.oldString,
              newString: h.newString,
              oldStartLine: h.oldStartLine,
              newStartLine: h.newStartLine
            })
          )
        : canonical.oldString !== undefined || canonical.newString !== undefined
          ? [
              toDiffHunk({
                oldString: canonical.oldString,
                newString: canonical.newString,
                oldStartLine: canonical.oldStartLine,
                newStartLine: canonical.newStartLine
              })
            ]
          : []
      return hunks.length ? [{ filePath, changeKind: 'modified', hunks }] : []
    }
    if (canonical.kind === 'multi_edit') {
      const filePath = canonical.filePath?.trim()
      if (!filePath) return []
      const hunks = canonical.edits.map((entry) =>
        toDiffHunk({
          oldString: entry.oldString,
          newString: entry.newString,
          oldStartLine: entry.oldStartLine,
          newStartLine: entry.newStartLine
        })
      )
      return hunks.length ? [{ filePath, changeKind: 'modified', hunks }] : []
    }
    if (canonical.kind === 'write') {
      const filePath = canonical.filePath?.trim()
      if (!filePath || canonical.content === undefined) return []
      return [
        {
          filePath,
          changeKind: 'added',
          hunks: [{ oldString: '', newString: canonical.content, newStartLine: 1 }]
        }
      ]
    }
    const diffBlocks = getCanonicalDiffBlocks(canonical)
    if (diffBlocks.length === 0) return []
    const blocksByPath = new Map<string, Extract<ToolContentBlock, { type: 'diff' }>[]>()
    for (const block of diffBlocks) {
      const targetPath = block.path.trim()
      const group = blocksByPath.get(targetPath)
      if (group) group.push(block)
      else blocksByPath.set(targetPath, [block])
    }
    return [...blocksByPath.entries()].map(([filePath, blocks]) => {
      const hunks = blocks.map((block) =>
        toDiffHunk({
          oldString: block.oldText ?? undefined,
          newString: block.newText,
          oldStartLine: block.oldStartLine,
          newStartLine: block.newStartLine
        })
      )
      const isAdded = hunks.every((h) => (h.oldString ?? '').length === 0 && (h.newString ?? '').length > 0)
      const isDeleted = hunks.every((h) => (h.oldString ?? '').length > 0 && (h.newString ?? '').length === 0)
      const changeKind: DiffFileChangeKind = isAdded ? 'added' : isDeleted ? 'deleted' : 'modified'
      return { filePath, changeKind, hunks }
    })
  }

  if (!isPlainRecord(view.input)) return []
  const lowerName = (view.identity.displayName || view.identity.wireName).toLowerCase()
  const filePath =
    typeof view.input.file_path === 'string'
      ? view.input.file_path.trim()
      : typeof view.input.path === 'string'
        ? view.input.path.trim()
        : ''
  if (!filePath) return []

  if (lowerName === 'edit') {
    if (Array.isArray(view.input.edits)) {
      const hunks = collectLegacyEditsArray(view.input.edits)
      return hunks.length ? [{ filePath, changeKind: 'modified', hunks }] : []
    }
    const oldRaw = view.input.old_string ?? view.input.oldText
    const newRaw = view.input.new_string ?? view.input.newText
    if (oldRaw === undefined && newRaw === undefined) return []
    return [
      {
        filePath,
        changeKind: 'modified',
        hunks: [
          toDiffHunk({
            oldString: typeof oldRaw === 'string' ? oldRaw : undefined,
            newString: typeof newRaw === 'string' ? newRaw : ''
          })
        ]
      }
    ]
  }
  if (lowerName === 'multiedit' || lowerName === 'multi_edit') {
    if (!Array.isArray(view.input.edits)) return []
    const hunks = collectLegacyEditsArray(view.input.edits)
    return hunks.length ? [{ filePath, changeKind: 'modified', hunks }] : []
  }
  if (lowerName === 'write') {
    if (typeof view.input.content !== 'string') return []
    return [
      {
        filePath,
        changeKind: 'added',
        hunks: [{ oldString: '', newString: view.input.content, newStartLine: 1 }]
      }
    ]
  }
  return []
}

/** Fast predicate for `useAgentToolParts` so streaming text/shell chunks skip diff rebuilds. */
export function isAgentDiffToolPart(part: CherryMessagePart): boolean {
  if (!isToolUIPart(part as never)) return false
  const view = projectToolCall(part)
  if (!view) return false
  if (view.canonical) {
    return (
      view.canonical.kind === 'edit' ||
      view.canonical.kind === 'multi_edit' ||
      view.canonical.kind === 'write' ||
      getCanonicalDiffBlocks(view.canonical).length > 0
    )
  }
  const lowerName = (view.identity.displayName || view.identity.wireName).toLowerCase()
  return lowerName === 'edit' || lowerName === 'multiedit' || lowerName === 'multi_edit' || lowerName === 'write'
}

interface MutableFileAccumulator {
  path: string
  kind: DiffFileChangeKind
  hunks: DiffFileHunk[]
  additions: number
  deletions: number
}

function appendFileEdit(
  map: Map<string, MutableFileAccumulator>,
  displayPath: string,
  changeKind: DiffFileChangeKind,
  hunks: readonly DiffFileHunk[],
  additions: number,
  deletions: number
): void {
  const existing = map.get(displayPath)
  if (!existing) {
    map.set(displayPath, {
      path: displayPath,
      kind: changeKind,
      hunks: [...hunks],
      additions,
      deletions
    })
    return
  }
  // Preserve `'added'` across follow-up edits unless explicitly deleted; existing files remain `'modified'`.
  if (changeKind === 'deleted') {
    existing.kind = 'deleted'
  }
  existing.hunks.push(...hunks)
  existing.additions += additions
  existing.deletions += deletions
}

function finalizeFileMap(map: Map<string, MutableFileAccumulator>): {
  files: DiffFileSummary[]
  fileHunks: ReadonlyMap<string, DiffFileHunk[]>
  totalAdditions: number
  totalDeletions: number
} {
  const files: DiffFileSummary[] = []
  const fileHunks = new Map<string, DiffFileHunk[]>()
  let totalAdditions = 0
  let totalDeletions = 0

  for (const entry of map.values()) {
    const fingerprint = `${entry.path}:${entry.kind}:${entry.additions}:${entry.deletions}:${entry.hunks.length}`
    files.push({
      path: entry.path,
      previousPath: null,
      kind: entry.kind,
      additions: entry.additions,
      deletions: entry.deletions,
      binary: false,
      fingerprint
    })
    fileHunks.set(entry.path, entry.hunks)
    totalAdditions += entry.additions
    totalDeletions += entry.deletions
  }

  return { files, fileHunks, totalAdditions, totalDeletions }
}

export function buildAgentSessionTurnDiffModel(
  messages: readonly CherryUIMessage[],
  partsByMessageId: MessagePartRows,
  workspacePath?: string | null
): AgentSessionTurnDiffModel {
  const sessionMap = new Map<string, MutableFileAccumulator>()
  const turns: AgentTurnDiffSummary[] = []
  const turnById = new Map<string, AgentTurnDiffSummary>()
  const toolDiffById = new Map<string, AgentToolDiffEntry>()
  const fileTimeline = new Map<string, AgentFileEditStep[]>()

  let turnNumber = 0
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    const parts = messagePartsAt(partsByMessageId, message.id) ?? message.parts ?? []
    const turnMap = new Map<string, MutableFileAccumulator>()
    const toolCallIds: string[] = []

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]
      if (!isToolUIPart(part as never)) continue
      const view = projectToolCall(part, `${message.id}:tool:${i}`)
      if (!view || isToolCallError(view) || view.execution.phase !== 'done') continue

      const payloads = extractEditPayloads(view)
      if (payloads.length === 0) continue

      const replaceAll =
        view.canonical?.kind === 'edit'
          ? Boolean(view.canonical.replaceAll)
          : Boolean(isPlainRecord(view.input) && view.input.replace_all)

      const toolMap = new Map<string, MutableFileAccumulator>()
      for (const payload of payloads) {
        const displayPath = normalizeDiffDisplayPath(payload.filePath, workspacePath)
        let additions = 0
        let deletions = 0
        for (const hunk of payload.hunks) {
          const delta = computeHunkLineStats(hunk.oldString ?? '', hunk.newString ?? '')
          additions += delta.additions
          deletions += delta.deletions
        }
        appendFileEdit(toolMap, displayPath, payload.changeKind, payload.hunks, additions, deletions)
        appendFileEdit(turnMap, displayPath, payload.changeKind, payload.hunks, additions, deletions)
        appendFileEdit(sessionMap, displayPath, payload.changeKind, payload.hunks, additions, deletions)
      }

      const finalizedTool = finalizeFileMap(toolMap)
      if (finalizedTool.files.length === 0) continue

      for (const fileEntry of finalizedTool.files) {
        const stepHunks = finalizedTool.fileHunks.get(fileEntry.path) ?? []
        const list = fileTimeline.get(fileEntry.path) ?? []
        list.push({
          turnId: message.id,
          toolCallId: view.id,
          changeKind: fileEntry.kind,
          hunks: stepHunks,
          replaceAll
        })
        fileTimeline.set(fileEntry.path, list)
      }

      const primaryFile = finalizedTool.files[0]
      toolDiffById.set(view.id, {
        toolCallId: view.id,
        turnId: message.id,
        filePath: payloads[0].filePath,
        displayPath: primaryFile.path,
        kind: primaryFile.kind,
        hunks: finalizedTool.fileHunks.get(primaryFile.path) ?? [],
        additions: finalizedTool.totalAdditions,
        deletions: finalizedTool.totalDeletions,
        files: finalizedTool.files,
        fileHunks: finalizedTool.fileHunks
      })
      toolCallIds.push(view.id)
    }

    if (turnMap.size === 0) continue

    turnNumber += 1
    const finalizedTurn = finalizeFileMap(turnMap)
    const fingerprint = [
      message.id,
      finalizedTurn.totalAdditions,
      finalizedTurn.totalDeletions,
      toolCallIds.join(','),
      finalizedTurn.files.map((f) => f.fingerprint).join('|')
    ].join('::')

    const summary: AgentTurnDiffSummary = {
      turnId: message.id,
      turnNumber,
      label: `#${turnNumber}`,
      files: finalizedTurn.files,
      fileHunks: finalizedTurn.fileHunks,
      totalAdditions: finalizedTurn.totalAdditions,
      totalDeletions: finalizedTurn.totalDeletions,
      toolCallIds,
      fingerprint
    }
    turns.push(summary)
    turnById.set(message.id, summary)
  }

  const finalizedSession = finalizeFileMap(sessionMap)
  return {
    sessionFiles: finalizedSession.files,
    sessionFileHunks: finalizedSession.fileHunks,
    turns,
    turnById,
    toolDiffById,
    fileTimeline,
    totalAdditions: finalizedSession.totalAdditions,
    totalDeletions: finalizedSession.totalDeletions
  }
}

function replaceUniqueMatch(content: string, needle: string, replacement: string, requireEof = false): string | null {
  if (!needle) return null
  const first = content.indexOf(needle)
  if (first === -1) return null
  if (content.indexOf(needle, first + 1) !== -1) return null
  if (requireEof && first + needle.length !== content.length) return null
  return `${content.slice(0, first)}${replacement}${content.slice(first + needle.length)}`
}

function reverseHunk(
  content: string,
  hunk: DiffFileHunk,
  changeKind: DiffFileChangeKind,
  isOnlyHunkInStep: boolean
): string | null {
  const oldString = hunk.oldString ?? ''
  const newString = hunk.newString ?? ''
  if (oldString === newString) return content

  if (oldString === '') {
    if (changeKind === 'added' && isOnlyHunkInStep) {
      const normalizedContent = content.replace(/\r\n/g, '\n')
      const normalizedNew = newString.replace(/\r\n/g, '\n')
      if (
        normalizedContent === normalizedNew ||
        normalizedContent.replace(/\n$/, '') === normalizedNew.replace(/\n$/, '')
      ) {
        return ''
      }
      return null
    }
    return replaceUniqueMatch(content, newString, '')
  }

  if (newString === '') {
    return content === '' ? oldString : null
  }

  const exact = replaceUniqueMatch(content, newString, oldString)
  if (exact !== null) return exact

  const hasCrlfMismatch = content.includes('\r\n') && !newString.includes('\r\n')
  if (hasCrlfMismatch) {
    const adaptedNew = newString.replace(/\n/g, '\r\n')
    const adaptedOld = oldString.includes('\r\n') ? oldString : oldString.replace(/\n/g, '\r\n')
    const crlfMatch = replaceUniqueMatch(content, adaptedNew, adaptedOld)
    if (crlfMatch !== null) return crlfMatch
  }

  if (newString.endsWith('\n')) {
    const trimmedNew = newString.slice(0, -1)
    const trimmedOld = oldString.endsWith('\n') ? oldString.slice(0, -1) : oldString
    const eofMatch = replaceUniqueMatch(content, trimmedNew, trimmedOld, true)
    if (eofMatch !== null) return eofMatch

    if (hasCrlfMismatch) {
      const adaptedTrimmedNew = trimmedNew.replace(/\n/g, '\r\n')
      const adaptedTrimmedOld = trimmedOld.includes('\r\n') ? trimmedOld : trimmedOld.replace(/\n/g, '\r\n')
      const crlfEofMatch = replaceUniqueMatch(content, adaptedTrimmedNew, adaptedTrimmedOld, true)
      if (crlfEofMatch !== null) return crlfEofMatch
    }
  }

  return null
}

function unwindStep(content: string, step: AgentFileEditStep): string | null {
  if (step.replaceAll) return null
  let next = content
  for (let i = step.hunks.length - 1; i >= 0; i--) {
    const reversed = reverseHunk(next, step.hunks[i], step.changeKind, step.hunks.length === 1)
    if (reversed === null) return null
    next = reversed
  }
  return next
}

function resolveScopeStepBounds(
  steps: readonly AgentFileEditStep[],
  scopeId: string
): { startIdx: number; endIdx: number } | null {
  if (steps.length === 0) return null
  if (scopeId === SESSION_ALL_SCOPE_ID) {
    return { startIdx: 0, endIdx: steps.length - 1 }
  }
  if (scopeId.startsWith(TURN_SCOPE_PREFIX)) {
    const turnId = scopeId.slice(TURN_SCOPE_PREFIX.length)
    let startIdx = -1
    let endIdx = -1
    for (let i = 0; i < steps.length; i++) {
      if (steps[i].turnId !== turnId) continue
      if (startIdx === -1) startIdx = i
      endIdx = i
    }
    return startIdx === -1 ? null : { startIdx, endIdx }
  }
  if (scopeId.startsWith(TOOL_CALL_SCOPE_PREFIX)) {
    const toolCallId = scopeId.slice(TOOL_CALL_SCOPE_PREFIX.length)
    const idx = steps.findIndex((step) => step.toolCallId === toolCallId)
    return idx === -1 ? null : { startIdx: idx, endIdx: idx }
  }
  return null
}

/**
 * Reconstructs before/after full file contents for a scoped diff by walking recorded tool-call edits
 * backwards from the current workspace file. Returns `null` when any edit is ambiguous or diverges.
 */
export function reconstructScopedFileContents(
  model: AgentSessionTurnDiffModel,
  scopeId: string,
  filePath: string,
  currentDiskContent: string
): DiffFileFullContents | null {
  const steps = model.fileTimeline.get(filePath)
  if (!steps?.length) return null
  const bounds = resolveScopeStepBounds(steps, scopeId)
  if (!bounds) return null

  let newContents = currentDiskContent
  for (let i = steps.length - 1; i > bounds.endIdx; i--) {
    const unwound = unwindStep(newContents, steps[i])
    if (unwound === null) return null
    newContents = unwound
  }

  let oldContents = newContents
  for (let i = bounds.endIdx; i >= bounds.startIdx; i--) {
    const unwound = unwindStep(oldContents, steps[i])
    if (unwound === null) return null
    oldContents = unwound
  }

  return oldContents === newContents ? null : { oldContents, newContents }
}

function formatDiffBadge(additions: number, deletions: number): string {
  return `+${additions} -${deletions}`
}

export function createBuiltInSessionDiffSource(
  model: AgentSessionTurnDiffModel,
  labels: BuiltInSessionDiffLabels,
  options?: BuiltInSessionDiffSourceOptions
): AgentDiffSourceContribution {
  const readWorkspaceFile = options?.readWorkspaceFile
  return {
    id: 'host.session-turns',
    order: 100,
    ...(readWorkspaceFile
      ? {
          loadFileContents: async (_ctx: AgentDiffSourceContext, scopeId: string, file: DiffFileSummary) => {
            if (file.binary || file.kind === 'deleted') return null
            const diskContent = await readWorkspaceFile(file.path)
            if (diskContent === null || diskContent.includes('\0')) return null
            return reconstructScopedFileContents(model, scopeId, file.path, diskContent)
          }
        }
      : undefined),
    listScopes: () => {
      if (model.sessionFiles.length === 0) return []
      const scopes: DiffScopeDescriptor[] = [
        {
          id: SESSION_ALL_SCOPE_ID,
          kind: 'turn',
          group: 'session',
          label: labels.sessionAll,
          badge: formatDiffBadge(model.totalAdditions, model.totalDeletions),
          emptyMessage: labels.emptyMessage
        }
      ]
      for (let i = model.turns.length - 1; i >= 0; i--) {
        const turn = model.turns[i]
        scopes.push({
          id: `${TURN_SCOPE_PREFIX}${turn.turnId}`,
          kind: 'turn',
          group: 'session',
          label: labels.turnLabel(turn.turnNumber, turn.files.length),
          badge: formatDiffBadge(turn.totalAdditions, turn.totalDeletions),
          emptyMessage: labels.emptyMessage
        })
      }
      return scopes
    },
    listFiles: async (_ctx, scopeId) => {
      if (scopeId === SESSION_ALL_SCOPE_ID) return [...model.sessionFiles]
      if (scopeId.startsWith(TURN_SCOPE_PREFIX)) {
        const turnId = scopeId.slice(TURN_SCOPE_PREFIX.length)
        return [...(model.turnById.get(turnId)?.files ?? [])]
      }
      if (scopeId.startsWith(TOOL_CALL_SCOPE_PREFIX)) {
        const toolCallId = scopeId.slice(TOOL_CALL_SCOPE_PREFIX.length)
        const entry = model.toolDiffById.get(toolCallId)
        return entry ? [...entry.files] : []
      }
      return []
    },
    loadFileDiff: async (_ctx, scopeId, file): Promise<DiffFileContent> => {
      let hunks: DiffFileHunk[] = []
      if (scopeId === SESSION_ALL_SCOPE_ID) {
        hunks = model.sessionFileHunks.get(file.path) ?? []
      } else if (scopeId.startsWith(TURN_SCOPE_PREFIX)) {
        const turnId = scopeId.slice(TURN_SCOPE_PREFIX.length)
        hunks = model.turnById.get(turnId)?.fileHunks.get(file.path) ?? []
      } else if (scopeId.startsWith(TOOL_CALL_SCOPE_PREFIX)) {
        const toolCallId = scopeId.slice(TOOL_CALL_SCOPE_PREFIX.length)
        const entry = model.toolDiffById.get(toolCallId)
        hunks = entry?.fileHunks.get(file.path) ?? []
      }
      return {
        format: 'hunks',
        path: file.path,
        previousPath: file.previousPath,
        kind: file.kind,
        binary: false,
        hunks,
        truncated: false
      }
    }
  }
}
