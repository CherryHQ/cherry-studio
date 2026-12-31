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

  for (const group of duplicateGroups) {
    if (group.materials.length < 2) continue
    findings.push({
      kind: 'duplicate_content',
      itemIds: group.materials.map((m) => m.materialId),
      label: group.materials.map((m) => m.relativePath).join(' = '),
      fingerprint: fingerprint(
        'duplicate_content',
        group.materials.map((m) => m.materialId)
      )
    })
  }

  for (const item of items) {
    if (item.type !== 'url') continue
    const timestamp = snapshotTimestamps.get(item.id)
    if (!timestamp) continue
    const parsed = Date.parse(timestamp)
    if (Number.isNaN(parsed)) continue
    const ageDays = Math.floor((now.getTime() - parsed) / DAY_MS)
    if (ageDays > staleDays) {
      findings.push({
        kind: 'stale_snapshot',
        itemIds: [item.id],
        label: String((item.data as { source?: string }).source ?? item.id),
        ageDays,
        fingerprint: fingerprint('stale_snapshot', [item.id])
      })
    }
  }

  const directoryIds = new Set(items.filter((item) => item.type === 'directory').map((item) => item.id))
  for (const directoryId of directoryIds) {
    const hasLiveChild = items.some(
      (item) => item.type !== 'directory' && item.status !== 'deleting' && item.groupId === directoryId
    )
    if (!hasLiveChild) {
      const dir = items.find((item) => item.id === directoryId)!
      findings.push({
        kind: 'empty_folder',
        itemIds: [directoryId],
        label: String((dir.data as { source?: string }).source ?? directoryId),
        fingerprint: fingerprint('empty_folder', [directoryId])
      })
    }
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
