import type { KnowledgeHealthFinding, KnowledgeHealthReport, KnowledgeItem } from '@shared/data/types/knowledge'

/** URL snapshots older than this many days are listed for refresh (display parameter, single source). */
export const KNOWLEDGE_HEALTH_DEFAULT_STALE_DAYS = 90

export type { KnowledgeHealthFinding as HealthFinding, KnowledgeHealthReport as HealthReport }

export interface HealthScanInput {
  items: KnowledgeItem[]
  duplicateGroups: Array<{ contentHash: string; materials: Array<{ materialId: string; relativePath: string }> }>
  /** url item id → snapshot frontmatter `timestamp` (undefined when unreadable/absent — never a false alarm). */
  snapshotTimestamps: Map<string, string | undefined>
  now: Date
  staleDays: number
}
