import { isToolUIPart } from 'ai'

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
import { isToolCallError, getToolCallRawOutput } from '@renderer/components/chat/messages/tools/model/toolCallView'
import { projectFileEdits, loadRecordedEdits, getCanonicalDiffBlocks } from '@renderer/services/agentDiff'
import { messagePartsAt, type MessagePartRows } from '@renderer/utils/message/messagePartRows'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'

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
  partial: boolean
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
  partial?: boolean
  loadHunks?: () => Promise<DiffFileHunk[]>
}

export interface AgentSessionTurnDiffModel {
  partial: boolean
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
  partial: string
  sessionAll: string
  turnLabel: (turnNumber: number, filesCount: number) => string
  emptyMessage: string
}

export interface BuiltInSessionDiffSourceOptions {
  readWorkspaceFile?: (filePath: string) => Promise<string | null>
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
  visible: boolean
  partial: boolean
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
  stats: { additions: number; deletions: number } | null,
  visible: boolean
): void {
  const additions = stats?.additions ?? 0
  const deletions = stats?.deletions ?? 0
  const existing = map.get(displayPath)
  if (!existing) {
    map.set(displayPath, {
      visible,
      path: displayPath,
      partial: !stats,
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
  existing.visible ||= visible
  existing.partial ||= !stats
  existing.hunks.push(...hunks)
  existing.additions += additions
  existing.deletions += deletions
}

function finalizeFileMap(map: Map<string, MutableFileAccumulator>): {
  partial: boolean
  files: DiffFileSummary[]
  fileHunks: ReadonlyMap<string, DiffFileHunk[]>
  totalAdditions: number
  totalDeletions: number
} {
  const files: DiffFileSummary[] = []
  const fileHunks = new Map<string, DiffFileHunk[]>()
  let totalAdditions = 0
  let totalDeletions = 0

  let partial = false
  for (const entry of map.values()) {
    partial ||= entry.partial
    if (!entry.visible) continue
    const fingerprint = `${entry.path}:${entry.kind}:${entry.additions}:${entry.deletions}:${entry.hunks.length}:${entry.partial}`
    files.push({
      path: entry.path,
      ...(entry.partial && { partial: true }),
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

  return { partial, files, fileHunks, totalAdditions, totalDeletions }
}

// The footer only needs a single turn. Immutable row identity invalidates replaced and paged parts.
const turnCache = new WeakMap<readonly CherryMessagePart[], ReturnType<typeof projectTurn>>()

function projectTurn(turnId: string, parts: readonly CherryMessagePart[], workspacePath?: string | null) {
  const toolDiffById = new Map<string, AgentToolDiffEntry>()
  const fileTimeline = new Map<string, AgentFileEditStep[]>()
  const turnMap = new Map<string, MutableFileAccumulator>()
  const toolCallIds: string[] = []

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (!isToolUIPart(part as never)) continue
    const view = projectToolCall(part, `${turnId}:tool:${i}`)
    if (!view || isToolCallError(view) || view.execution.phase !== 'done') continue

    const payloads = projectFileEdits(view.canonical, view.identity.displayName || view.identity.wireName, view.input)
    if (payloads.length === 0) continue

    const toolMap = new Map<string, MutableFileAccumulator>()
    for (const payload of payloads) {
      const displayPath = normalizeDiffDisplayPath(payload.filePath, workspacePath)
      const visible = Boolean(payload.hunks.length || payload.partial || payload.inOutput)
      for (const map of [toolMap, turnMap]) {
        appendFileEdit(map, displayPath, payload.changeKind, payload.hunks, payload.stats, visible)
      }
      const list = fileTimeline.get(displayPath) ?? []
      const output = payload.inOutput ? getToolCallRawOutput(view) : undefined
      list.push({
        turnId,
        toolCallId: view.id,
        changeKind: payload.changeKind,
        hunks: payload.hunks,
        partial: payload.partial,
        ...(payload.inOutput && { loadHunks: () => loadRecordedEdits(output) })
      })
      fileTimeline.set(displayPath, list)
    }

    const finalizedTool = finalizeFileMap(toolMap)
    if (finalizedTool.files.length === 0) continue

    const primaryFile = finalizedTool.files[0]
    toolDiffById.set(view.id, {
      toolCallId: view.id,
      turnId,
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

  const finalizedTurn = finalizeFileMap(turnMap)

  const fingerprint = [
    turnId,
    finalizedTurn.partial,
    finalizedTurn.totalAdditions,
    finalizedTurn.totalDeletions,
    toolCallIds.join(','),
    finalizedTurn.files.map((f) => f.fingerprint).join('|')
  ].join('::')

  const summary = {
    turnId,
    partial: finalizedTurn.partial,
    files: finalizedTurn.files,
    fileHunks: finalizedTurn.fileHunks,
    totalAdditions: finalizedTurn.totalAdditions,
    totalDeletions: finalizedTurn.totalDeletions,
    toolCallIds,
    fingerprint
  }

  return { turnId, workspacePath, summary, toolDiffById, fileTimeline, turnMap }
}

function readTurn(turnId: string, parts: readonly CherryMessagePart[], workspacePath?: string | null) {
  const cached = turnCache.get(parts)
  if (cached && cached.turnId === turnId && cached.workspacePath === workspacePath) return cached
  const turn = projectTurn(turnId, parts, workspacePath)
  turnCache.set(parts, turn)
  return turn
}

export function getTurnDiffSummary(turnId: string, parts: readonly CherryMessagePart[], workspacePath?: string | null) {
  const { summary } = readTurn(turnId, parts, workspacePath)
  return summary.files.length ? summary : undefined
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
    const turn = readTurn(message.id, parts, workspacePath)
    for (const entry of turn.turnMap.values()) {
      appendFileEdit(sessionMap, entry.path, entry.kind, entry.hunks, entry, entry.visible)
      if (entry.partial) sessionMap.get(entry.path)!.partial = true
    }
    for (const [path, steps] of turn.fileTimeline) {
      const list = fileTimeline.get(path) ?? []
      list.push(...steps)
      fileTimeline.set(path, list)
    }
    for (const [id, tool] of turn.toolDiffById) toolDiffById.set(id, tool)
    if (!turn.summary.files.length) continue
    turnNumber++
    const summary = { ...turn.summary, turnNumber, label: `#${turnNumber}` }
    turns.push(summary)
    turnById.set(message.id, summary)
  }

  const finalizedSession = finalizeFileMap(sessionMap)
  return {
    partial: finalizedSession.partial,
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
  if (step.partial || !step.hunks.length) return null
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

  return { oldContents, newContents }
}

function formatDiffBadge(summary: AgentTurnDiffSummary | AgentSessionTurnDiffModel, partialLabel: string): string {
  const counts = `+${summary.totalAdditions} -${summary.totalDeletions}`
  if (!summary.partial) return counts
  return summary.totalAdditions || summary.totalDeletions ? `${partialLabel} ${counts}` : partialLabel
}

async function resolveFileSteps(
  model: AgentSessionTurnDiffModel,
  scopeId: string,
  path: string,
  signal: AbortSignal | undefined,
  includeLater: boolean
) {
  const steps = model.fileTimeline.get(path) ?? []
  const bounds = resolveScopeStepBounds(steps, scopeId)
  if (!bounds) return []
  const selected = steps.slice(bounds.startIdx, includeLater ? undefined : bounds.endIdx + 1)
  for (const [index, step] of selected.entries()) {
    signal?.throwIfAborted()
    if (includeLater && step.partial) return []
    if (step.loadHunks) selected[index] = { ...step, hunks: await step.loadHunks() }
  }
  return selected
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
          loadFileContents: async (ctx: AgentDiffSourceContext, scopeId: string, file: DiffFileSummary) => {
            if (file.binary || file.kind === 'deleted') return null
            const steps = await resolveFileSteps(model, scopeId, file.path, ctx.signal, true)
            if (!steps.length || steps.some((step) => step.partial || !step.hunks.length)) return null
            ctx.signal?.throwIfAborted()
            const diskContent = await readWorkspaceFile(file.path)
            if (diskContent === null || diskContent.includes('\0')) return null
            return reconstructScopedFileContents(
              { ...model, fileTimeline: new Map([[file.path, steps]]) },
              scopeId,
              file.path,
              diskContent
            )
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
          badge: formatDiffBadge(model, labels.partial),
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
          badge: formatDiffBadge(turn, labels.partial),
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
    loadFileDiff: async (ctx, scopeId, file): Promise<DiffFileContent> => {
      const steps = await resolveFileSteps(model, scopeId, file.path, ctx.signal, false)
      const hunks = steps.flatMap((step) => step.hunks)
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
