import type { HealthFinding, HealthScanInput } from './healthTypes'

const DAY_MS = 24 * 60 * 60 * 1000

function fingerprint(kind: string, itemIds: readonly string[]): string {
  return `${kind}:${[...itemIds].sort().join(',')}`
}

/**
 * Pure deterministic scan over data the caller has already collected (item rows,
 * duplicate content groups, snapshot timestamps) — no I/O here, so the findings
 * are exactly reproducible from the input. A leaf item stuck in `idle` counts as
 * unindexed (a job interrupted before its first phase); in-flight statuses
 * (processing/reading/embedding) are not reported because the scan cannot tell a
 * running job from an abandoned one without job-manager state.
 */
export function scanKnowledgeBaseHealth(input: HealthScanInput): HealthFinding[] {
  const findings: HealthFinding[] = []
  const { items, duplicateGroups, snapshotTimestamps, now, staleDays } = input

  for (const item of items) {
    if (item.status === 'failed') {
      findings.push({
        kind: 'failed',
        itemIds: [item.id],
        label: String((item.data as { source?: string }).source ?? item.id),
        fingerprint: fingerprint('failed', [item.id])
      })
    } else if (item.status === 'idle' && item.type !== 'directory') {
      findings.push({
        kind: 'unindexed',
        itemIds: [item.id],
        label: String((item.data as { source?: string }).source ?? item.id),
        fingerprint: fingerprint('unindexed', [item.id])
      })
    }
  }

  const itemById = new Map(items.map((item) => [item.id, item]))

  for (const group of duplicateGroups) {
    // Reconcile the stored index against live item rows (PR #31422 review F3): a failed
    // reindex intentionally keeps the leaf's previous index row for vector reuse (see
    // operation-guards.md), so a member whose item is not `completed` (or no longer
    // exists) represents stale content, not a current duplicate. Only completed members
    // are eligible; the failed item stays visible through its own `failed` finding.
    const eligible = group.materials.filter((m) => itemById.get(m.materialId)?.status === 'completed')
    if (eligible.length < 2) continue
    const paths = eligible.map((m) => m.relativePath).sort()
    findings.push({
      kind: 'duplicate_content',
      itemIds: eligible.map((m) => m.materialId),
      label: paths.join(' = '),
      // Identity from content, not item ids (PR #31422 review F4): folder rebuilds
      // reassign child ids, so an id-set fingerprint would re-badge the same duplicate
      // as New on every re-expansion. hash + sorted paths survives rebuilds.
      fingerprint: `duplicate_content:${group.contentHash}:${JSON.stringify(paths)}`
    })
  }

  for (const item of items) {
    if (item.type !== 'url') continue
    const timestamp = snapshotTimestamps.get(item.id)
    if (!timestamp) continue
    const parsed = Date.parse(timestamp)
    if (Number.isNaN(parsed)) continue
    const ageMs = now.getTime() - parsed
    // Compare elapsed time against the threshold directly (PR #31422 review round 2):
    // flooring to whole days first let a snapshot age up to ~1 day past staleDays before
    // being reported. The floored integer stays as the display value.
    if (ageMs > staleDays * DAY_MS) {
      findings.push({
        kind: 'stale_snapshot',
        itemIds: [item.id],
        label: String((item.data as { source?: string }).source ?? item.id),
        ageDays: Math.floor(ageMs / DAY_MS),
        fingerprint: fingerprint('stale_snapshot', [item.id])
      })
    }
  }

  const directoryIds = new Set(items.filter((item) => item.type === 'directory').map((item) => item.id))
  // Occupancy propagates up the parent chain (PR #31422 review F2): production directory
  // expansion preserves hierarchy (prepareItem.ts assigns each file to its immediate
  // directory), so a folder whose live leaves sit in subfolders is NOT empty — counting
  // only direct non-directory children false-flagged every ancestor of a nested import.
  // A leaf occupies its whole ancestor chain until a `deleting` directory breaks the
  // chain (its subtree is on its way out, so it holds nothing for its parent).
  const occupiedDirs = new Set<string>()
  for (const item of items) {
    if (item.type === 'directory' || item.status === 'deleting') continue
    const walked = new Set<string>()
    let parent = itemById.get(item.groupId ?? '')
    while (parent && parent.type === 'directory' && parent.status !== 'deleting' && !walked.has(parent.id)) {
      occupiedDirs.add(parent.id)
      walked.add(parent.id)
      parent = itemById.get(parent.groupId ?? '')
    }
  }
  for (const directoryId of directoryIds) {
    if (occupiedDirs.has(directoryId)) continue
    const dir = items.find((item) => item.id === directoryId)!
    // A `preparing` directory is mid-expansion: its files are copied outside the mutation
    // lock before child rows exist, so the scan cannot tell "empty" from "still arriving"
    // (PR #31422 review round 2). Skip it; terminal empty folders keep being reported.
    if (dir.status === 'preparing') continue
    findings.push({
      kind: 'empty_folder',
      itemIds: [directoryId],
      label: String((dir.data as { source?: string }).source ?? directoryId),
      fingerprint: fingerprint('empty_folder', [directoryId])
    })
  }

  return findings
}

/** Findings whose fingerprint is absent from the previous report — what the UI surfaces as "new". */
export function diffHealthFindings(
  previous: readonly HealthFinding[],
  current: readonly HealthFinding[]
): HealthFinding[] {
  const seen = new Set(previous.map((finding) => finding.fingerprint))
  return current.filter((finding) => !seen.has(finding.fingerprint))
}
