import { closeSync, existsSync, openSync, readSync } from 'node:fs'
import path from 'node:path'

import { application } from '@application'
import { knowledgeBaseService } from '@data/services/KnowledgeBaseService'
import { knowledgeItemService } from '@data/services/KnowledgeItemService'
import { getKnowledgeBaseDir, getKnowledgeMaterialDir } from '@main/features/knowledge/pathStorage'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { KnowledgeBase, KnowledgeItem } from '@shared/data/types/knowledge'
import type { KeyedMutex } from '@shared/utils/async'

import { loadHealthReport, saveHealthReport } from './healthReport'
import { diffHealthFindings, scanKnowledgeBaseHealth } from './healthScan'
import { KNOWLEDGE_HEALTH_DEFAULT_STALE_DAYS, type HealthFinding, type HealthReport } from './healthTypes'
import { readSnapshotTimestamp } from './snapshotAging'

/** Frontmatter is at the head of the snapshot file; a bounded read avoids loading whole documents. */
const SNAPSHOT_HEAD_BYTES = 4096

function readSnapshotHead(filePath: string): string | undefined {
  if (!existsSync(filePath)) return undefined
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const buffer = Buffer.alloc(SNAPSHOT_HEAD_BYTES)
    const read = readSync(fd, buffer, 0, SNAPSHOT_HEAD_BYTES, 0)
    return buffer.subarray(0, read).toString('utf8')
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // best effort — closing a broken fd cannot change the finding set
      }
    }
  }
}

/**
 * Read-only per-base health scan (issue #31384 steps 1–2): deterministic findings
 * over data that already exists (item rows, the indexed `content_hash`, snapshot
 * frontmatter timestamps, folder edges), persisted as the base's latest report so
 * results survive restarts and the next scan diffs against it. Touches nothing
 * writable in the item/index layer: no item mutations, no index writes, no network.
 * The scan itself does write one artifact — the persisted baseline — so it holds the
 * same per-base mutex as the ingestion jobs: collecting between a vector removal and
 * the matching row deletion (PR #31422 review round 2, blocking) would otherwise store
 * an intermediate state as the next baseline.
 */
export class KnowledgeHealthService {
  constructor(private readonly locks: KeyedMutex) {}

  getReport(baseId: string): HealthReport | null {
    return loadHealthReport(getKnowledgeBaseDir(baseId))
  }

  async scan(
    baseId: string,
    options: { staleDays?: number } = {}
  ): Promise<{ report: HealthReport; newFindings: HealthFinding[] }> {
    return this.locks.runExclusive(baseId, () => this.scanLocked(baseId, options))
  }

  private scanLocked(
    baseId: string,
    options: { staleDays?: number }
  ): { report: HealthReport; newFindings: HealthFinding[] } {
    const base = knowledgeBaseService.getById(baseId)
    if (!base) {
      throw DataApiErrorFactory.notFound('KnowledgeBase', baseId)
    }
    const staleDays = options.staleDays ?? KNOWLEDGE_HEALTH_DEFAULT_STALE_DAYS
    const items = knowledgeItemService.getItemsByBaseId(baseId)
    const now = new Date()

    const findings = scanKnowledgeBaseHealth({
      items,
      duplicateGroups: this.listDuplicateGroups(base),
      snapshotTimestamps: this.collectSnapshotTimestamps(items),
      now,
      staleDays
    })
    const previous = loadHealthReport(getKnowledgeBaseDir(baseId))
    const newFindings = diffHealthFindings(previous?.findings ?? [], findings)
    const report: HealthReport = { baseId, scannedAt: now.toISOString(), staleDays, findings }
    saveHealthReport(getKnowledgeBaseDir(baseId), report)
    return { report, newFindings }
  }

  /**
   * Duplicate inspection through the vector-store owner's read-only path (PR #31422 review
   * F1): never reaches the writable store-init path, so a scan cannot reset an old-schema
   * index. An absent index yields no groups; unexpected failures propagate instead of being
   * swallowed (review F5) — persisting an empty duplicate list as the new baseline would
   * later resurface every existing duplicate as "new".
   */
  private listDuplicateGroups(
    base: KnowledgeBase
  ): Array<{ contentHash: string; materials: Array<{ materialId: string; relativePath: string }> }> {
    const groups = application.get('KnowledgeVectorStoreService').listDuplicateContentGroupsReadOnly(base)
    return groups ?? []
  }

  private collectSnapshotTimestamps(items: readonly KnowledgeItem[]): Map<string, string | undefined> {
    const timestamps = new Map<string, string | undefined>()
    for (const item of items) {
      if (item.type !== 'url') continue
      const relativePath = (item.data as { relativePath?: string }).relativePath
      if (!relativePath) continue
      const head = readSnapshotHead(path.join(getKnowledgeMaterialDir(item.baseId), relativePath))
      timestamps.set(item.id, head === undefined ? undefined : readSnapshotTimestamp(head))
    }
    return timestamps
  }
}
