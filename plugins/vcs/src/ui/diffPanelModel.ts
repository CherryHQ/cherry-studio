import type { VcsDiffScopeDto, VcsTurnSnapshotDto } from '../server/rpcContract'

export type DiffPanelSelection =
  | { readonly mode: 'branch'; readonly targetBranch: string }
  | { readonly mode: 'working' }
  | { readonly mode: 'staged' }
  | {
      readonly mode: 'turn'
      readonly assistantMessageId: string
      readonly turnNumber: number
      readonly beforeTreeOid: string
      readonly afterTreeOid: string
      readonly promptExcerpt?: string
    }
  | { readonly mode: 'commit'; readonly sha: string; readonly shortSha: string; readonly subject: string }

/** Converts a UI selection into the server RPC scope union. */
export function selectionToVcsScope(selection: DiffPanelSelection): VcsDiffScopeDto {
  switch (selection.mode) {
    case 'branch':
      return { kind: 'target', targetBranch: selection.targetBranch }
    case 'working':
      return { kind: 'working' }
    case 'staged':
      return { kind: 'staged' }
    case 'turn':
      return {
        kind: 'turn',
        assistantMessageId: selection.assistantMessageId,
        beforeTreeOid: selection.beforeTreeOid,
        afterTreeOid: selection.afterTreeOid
      }
    case 'commit':
      return { kind: 'commit', sha: selection.sha }
  }
}

/** Deterministic cache key scoped by workspace and active diff selection. */
export function selectionCacheKey(workspacePath: string, selection: DiffPanelSelection): string {
  switch (selection.mode) {
    case 'branch':
      return `${workspacePath}::target::${selection.targetBranch}`
    case 'working':
      return `${workspacePath}::working`
    case 'staged':
      return `${workspacePath}::staged`
    case 'turn':
      return `${workspacePath}::turn::${selection.assistantMessageId}::${selection.beforeTreeOid}::${selection.afterTreeOid}`
    case 'commit':
      return `${workspacePath}::commit::${selection.sha}`
  }
}

/** Picks the newest captured turn snapshot (`completedAt` / `turnNumber` descending). */
export function pickLatestTurn(turns: readonly VcsTurnSnapshotDto[]): VcsTurnSnapshotDto | null {
  if (turns.length === 0) return null
  return [...turns].sort((a, b) => b.completedAt - a.completedAt || b.turnNumber - a.turnNumber)[0] ?? null
}

/** Converts a turn snapshot DTO into a panel selection item. */
export function turnToSelection(turn: VcsTurnSnapshotDto): Extract<DiffPanelSelection, { mode: 'turn' }> {
  return {
    mode: 'turn',
    assistantMessageId: turn.assistantMessageId,
    turnNumber: turn.turnNumber,
    beforeTreeOid: turn.beforeTreeOid,
    afterTreeOid: turn.afterTreeOid,
    ...(turn.promptExcerpt ? { promptExcerpt: turn.promptExcerpt } : {})
  }
}

/**
 * Picks the initial Diff scope for a workspace: uncommitted changes if the user
 * drilled in from a working-tree file, otherwise branch-vs-base on feature branches.
 */
export function pickInitialDiffSelection(input: {
  readonly currentBranch: string | null
  readonly targetBranch: string | null
  readonly hasSelectedWorkingFile: boolean
}): DiffPanelSelection {
  if (input.hasSelectedWorkingFile) {
    return { mode: 'working' }
  }
  const target = input.targetBranch?.trim()
  if (target && input.currentBranch !== target) {
    return { mode: 'branch', targetBranch: target }
  }
  return { mode: 'working' }
}

/** Compact age label for commit items (`<1m`, `5m`, `3h`, `4d`, or `MM-DD`). */
export function formatCommitShortAge(authoredAtMs: number, nowMs = Date.now()): string {
  if (!Number.isFinite(authoredAtMs) || authoredAtMs <= 0) return ''
  const diffSec = Math.max(0, Math.floor((nowMs - authoredAtMs) / 1000))
  if (diffSec < 60) return '<1m'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`
  if (diffSec < 86400 * 30) return `${Math.floor(diffSec / 86400)}d`
  const date = new Date(authoredAtMs)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${month}-${day}`
}
