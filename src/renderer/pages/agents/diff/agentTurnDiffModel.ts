import { isToolUIPart } from 'ai'

import type {
  AgentDiffSourceContribution,
  DiffFileChangeKind,
  DiffFileContent,
  DiffFileHunk,
  DiffFileSummary,
  DiffScopeDescriptor
} from '@cherrystudio/plugin-sdk/ui/agent'
import { projectToolCall } from '@renderer/components/chat/messages/tools/model/projectToolCall'
import { isToolCallError, type ToolCallView } from '@renderer/components/chat/messages/tools/model/toolCallView'
import { AgentToolsType } from '@renderer/components/chat/messages/tools/shared/agentToolTypes'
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

export interface AgentSessionTurnDiffModel {
  sessionFiles: DiffFileSummary[]
  sessionFileHunks: ReadonlyMap<string, DiffFileHunk[]>
  turns: readonly AgentTurnDiffSummary[]
  turnById: ReadonlyMap<string, AgentTurnDiffSummary>
  toolDiffById: ReadonlyMap<string, AgentToolDiffEntry>
  totalAdditions: number
  totalDeletions: number
}

export interface BuiltInSessionDiffLabels {
  sessionAll: string
  turnLabel: (turnNumber: number, filesCount: number) => string
  emptyMessage: string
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
  toolKind: 'edit' | 'multi_edit' | 'write'
  hunks: DiffFileHunk[]
}

function extractEditPayload(view: ToolCallView): ExtractedEditPayload | null {
  const canonical = view.canonical
  if (canonical) {
    if (canonical.kind === 'edit') {
      const filePath = canonical.filePath?.trim()
      if (!filePath) return null
      const hunks: DiffFileHunk[] = canonical.hunks?.length
        ? canonical.hunks.map((h) => ({ oldString: h.oldString ?? '', newString: h.newString ?? '' }))
        : canonical.oldString !== undefined || canonical.newString !== undefined
          ? [{ oldString: canonical.oldString ?? '', newString: canonical.newString ?? '' }]
          : []
      return hunks.length ? { filePath, toolKind: 'edit', hunks } : null
    }
    if (canonical.kind === 'multi_edit') {
      const filePath = canonical.filePath?.trim()
      if (!filePath) return null
      const hunks = canonical.edits.map((entry) => ({
        oldString: entry.oldString ?? '',
        newString: entry.newString ?? ''
      }))
      return hunks.length ? { filePath, toolKind: 'multi_edit', hunks } : null
    }
    if (canonical.kind === 'write') {
      const filePath = canonical.filePath?.trim()
      if (!filePath || canonical.content === undefined) return null
      return {
        filePath,
        toolKind: 'write',
        hunks: [{ oldString: '', newString: canonical.content }]
      }
    }
    return null
  }

  if (!isPlainRecord(view.input)) return null
  const name = view.identity.displayName || view.identity.wireName
  if (name === AgentToolsType.Edit) {
    const filePath = typeof view.input.file_path === 'string' ? view.input.file_path.trim() : ''
    if (!filePath) return null
    const oldString = typeof view.input.old_string === 'string' ? view.input.old_string : ''
    const newString = typeof view.input.new_string === 'string' ? view.input.new_string : ''
    if (view.input.old_string === undefined && view.input.new_string === undefined) return null
    return { filePath, toolKind: 'edit', hunks: [{ oldString, newString }] }
  }
  if (name === AgentToolsType.MultiEdit) {
    const filePath = typeof view.input.file_path === 'string' ? view.input.file_path.trim() : ''
    if (!filePath || !Array.isArray(view.input.edits)) return null
    const hunks: DiffFileHunk[] = []
    for (const item of view.input.edits) {
      if (!isPlainRecord(item)) continue
      hunks.push({
        oldString: typeof item.old_string === 'string' ? item.old_string : '',
        newString: typeof item.new_string === 'string' ? item.new_string : ''
      })
    }
    return hunks.length ? { filePath, toolKind: 'multi_edit', hunks } : null
  }
  if (name === AgentToolsType.Write) {
    const filePath = typeof view.input.file_path === 'string' ? view.input.file_path.trim() : ''
    if (!filePath || typeof view.input.content !== 'string') return null
    return {
      filePath,
      toolKind: 'write',
      hunks: [{ oldString: '', newString: view.input.content }]
    }
  }
  return null
}

/** Fast predicate for `useAgentToolParts` so streaming text/shell chunks skip diff rebuilds. */
export function isAgentDiffToolPart(part: CherryMessagePart): boolean {
  if (!isToolUIPart(part as never)) return false
  const view = projectToolCall(part)
  if (!view) return false
  if (view.canonical) {
    return view.canonical.kind === 'edit' || view.canonical.kind === 'multi_edit' || view.canonical.kind === 'write'
  }
  const name = view.identity.displayName || view.identity.wireName
  return name === AgentToolsType.Edit || name === AgentToolsType.MultiEdit || name === AgentToolsType.Write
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
  toolKind: ExtractedEditPayload['toolKind'],
  hunks: readonly DiffFileHunk[],
  additions: number,
  deletions: number
): void {
  const existing = map.get(displayPath)
  if (!existing) {
    map.set(displayPath, {
      path: displayPath,
      kind: toolKind === 'write' ? 'added' : 'modified',
      hunks: [...hunks],
      additions,
      deletions
    })
    return
  }
  // Subsequent edits to a file written earlier in the same scope remain 'added'; edits to existing files stay 'modified'.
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

      const payload = extractEditPayload(view)
      if (!payload) continue

      const displayPath = normalizeDiffDisplayPath(payload.filePath, workspacePath)
      let additions = 0
      let deletions = 0
      for (const hunk of payload.hunks) {
        const delta = computeHunkLineStats(hunk.oldString ?? '', hunk.newString ?? '')
        additions += delta.additions
        deletions += delta.deletions
      }

      const kind: DiffFileChangeKind = payload.toolKind === 'write' ? 'added' : 'modified'
      toolDiffById.set(view.id, {
        toolCallId: view.id,
        turnId: message.id,
        filePath: payload.filePath,
        displayPath,
        kind,
        hunks: payload.hunks,
        additions,
        deletions
      })
      toolCallIds.push(view.id)
      appendFileEdit(turnMap, displayPath, payload.toolKind, payload.hunks, additions, deletions)
      appendFileEdit(sessionMap, displayPath, payload.toolKind, payload.hunks, additions, deletions)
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
    totalAdditions: finalizedSession.totalAdditions,
    totalDeletions: finalizedSession.totalDeletions
  }
}

function formatDiffBadge(additions: number, deletions: number): string {
  return `+${additions} -${deletions}`
}

export function createBuiltInSessionDiffSource(
  model: AgentSessionTurnDiffModel,
  labels: BuiltInSessionDiffLabels
): AgentDiffSourceContribution {
  return {
    id: 'host.session-turns',
    order: 100,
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
        if (!entry) return []
        return [
          {
            path: entry.displayPath,
            previousPath: null,
            kind: entry.kind,
            additions: entry.additions,
            deletions: entry.deletions,
            binary: false,
            fingerprint: `${entry.toolCallId}:${entry.displayPath}`
          }
        ]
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
        if (entry && entry.displayPath === file.path) {
          hunks = entry.hunks
        }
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
