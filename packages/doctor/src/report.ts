import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Attempt } from './models/check'
import type { Secrets } from './redact'
import type { BackupResult, Candidate, Finding } from './types'

export interface ReportInput {
  userData: string
  dbPath: string
  findings: Finding[]
  candidate: Candidate | null
  attempts: Attempt[]
  backup: BackupResult | null
  actions: string[]
  outcome: string
  rollbackLocation?: string
}

export function writeReport(sessionDir: string, input: ReportInput, secrets: Secrets): string {
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const file = join(sessionDir, `report-${stamp}.md`)
  const lines = [
    '# Cherry Studio Doctor report',
    '',
    `- Date: ${new Date().toISOString()}`,
    `- User data: ${input.userData}`,
    `- Database: ${input.dbPath}`,
    `- Outcome: ${input.outcome}`,
    input.rollbackLocation ? `- Rollback location: ${input.rollbackLocation}` : null,
    '',
    '## Findings',
    '',
    ...input.findings.map(
      (finding) =>
        `- [${finding.severity}] ${finding.category}: ${finding.summary}${finding.evidence ? ` (${finding.evidence})` : ''}`
    ),
    '',
    '## Model',
    '',
    input.candidate
      ? `- Used: ${input.candidate.providerId}::${input.candidate.modelId} (${input.candidate.displayName})`
      : '- No model used',
    ...input.attempts.map((attempt) => `- ${attempt.label}: ${attempt.ok ? 'ok' : `failed (${attempt.reason ?? ''})`}`),
    '',
    '## Backup',
    '',
    input.backup
      ? `- Archive: ${input.backup.path}\n- SHA-256: ${input.backup.sha256}\n- Mode: ${input.backup.mode}`
      : '- No backup',
    '',
    '## Actions',
    '',
    ...input.actions.map((action) => `- ${action}`)
  ].filter((line): line is string => line !== null)
  writeFileSync(file, secrets.redact(lines.join('\n')), { mode: 0o600 })
  return file
}
