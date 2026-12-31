import { isToolUIPart } from 'ai'
import ignore from 'ignore'
import { Map as PersistentMap, OrderedMap, Set as PersistentSet } from 'immutable'

import type {
  DiffFileChangeKind,
  DiffFileContent,
  DiffFileFullContents,
  DiffFileHunk,
  DiffFileSummary,
  DiffScopeDescriptor
} from '@cherrystudio/protocol/ui/diff'
import { projectToolCall } from '@renderer/components/chat/messages/tools/model/projectToolCall'
import { isToolCallError, getToolCallRawOutput } from '@renderer/components/chat/messages/tools/model/toolCallView'
import { projectFileEdits, loadRecordedEdits, getCanonicalDiffBlocks } from '@renderer/services/agentDiff'
import type { AgentDiffSourceContext, AgentDiffSourceContribution } from '@renderer/utils/agentPluginSlots'
import { PartOverrides, messagePartsAt, type MessagePartRows } from '@renderer/utils/message/messagePartRows'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'

export const SESSION_ALL_SCOPE_ID = 'session:all'
export const TURN_SCOPE_PREFIX = 'turn:'
export const TOOL_CALL_SCOPE_PREFIX = 'tool-call:'

export interface AgentToolDiffEntry {
  changes: ReturnType<typeof projectFileEdits>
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
}

export interface AgentFileEditStep {
  turnId: string
  toolCallId: string
  changeKind: DiffFileChangeKind
  hunks: readonly DiffFileHunk[]
  partial?: boolean
  fullContent?: string
  loadHunks?: () => Promise<DiffFileHunk[]>
}

export interface AgentSessionTurnDiffModel {
  partial: boolean
  sessionFiles: DiffFileSummary[]
  sessionFileHunks: PersistentMap<string, DiffFileHunk[]>
  turns: readonly AgentTurnDiffSummary[]
  turnById: OrderedMap<string, AgentTurnDiffSummary>
  toolDiffById: PersistentMap<string, AgentToolDiffEntry>
  fileTimeline: PersistentMap<string, readonly AgentFileEditStep[]>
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

function cleanPath(value: string) {
  const path = value.trim().replace(/\\/g, '/')
  const root = /^(?:[A-Za-z]:\/|\/\/|\/)/.exec(path)?.[0] ?? ''
  const segments: string[] = []
  for (const segment of path.slice(root.length).split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..' && segments.length && segments.at(-1) !== '..') segments.pop()
    else segments.push(segment)
  }
  return root + segments.join('/')
}

export function normalizeDiffDisplayPath(rawPath: string, workspacePath?: string | null): string {
  const cleanFile = cleanPath(rawPath)
  if (!workspacePath?.trim()) return cleanFile
  const cleanRoot = cleanPath(workspacePath).replace(/\/+$/, '')
  if (!cleanRoot) return cleanFile

  // Windows drive prefixes may differ only in letter casing.
  const foldDrive = (p: string) => (/^[A-Za-z]:\//.test(p) ? `${p[0].toLowerCase()}${p.slice(1)}` : p)
  const comparableFile = foldDrive(cleanFile)
  const comparableRoot = foldDrive(cleanRoot)

  if (comparableFile === comparableRoot) return rawPath.trim().replace(/\\/g, '/')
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
  deferredTokens: string[]
}

function appendFileEdit(
  map: Map<string, MutableFileAccumulator>,
  displayPath: string,
  changeKind: DiffFileChangeKind,
  hunks: readonly DiffFileHunk[],
  stats: { additions: number; deletions: number } | null,
  visible: boolean,
  deferredTokens?: readonly string[]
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
      deletions,
      deferredTokens: deferredTokens ? [...deferredTokens] : []
    })
    return
  }
  // Preserve `'added'` across follow-up edits unless explicitly deleted; existing files remain `'modified'`.
  if (changeKind === 'deleted') {
    existing.kind = 'deleted'
  } else if (existing.kind === 'deleted' && changeKind === 'added') {
    existing.kind = 'modified'
  }
  existing.visible ||= visible
  existing.partial ||= !stats
  existing.hunks.push(...hunks)
  existing.additions += additions
  existing.deletions += deletions
  if (deferredTokens?.length) existing.deferredTokens.push(...deferredTokens)
}

function fnv1aHash(seed: number, text: string): number {
  let hash = seed >>> 0
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619) >>> 0
  }
  return hash
}

function computeHunksContentDigest(
  kind: DiffFileChangeKind,
  hunks: readonly DiffFileHunk[],
  partial: boolean,
  additions: number,
  deletions: number,
  deferredTokens: readonly string[]
): string {
  // Dual 32-bit FNV-1a hashes over inline hunks and deferred edit tokens keep digests pure and sensitive to all edits.
  let h1 = fnv1aHash(
    0x811c9dc5,
    `${kind}:${partial ? '1' : '0'}:${hunks.length}:${additions}:${deletions}:${deferredTokens.length}`
  )
  let h2 = fnv1aHash(0x01000193, `${hunks.length}:${deferredTokens.length}:${kind}:${additions}:${deletions}`)
  for (const hunk of hunks) {
    const oldPart = hunk.oldString ?? ''
    const newPart = hunk.newString ?? ''
    const meta = `${hunk.oldStartLine ?? ''}:${hunk.newStartLine ?? ''}:${oldPart.length}:${newPart.length}`
    h1 = fnv1aHash(h1, meta)
    h1 = fnv1aHash(h1, oldPart)
    h1 = fnv1aHash(h1, newPart)
    h2 = fnv1aHash(h2, newPart)
    h2 = fnv1aHash(h2, oldPart)
  }
  for (const token of deferredTokens) {
    h1 = fnv1aHash(h1, token)
    h2 = fnv1aHash(h2, token)
  }
  return `turn:${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`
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
    const fingerprint = `${entry.path}:${entry.kind}:${entry.additions}:${entry.deletions}:${entry.hunks.length}:${entry.deferredTokens.length}:${entry.partial}`
    const contentDigest = computeHunksContentDigest(
      entry.kind,
      entry.hunks,
      entry.partial,
      entry.additions,
      entry.deletions,
      entry.deferredTokens
    )
    files.push({
      path: entry.path,
      ...(entry.partial && { partial: true }),
      previousPath: null,
      kind: entry.kind,
      additions: entry.additions,
      deletions: entry.deletions,
      binary: false,
      fingerprint,
      contentDigest
    })
    fileHunks.set(entry.path, entry.hunks)
    totalAdditions += entry.additions
    totalDeletions += entry.deletions
  }

  return { partial, files, fileHunks, totalAdditions, totalDeletions }
}

// Plans and rows that the `cherry-file-tasks` skill hands to its script are not changes to the user's files.
// They lie in the data directory of the Agent, which is named after its ID.
const isFileTasksRequest = (filePath: string, agentId?: string) =>
  agentId !== undefined && filePath.replaceAll('\\', '/').includes(`/Agents/${agentId}/file-tasks/requests/`)

type ProjectedStep = AgentFileEditStep & { edit: object; output: unknown }

// Immutable row identity invalidates replaced and paged parts.
const turnCache = new WeakMap<readonly CherryMessagePart[], ReturnType<typeof projectTurn>>()

function projectTurn(
  turnId: string,
  parts: readonly CherryMessagePart[],
  workspacePath?: string | null,
  agentId?: string
) {
  const toolDiffById = new Map<string, AgentToolDiffEntry>()
  const fileTimeline = new Map<string, ProjectedStep[]>()
  const turnMap = new Map<string, MutableFileAccumulator>()
  const toolCallIds: string[] = []

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (!isToolUIPart(part as never)) continue
    const view = projectToolCall(part, `${turnId}:tool:${i}`)
    if (!view || isToolCallError(view) || view.execution.phase !== 'done') continue

    const payloads = projectFileEdits(view.canonical, view.identity.displayName || view.identity.wireName, view.input)
    if (payloads.every(({ filePath }) => isFileTasksRequest(filePath, agentId))) continue

    const toolMap = new Map<string, MutableFileAccumulator>()
    for (let payloadIdx = 0; payloadIdx < payloads.length; payloadIdx++) {
      const payload = payloads[payloadIdx]
      const displayPath = normalizeDiffDisplayPath(payload.filePath, workspacePath)
      const visible = Boolean(payload.hunks.length || payload.partial || payload.inOutput)
      const deferredTokens = payload.inOutput
        ? [
            `${turnId}:${view.id}:${payloadIdx}:${payload.changeKind}:${
              payload.stats ? `${payload.stats.additions}:${payload.stats.deletions}` : 'partial'
            }`
          ]
        : undefined
      for (const map of [toolMap, turnMap]) {
        appendFileEdit(map, displayPath, payload.changeKind, payload.hunks, payload.stats, visible, deferredTokens)
      }
      const list = fileTimeline.get(displayPath) ?? []
      const output = payload.inOutput ? getToolCallRawOutput(view) : undefined
      list.push({
        edit: payload,
        output,
        turnId,
        toolCallId: view.id,
        changeKind: payload.changeKind,
        hunks: payload.hunks,
        partial: payload.partial,
        fullContent:
          payload.fullContent ??
          (payload.changeKind === 'added' &&
          !payload.partial &&
          payload.hunks.length === 1 &&
          !payload.hunks[0].oldString
            ? payload.hunks[0].newString
            : undefined),
        ...(payload.inOutput && { loadHunks: () => loadRecordedEdits(output) })
      })
      fileTimeline.set(displayPath, list)
    }

    const finalizedTool = finalizeFileMap(toolMap)
    if (finalizedTool.files.length === 0) continue

    const primaryFile = finalizedTool.files[0]
    toolDiffById.set(view.id, {
      changes: payloads,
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

  const summary = {
    turnId,
    partial: finalizedTurn.partial,
    files: finalizedTurn.files,
    fileHunks: finalizedTurn.fileHunks,
    totalAdditions: finalizedTurn.totalAdditions,
    totalDeletions: finalizedTurn.totalDeletions,
    toolCallIds
  }

  return { turnId, parts, workspacePath, agentId, summary, toolDiffById, fileTimeline, turnMap }
}

function readTurn(
  turnId: string,
  parts: readonly CherryMessagePart[],
  workspacePath?: string | null,
  agentId?: string
) {
  const cached = turnCache.get(parts)
  if (cached && cached.turnId === turnId && cached.workspacePath === workspacePath && cached.agentId === agentId)
    return cached
  const turn = projectTurn(turnId, parts, workspacePath, agentId)
  turnCache.set(parts, turn)
  return turn
}

type ProjectedTurn = ReturnType<typeof projectTurn>

/** One active branch. Published snapshots and previously returned timelines stay immutable. */
export class SessionChangeIndex {
  private readonly rows = new Map<string, ProjectedTurn>()
  private readonly owners = new Map<string, Set<string>>()
  private readonly partialPaths = new Set<string>()
  private files = OrderedMap<string, DiffFileSummary>()
  private order = new Map<string, number>()
  private messages?: readonly CherryUIMessage[]
  private parts?: MessagePartRows
  private snapshot?: AgentSessionTurnDiffModel
  private readonly listeners = new Set<() => void>()
  private readonly keyedListeners = new Map<string, Set<() => void>>()
  private turnIds = PersistentSet<string>()
  readonly getTurnIds = () => this.turnIds

  readonly subscribeKey = (key: string, listener: () => void) => {
    const listeners = this.keyedListeners.get(key) ?? new Set()
    listeners.add(listener)
    this.keyedListeners.set(key, listeners)
    return () => {
      listeners.delete(listener)
      if (!listeners.size) this.keyedListeners.delete(key)
    }
  }
  private readonly pending = new Set<ProjectedTurn>()
  private hasOlder = false
  private generation = 0

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  readonly getSnapshot = () => this.snapshot
  readonly getToolChanges = (id: string) => this.snapshot?.toolDiffById.get(id)?.changes

  /** Releases retained messages, parts, and derived diff structures on session change or unmount. */
  dispose(): void {
    this.generation += 1
    this.rows.clear()
    this.owners.clear()
    this.partialPaths.clear()
    this.files = OrderedMap<string, DiffFileSummary>()
    this.order.clear()
    this.pending.clear()
    this.turnIds = PersistentSet<string>()
    this.messages = undefined
    this.parts = undefined
    this.snapshot = undefined
    this.hasOlder = false
  }

  private resolveCounts(row: ProjectedTurn) {
    const tasks = [...row.toolDiffById.values()].flatMap((entry) =>
      entry.changes.flatMap((change) => (change.resolveStats ? [change.resolveStats()] : []))
    )
    if (!tasks.length) return
    const generation = this.generation
    void Promise.all(tasks).then(() => {
      turnCache.delete(row.parts)
      if (this.generation !== generation || this.rows.get(row.turnId) !== row || !this.messages || !this.parts) return
      this.pending.add(row)
      this.reconcile(this.messages, this.parts, this.hasOlder)
    })
  }

  constructor(
    private readonly workspacePath?: string | null,
    readonly sessionId?: string,
    private readonly agentId?: string
  ) {}

  reconcile(messages: readonly CherryUIMessage[], parts: MessagePartRows, hasOlder = false): AgentSessionTurnDiffModel {
    this.hasOlder = hasOlder
    const previous = this.snapshot
    const dirty = new Set<string>()
    const affectedTools = new Set<string>()
    const changed = new Set<string>()
    const affectedTurns = new Set<string>()
    let renumber = false
    const update = (id: string, next?: ProjectedTurn) => {
      const old = this.rows.get(id)
      if (old === next) return
      if (old?.parts === next?.parts && !this.pending.size) return
      const retained = new Set<string>()
      if (old && next) {
        for (const [path, steps] of next.fileTimeline) {
          const prior = old.fileTimeline.get(path)
          if (
            prior?.length === steps.length &&
            steps.every(
              (step, i) =>
                step.toolCallId === prior[i].toolCallId &&
                step.edit === prior[i].edit &&
                step.output === prior[i].output
            )
          )
            retained.add(path)
        }
        if (retained.size) {
          const files = new Map(old.summary.files.map((file) => [file.path, file]))
          const reuse = (file: DiffFileSummary) => (retained.has(file.path) ? (files.get(file.path) ?? file) : file)
          const tools = new Map(next.toolDiffById)
          for (const [tool, entry] of tools) {
            const before = old.toolDiffById.get(tool)
            if (before?.changes === entry.changes && entry.files.every((file) => retained.has(file.path)))
              tools.set(tool, before)
          }
          next = { ...next, toolDiffById: tools, summary: { ...next.summary, files: next.summary.files.map(reuse) } }
        }
      }
      affectedTurns.add(id)
      if (old?.summary.files.length && !next?.summary.files.length) renumber = true
      if (old) {
        for (const path of old.turnMap.keys()) {
          if (retained.has(path)) continue
          dirty.add(path)
          const owners = this.owners.get(path)!
          owners.delete(id)
          if (!owners.size) this.owners.delete(path)
        }
        for (const tool of old.toolDiffById.keys()) affectedTools.add(tool)
        this.rows.delete(id)
      }
      if (!next) return
      this.rows.set(id, next)
      this.resolveCounts(next)
      changed.add(id)
      for (const path of next.turnMap.keys()) {
        if (retained.has(path)) continue
        dirty.add(path)
        const owners = this.owners.get(path) ?? new Set<string>()
        owners.add(id)
        this.owners.set(path, owners)
      }
    }
    if (this.pending.size) {
      for (const row of this.pending)
        update(row.turnId, readTurn(row.turnId, row.parts, this.workspacePath, this.agentId))
      this.pending.clear()
    } else if (
      messages === this.messages &&
      parts instanceof PartOverrides &&
      this.parts instanceof PartOverrides &&
      parts.base === this.parts.base
    ) {
      for (const id of new Set([...parts.replacements.keys(), ...this.parts.replacements.keys()])) {
        const pos = this.order.get(id)
        if (pos !== undefined)
          update(id, readTurn(id, messagePartsAt(parts, id) ?? messages[pos].parts, this.workspacePath, this.agentId))
      }
    } else {
      const order = new Map<string, number>()
      for (const [pos, message] of messages.entries()) {
        if (message.role !== 'assistant') continue
        const id = message.id
        order.set(id, pos)
        update(id, readTurn(id, messagePartsAt(parts, id) ?? message.parts, this.workspacePath, this.agentId))
      }
      for (const id of this.rows.keys()) if (!order.has(id)) update(id)
      let last = -1
      for (const id of order.keys()) {
        const pos = this.order.get(id)
        if (pos === undefined) continue
        if (pos < last) {
          renumber = true
          for (const path of this.owners.keys()) dirty.add(path)
          break
        }
        last = pos
      }
      this.order = order
    }
    this.messages = messages
    this.parts = parts
    const partial = hasOlder || this.partialPaths.size > 0
    if (previous && !dirty.size && previous.partial === partial) return previous

    let toolDiffById = previous?.toolDiffById ?? PersistentMap<string, AgentToolDiffEntry>()
    for (const id of affectedTools) toolDiffById = toolDiffById.delete(id)
    let turnById = previous?.turnById ?? OrderedMap<string, AgentTurnDiffSummary>()
    const putTurn = (id: string, turnNumber: number) => {
      const summary = this.rows.get(id)!.summary
      const old = previous?.turnById.get(id)
      const entry =
        !changed.has(id) && old?.turnNumber === turnNumber ? old : { ...summary, turnNumber, label: `#${turnNumber}` }
      if (entry !== old) affectedTurns.add(id)
      turnById = turnById.set(id, entry)
    }
    for (const id of changed) {
      const row = this.rows.get(id)!
      for (const [tool, entry] of row.toolDiffById) toolDiffById = toolDiffById.set(tool, entry)
      if (!row.summary.files.length || renumber) continue
      const old = turnById.get(id)
      const last = turnById.last()
      if (!old && last && this.order.get(last.turnId)! > this.order.get(id)!) renumber = true
      else putTurn(id, old?.turnNumber ?? turnById.size + 1)
    }
    if (renumber) {
      turnById = OrderedMap()
      for (const id of this.order.keys()) if (this.rows.get(id)!.summary.files.length) putTurn(id, turnById.size + 1)
    }
    let fileTimeline = previous?.fileTimeline ?? PersistentMap<string, readonly AgentFileEditStep[]>()
    let sessionFileHunks = previous?.sessionFileHunks ?? PersistentMap<string, DiffFileHunk[]>()
    let totalAdditions = previous?.totalAdditions ?? 0
    let totalDeletions = previous?.totalDeletions ?? 0
    for (const path of dirty) {
      const old = this.files.get(path)
      totalAdditions -= old?.additions ?? 0
      totalDeletions -= old?.deletions ?? 0
      const owners = [...(this.owners.get(path) ?? [])].sort((a, b) => this.order.get(a)! - this.order.get(b)!)
      const steps: AgentFileEditStep[] = []
      const map = new Map<string, MutableFileAccumulator>()
      for (const id of owners) {
        const row = this.rows.get(id)!
        const entry = row.turnMap.get(path)!
        appendFileEdit(map, path, entry.kind, entry.hunks, entry, entry.visible, entry.deferredTokens)
        if (entry.partial) map.get(path)!.partial = true
        steps.push(...row.fileTimeline.get(path)!)
      }
      if (steps.length) fileTimeline = fileTimeline.set(path, steps)
      else fileTimeline = fileTimeline.delete(path)
      const result = finalizeFileMap(map)
      if (result.partial) this.partialPaths.add(path)
      else this.partialPaths.delete(path)
      if (result.files.length) {
        this.files = this.files.set(path, result.files[0])
        sessionFileHunks = sessionFileHunks.set(path, result.fileHunks.get(path)!)
        totalAdditions += result.totalAdditions
        totalDeletions += result.totalDeletions
      } else {
        this.files = this.files.delete(path)
        sessionFileHunks = sessionFileHunks.delete(path)
      }
    }
    const files = this.files
    let fileList: DiffFileSummary[] | undefined
    let turnList: AgentTurnDiffSummary[] | undefined
    this.snapshot = {
      partial: hasOlder || this.partialPaths.size > 0,
      get sessionFiles() {
        return (fileList ??= files.valueSeq().toArray())
      },
      sessionFileHunks,
      get turns() {
        return (turnList ??= turnById.valueSeq().toArray())
      },
      turnById,
      toolDiffById,
      fileTimeline,
      totalAdditions,
      totalDeletions
    }
    for (const id of affectedTurns) {
      this.turnIds = turnById.has(id) ? this.turnIds.add(id) : this.turnIds.delete(id)
      for (const tool of this.rows.get(id)?.toolDiffById.keys() ?? []) affectedTools.add(tool)
    }
    for (const id of affectedTurns) for (const notify of this.keyedListeners.get(TURN_SCOPE_PREFIX + id) ?? []) notify()
    for (const tool of affectedTools) {
      if (previous?.toolDiffById.get(tool)?.changes === toolDiffById.get(tool)?.changes) continue
      for (const notify of this.keyedListeners.get(TOOL_CALL_SCOPE_PREFIX + tool) ?? []) notify()
    }
    for (const notify of this.listeners) notify()
    return this.snapshot
  }
}

export function buildAgentSessionTurnDiffModel(
  messages: readonly CherryUIMessage[],
  partsByMessageId: MessagePartRows,
  workspacePath?: string | null
): AgentSessionTurnDiffModel {
  return new SessionChangeIndex(workspacePath).reconcile(messages, partsByMessageId)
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

  if (hunk.newStartLine && hunk.newStartLine > 0) {
    let offset = 0
    for (let line = 1; line < hunk.newStartLine; line++) {
      const newline = content.indexOf('\n', offset)
      if (newline < 0) return null
      offset = newline + 1
    }
    if (content.startsWith(newString, offset))
      return content.slice(0, offset) + oldString + content.slice(offset + newString.length)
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

function unwindStep(content: string, step: AgentFileEditStep, budget: { remaining: number }): string | null {
  if (step.partial || !step.hunks.length) return null
  let next = content
  for (let i = step.hunks.length - 1; i >= 0; i--) {
    const hunk = step.hunks[i]
    budget.remaining -= next.length + (hunk.oldString?.length ?? 0) + (hunk.newString?.length ?? 0)
    if (budget.remaining < 0) return null
    const reversed = reverseHunk(next, hunk, step.changeKind, step.hunks.length === 1)
    if (reversed === null || reversed.length > 512 * 1024) return null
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
    return idx === -1 ? null : { startIdx: idx, endIdx: steps.findLastIndex((step) => step.toolCallId === toolCallId) }
  }
  return null
}

/**
 * Reconstructs before/after full file contents for a scoped diff by walking recorded tool-call edits
 * backwards from the current workspace file. Returns `null` when any edit is ambiguous or diverges.
 */
export function reconstructScopedFileContents(
  model: Pick<AgentSessionTurnDiffModel, 'fileTimeline'>,
  scopeId: string,
  filePath: string,
  currentDiskContent: string
): DiffFileFullContents | null {
  const steps = model.fileTimeline.get(filePath)
  if (!steps?.length) return null
  const bounds = resolveScopeStepBounds(steps, scopeId)
  if (!bounds) return null

  const budget = { remaining: 8 * 1024 * 1024 }
  let newContents = currentDiskContent
  for (let i = steps.length - 1; i > bounds.endIdx; i--) {
    const unwound = unwindStep(newContents, steps[i], budget)
    if (unwound === null) return null
    newContents = unwound
  }

  let oldContents = newContents
  for (let i = bounds.endIdx; i >= bounds.startIdx; i--) {
    const unwound = unwindStep(oldContents, steps[i], budget)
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
  if (includeLater && selected.some((step) => step.partial)) return []
  for (const [index, step] of selected.entries()) {
    signal?.throwIfAborted()
    if (step.loadHunks) selected[index] = { ...step, hunks: await step.loadHunks() }
  }
  return selected
}

// A recorded write proves the contents after it, never the missing baseline before an overwrite.
async function replayFromWrite(
  steps: readonly AgentFileEditStep[],
  scopeId: string,
  signal?: AbortSignal
): Promise<DiffFileFullContents | null> {
  const bounds = resolveScopeStepBounds(steps, scopeId)
  if (!bounds) return null
  let anchor = bounds.startIdx - 1
  while (anchor >= 0 && steps[anchor].fullContent === undefined) anchor--
  if (anchor < 0) return null
  let content = steps[anchor].fullContent!
  let oldContents = content
  const limit = 512 * 1024
  let budget = 8 * 1024 * 1024
  for (let i = anchor + 1; i <= bounds.endIdx; i++) {
    signal?.throwIfAborted()
    if (i === bounds.startIdx) oldContents = content
    const step = steps[i]
    if (step.partial || content.length > limit || content.includes('\0')) return null
    const hunks = step.loadHunks ? await step.loadHunks() : step.hunks
    if (!hunks.length) return null
    for (const hunk of hunks) {
      if (hunk.oldString === undefined || hunk.newString === undefined) return null
      budget -= content.length + hunk.oldString.length + hunk.newString.length
      if (budget < 0 || !hunk.oldString) return null
      const next = replaceUniqueMatch(content, hunk.oldString, hunk.newString)
      if (next === null || next.length > limit) return null
      content = next
    }
  }
  return { oldContents, newContents: content }
}

export function createBuiltInSessionDiffSource(
  model: AgentSessionTurnDiffModel,
  labels: BuiltInSessionDiffLabels,
  options?: BuiltInSessionDiffSourceOptions
): AgentDiffSourceContribution & { contextVersion: (path: string) => object | undefined } {
  const readWorkspaceFile = options?.readWorkspaceFile
  return {
    id: 'host.session-turns',
    contextVersion: (path) => model.fileTimeline.get(path),
    order: 100,
    ...(readWorkspaceFile
      ? {
          classifyIgnoredPaths: async (ctx: AgentDiffSourceContext, paths: readonly string[]) => {
            if (paths.length === 0) return new Set<string>()
            const [rootGitignore, infoExclude] = await Promise.all([
              readWorkspaceFile('.gitignore').catch(() => null),
              readWorkspaceFile('.git/info/exclude').catch(() => null)
            ])
            ctx.signal?.throwIfAborted()
            // Match gitignore(5) precedence: repo `.gitignore` overrides `.git/info/exclude` (last rule wins in `ignore`).
            const rules = [infoExclude, rootGitignore].filter((text): text is string => Boolean(text?.trim()))
            if (rules.length === 0) return new Set<string>()
            const matcher = ignore()
            for (const ruleSet of rules) matcher.add(ruleSet)
            const ignored = new Set<string>()
            for (const rawPath of paths) {
              const normalized = rawPath.replace(/\\/g, '/').replace(/^\.\//, '')
              if (
                !normalized ||
                normalized.startsWith('/') ||
                normalized.startsWith('../') ||
                /^[A-Za-z]:\//.test(normalized)
              ) {
                continue
              }
              try {
                if (matcher.ignores(normalized)) ignored.add(rawPath)
              } catch {
                /* skip non-relative paths rejected by ignore */
              }
            }
            return ignored
          },
          loadFileContents: async (ctx: AgentDiffSourceContext, scopeId: string, file: DiffFileSummary) => {
            if (file.binary || file.kind === 'deleted') return null
            const replay = await replayFromWrite(model.fileTimeline.get(file.path) ?? [], scopeId, ctx.signal)
            if (replay) return replay
            const steps = await resolveFileSteps(model, scopeId, file.path, ctx.signal, true)
            if (!steps.length || steps.some((step) => step.partial || !step.hunks.length)) return null
            ctx.signal?.throwIfAborted()
            const diskContent = await readWorkspaceFile(file.path)
            if (diskContent === null || diskContent.includes('\0')) return null
            const contents = reconstructScopedFileContents(
              { fileTimeline: PersistentMap<string, readonly AgentFileEditStep[]>([[file.path, steps]]) },
              scopeId,
              file.path,
              diskContent
            )
            return contents && { ...contents, fromWorkspace: true }
          }
        }
      : undefined),
    listScopes: () => {
      if (model.turnById.size === 0) return []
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
      if (scopeId === SESSION_ALL_SCOPE_ID) return model.sessionFiles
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
