import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ScrollArea } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import type {
  KnowledgeHealthFinding,
  KnowledgeHealthFindingKind,
  KnowledgeHealthReport
} from '@shared/data/types/knowledge'

// Static key table — the i18n lint rejects template literals inside t().
const FINDING_LABEL_KEYS: Record<KnowledgeHealthFindingKind, string> = {
  failed: 'knowledge.health.kind.failed',
  unindexed: 'knowledge.health.kind.unindexed',
  duplicate_content: 'knowledge.health.kind.duplicate_content',
  stale_snapshot: 'knowledge.health.kind.stale_snapshot',
  empty_folder: 'knowledge.health.kind.empty_folder'
}

interface HealthPanelProps {
  baseId: string
}

/**
 * Read-only health view (issue #31384 steps 1-2): opens with the last stored report
 * (survives restarts) and rescans on demand. Findings that appeared since the
 * previous report carry a "New" badge — the diff noise-cut that keeps the panel
 * worth reading instead of an ever-ignored warning dump.
 */
const KnowledgeHealthPanel = ({ baseId }: HealthPanelProps) => {
  const { t } = useTranslation()
  const [report, setReport] = useState<KnowledgeHealthReport | null>(null)
  const [newFingerprints, setNewFingerprints] = useState<Set<string>>(new Set())
  const [isScanning, setIsScanning] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    ipcApi
      .request('knowledge.get_health_report', { baseId })
      .then((stored) => {
        if (!cancelled) setReport(stored)
      })
      .catch(() => {
        if (!cancelled) setReport(null)
      })
    return () => {
      cancelled = true
    }
  }, [baseId])

  const rescan = useCallback(async () => {
    setIsScanning(true)
    setError(null)
    try {
      const { report: fresh, newFindings } = await ipcApi.request('knowledge.scan_health', { baseId })
      setReport(fresh)
      setNewFingerprints(new Set(newFindings.map((finding: KnowledgeHealthFinding) => finding.fingerprint)))
    } catch {
      setError(t('knowledge.health.error'))
    } finally {
      setIsScanning(false)
    }
  }, [baseId, t])

  const renderFinding = (finding: KnowledgeHealthFinding) => (
    <li key={finding.fingerprint} className="flex items-start justify-between gap-2 border-b border-border/60 py-2">
      <div className="min-w-0">
        <div className="text-sm text-foreground">{t(FINDING_LABEL_KEYS[finding.kind])}</div>
        <div className="truncate text-xs text-muted-foreground" title={finding.label}>
          {finding.label}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {finding.ageDays !== undefined && (
          <span className="text-xs text-muted-foreground">
            {t('knowledge.health.age_days', { count: finding.ageDays })}
          </span>
        )}
        {newFingerprints.has(finding.fingerprint) && (
          <span className="rounded bg-primary/10 px-1.5 py-0.5 text-xs text-primary">{t('knowledge.health.new')}</span>
        )}
      </div>
    </li>
  )

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-4">
      <div className="flex items-center justify-between">
        <span className="text-xs text-muted-foreground">
          {report
            ? t('knowledge.health.last_scan', { time: new Date(report.scannedAt).toLocaleString() })
            : t('knowledge.health.never_scanned')}
        </span>
        <Button type="button" size="sm" variant="outline" onClick={rescan} disabled={isScanning}>
          {isScanning ? t('knowledge.health.scanning') : t('knowledge.health.rescan')}
        </Button>
      </div>
      {error ? <div className="text-sm text-error">{error}</div> : null}
      <ScrollArea className="min-h-0 flex-1">
        <ul>{report?.findings.map(renderFinding)}</ul>
        {report && report.findings.length === 0 ? (
          <div className="py-6 text-center text-sm text-muted-foreground">{t('knowledge.health.clean')}</div>
        ) : null}
      </ScrollArea>
    </div>
  )
}

export default KnowledgeHealthPanel
