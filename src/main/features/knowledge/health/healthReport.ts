import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { KnowledgeHealthReportSchema, type KnowledgeHealthReport } from '@shared/data/types/knowledge'

/**
 * The base's control dir file holding the latest scan result. `.cherry/` is the
 * per-base control directory (index.sqlite lives there; material paths can never
 * collide with it), and the write is a tmp+rename so a crash mid-write can never
 * leave a half-written report that the next diff would misread.
 */
function reportPath(baseDir: string): string {
  return path.join(baseDir, '.cherry', 'health.json')
}

export function loadHealthReport(baseDir: string): KnowledgeHealthReport | null {
  try {
    const parsed = KnowledgeHealthReportSchema.safeParse(JSON.parse(readFileSync(reportPath(baseDir), 'utf8')))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export function saveHealthReport(baseDir: string, report: KnowledgeHealthReport): void {
  const target = reportPath(baseDir)
  mkdirSync(path.dirname(target), { recursive: true })
  const tmp = `${target}.tmp`
  writeFileSync(tmp, JSON.stringify(report, null, 2))
  renameSync(tmp, target)
}
