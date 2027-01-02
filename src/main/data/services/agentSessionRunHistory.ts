import type { AgentSessionMessageRow } from '@data/db/schemas/agentSessionMessage'

export interface HistoryRowFacts {
  role: string
  status: string
  deliveryStatus?: string | null
}

export function isWithdrawnUserInput(row: Pick<HistoryRowFacts, 'role' | 'status'>): boolean {
  return row.role === 'user' && row.status === 'paused'
}

function isPendingStatus(status: string): boolean {
  return status === 'pending' || status === 'streaming'
}

export function isPendingAssistantMessage(row: Pick<HistoryRowFacts, 'role' | 'status'>): boolean {
  return row.role === 'assistant' && isPendingStatus(row.status)
}

export function isSettledAssistantReply(row: Pick<HistoryRowFacts, 'role' | 'status'>): boolean {
  return row.role === 'assistant' && !isPendingAssistantMessage(row)
}

export function isTaskRunForkReply(row: Pick<HistoryRowFacts, 'role' | 'status'>): boolean {
  return row.role === 'assistant' && row.status === 'success'
}

/** Whether a user/assistant row belongs in model-only reference history. */
export function isReferenceHistoryRow(row: HistoryRowFacts): boolean {
  if (row.role !== 'user' && row.role !== 'assistant') return false
  if (isPendingStatus(row.status)) return false
  if (isWithdrawnUserInput(row)) return false
  return !row.deliveryStatus || row.deliveryStatus === 'consumed'
}

export type RunHistoryRow = Pick<
  AgentSessionMessageRow,
  'id' | 'role' | 'replyId' | 'pos' | 'contextId' | 'inputContextId' | 'nativeInputId' | 'parentId' | 'status'
> & {
  data: {
    nativePlaced?: unknown
    locallyHandled?: unknown
    importedHistory?: unknown
    modelSwitchHandoff?: unknown
  }
  delivery: unknown
}

type HistoryRow = RunHistoryRow

function rowCheckpoint(row: Pick<HistoryRow, 'id'>, checkpoints?: ReadonlyMap<string, unknown>): unknown {
  return checkpoints?.get(row.id)
}

function unplacedAgentRunInputs(
  rows: readonly HistoryRow[],
  checkpoints?: ReadonlyMap<string, unknown>,
  settledCheckpointIds?: ReadonlySet<string>
): Set<string> {
  const claimed = new Set(rows.flatMap((row) => (row.role === 'user' && row.replyId ? [row.replyId] : [])))
  const completed = rows.filter(
    (row) =>
      row.role === 'assistant' &&
      row.status === 'success' &&
      (rowCheckpoint(row, checkpoints) != null || settledCheckpointIds?.has(row.id) === true)
  )
  const completedRuns = new Set(completed.map((row) => row.id))
  const legacyInputs = new Set(completed.filter((row) => !claimed.has(row.id)).map((row) => row.parentId))
  return new Set(
    rows
      .filter(
        (row) =>
          row.role === 'user' &&
          row.pos === null &&
          !row.data.nativePlaced &&
          !row.data.locallyHandled &&
          !row.data.importedHistory &&
          (isWithdrawnUserInput(row) || row.inputContextId !== null || row.nativeInputId !== null) &&
          !legacyInputs.has(row.id) &&
          !(row.replyId && completedRuns.has(row.replyId))
      )
      .map((row) => row.id)
  )
}

function orderAgentSessionRuns<T extends HistoryRow>(
  rows: readonly T[],
  checkpoints?: ReadonlyMap<string, unknown>,
  settledCheckpointIds?: ReadonlySet<string>
): T[] {
  const byId = new Map(rows.map((row) => [row.id, row]))
  const unplaced = unplacedAgentRunInputs(rows, checkpoints, settledCheckpointIds)
  const inputs = new Map<string, T[]>()
  for (const row of rows) {
    if (row.role !== 'user' || !row.replyId || unplaced.has(row.id) || byId.get(row.replyId)?.role !== 'assistant')
      continue
    const owned = inputs.get(row.replyId) ?? []
    owned.push(row)
    inputs.set(row.replyId, owned)
  }
  const emitted = new Set<string>()
  const groups: { pos: number | null; rows: T[] }[] = []
  for (const row of rows) {
    const runId = inputs.has(row.id) ? row.id : row.replyId
    if (!runId || !inputs.has(runId) || unplaced.has(row.id)) {
      groups.push({ pos: null, rows: [row] })
      continue
    }
    if (emitted.has(runId)) continue
    emitted.add(runId)
    const ordered = inputs.get(runId)!.toSorted((a, b) => (a.pos ?? Infinity) - (b.pos ?? Infinity))
    groups.push({ pos: ordered[0].pos, rows: [ordered[0], byId.get(runId)!, ...ordered.slice(1)] })
  }
  const placed = groups.filter((group) => group.pos !== null).sort((a, b) => a.pos! - b.pos!)
  let index = 0
  return groups.flatMap((group) => (group.pos === null ? group.rows : placed[index++].rows))
}

const planIdentity: unique symbol = Symbol('agent-session-history-plan')

export type RunHistoryBoundary = Readonly<
  Pick<AgentSessionMessageRow, 'id' | 'role' | 'status' | 'contextId'> & { anchor: unknown }
>

export type RunEditResolution =
  | { kind: 'invalid' | 'steer' | 'unplaced' }
  | {
      readonly [planIdentity]: 'edit-target'
      kind: 'ready'
      readonly contextId?: string | null
      readonly boundary: RunHistoryBoundary | null
    }

export interface RunEditPlan {
  readonly [planIdentity]: 'edit'
  readonly targetInputId: string
  readonly prefixIds: readonly string[]
  readonly resolution: Extract<RunEditResolution, { kind: 'ready' }>
  readonly parentChanges: readonly Readonly<{ messageId: string; parentId: string | null }>[]
  readonly retainedHeadId: string | null
}

interface RunForkPlan {
  readonly [planIdentity]: 'fork'
  readonly messageIds: readonly string[]
}

function boundary(row: RunHistoryRow, checkpoints?: ReadonlyMap<string, unknown>): RunHistoryBoundary {
  return {
    id: row.id,
    role: row.role,
    status: row.status,
    contextId: row.contextId,
    anchor: rowCheckpoint(row, checkpoints)
  }
}

// Model-switch handoffs stay in the product history, but native history ends at the checkpoint before them.
function nativePredecessor(
  row: RunHistoryRow | undefined,
  placed: readonly RunHistoryRow[],
  byId: ReadonlyMap<string, RunHistoryRow>
): RunHistoryRow | undefined {
  let index = row ? placed.lastIndexOf(row) : -1
  while (row && row.role === 'system' && row.data.modelSwitchHandoff) {
    index -= 1
    row = placed[index]
    if (!row) return undefined
  }
  return row?.role === 'user' && row.replyId ? (byId.get(row.replyId) ?? row) : row
}

class AgentSessionRunHistory {
  private readonly rows: RunHistoryRow[]
  private readonly byId: Map<string, RunHistoryRow>
  private readonly unplaced: Set<string>
  private readonly edits = new Map<string, RunEditResolution>()
  private readonly checkpoints?: ReadonlyMap<string, unknown>

  constructor(
    rows: readonly RunHistoryRow[],
    checkpoints?: ReadonlyMap<string, unknown>,
    settledCheckpointIds?: ReadonlySet<string>
  ) {
    this.checkpoints = checkpoints
    this.rows = orderAgentSessionRuns(rows, checkpoints, settledCheckpointIds)
    this.byId = new Map(rows.map((row) => [row.id, row]))
    this.unplaced = unplacedAgentRunInputs(rows, checkpoints, settledCheckpointIds)
    const firstInputs = new Set<string>()
    let previous: RunHistoryRow | undefined
    const placed: RunHistoryRow[] = []
    for (const row of this.rows) {
      const predecessor =
        previous?.role === 'user' && previous.replyId ? (this.byId.get(previous.replyId) ?? previous) : previous
      const nativeBoundary = nativePredecessor(predecessor, placed, this.byId)
      if (row.role === 'user') {
        const kind = row.delivery
          ? 'invalid'
          : this.unplaced.has(row.id)
            ? 'unplaced'
            : row.replyId && (firstInputs.has(row.replyId) || row.replyId === predecessor?.id)
              ? 'steer'
              : 'ready'
        this.edits.set(
          row.id,
          kind === 'ready'
            ? {
                [planIdentity]: 'edit-target',
                kind,
                contextId: row.contextId,
                boundary: nativeBoundary ? boundary(nativeBoundary, checkpoints) : null
              }
            : { kind }
        )
        if (row.replyId && !this.unplaced.has(row.id)) firstInputs.add(row.replyId)
      }
      if (!this.unplaced.has(row.id)) {
        previous = row
        placed.push(row)
      }
    }
  }

  inspect(messageId: string) {
    const row = this.byId.get(messageId)
    return (
      row && { ...boundary(row, this.checkpoints), edit: this.edits.get(messageId) ?? { kind: 'invalid' as const } }
    )
  }

  edit(messageId: string): Exclude<RunEditResolution, { kind: 'ready' }> | { kind: 'ready'; plan: RunEditPlan } {
    const resolution = this.edits.get(messageId) ?? { kind: 'invalid' as const }
    if (resolution.kind !== 'ready') return resolution
    const index = this.rows.findIndex((row) => row.id === messageId)
    const prefix = this.rows.slice(0, index).filter((row) => !this.unplaced.has(row.id))
    return {
      kind: 'ready' as const,
      plan: {
        [planIdentity]: 'edit' as const,
        targetInputId: messageId,
        prefixIds: prefix.filter((row) => row.role !== 'root').map((row) => row.id),
        resolution,
        parentChanges: this.rows
          .filter((row) => row.role !== 'root')
          .map((row, index, rows) => ({
            messageId: row.id,
            parentId: rows[index - 1]?.id ?? this.rows.find((row) => row.role === 'root')?.id ?? null
          }))
          .filter((change) => this.byId.get(change.messageId)!.parentId !== change.parentId),
        retainedHeadId: this.rows[index - 1]?.id ?? null
      }
    }
  }

  /** The newest placed row on the active branch that `accept` takes. */
  findLatest(accept: (boundary: RunHistoryBoundary) => boolean): RunHistoryBoundary | undefined {
    for (const row of this.rows.toReversed()) {
      if (row.role === 'root' || this.unplaced.has(row.id)) continue
      const candidate = boundary(row, this.checkpoints)
      if (accept(candidate)) return candidate
    }
    return undefined
  }

  fork(messageId: string, excludedIds: readonly string[]): RunForkPlan | undefined {
    const rows = this.rows.filter((row) => row.role !== 'root' && !this.unplaced.has(row.id))
    const selected = rows.findIndex((row) => row.id === messageId)
    if (selected < 0) return
    const end = rows.reduce((end, row, index) => (row.replyId === messageId ? Math.max(end, index) : end), selected)
    const excluded = new Set(excludedIds)
    return {
      [planIdentity]: 'fork',
      messageIds: rows
        .slice(0, end + 1)
        .filter((row) => !excluded.has(row.id))
        .map((row) => row.id)
    }
  }
}

export function resolveAgentSessionRunHistory(
  rows: readonly RunHistoryRow[],
  checkpoints?: ReadonlyMap<string, unknown>,
  settledCheckpointIds?: ReadonlySet<string>
) {
  return new AgentSessionRunHistory(rows, checkpoints, settledCheckpointIds)
}
