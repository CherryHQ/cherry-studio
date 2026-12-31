import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { loadHealthReport, saveHealthReport } from '../healthReport'
import type { HealthReport } from '../healthTypes'

const report: HealthReport = {
  baseId: 'kb-1',
  scannedAt: '2026-12-31T12:00:00.000Z',
  staleDays: 90,
  findings: [{ kind: 'failed', itemIds: ['i-1'], label: 'https://a', fingerprint: 'failed:i-1' }]
}

describe('health report persistence', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cs-kb-health-'))
    mkdirSync(join(dir, '.cherry'), { recursive: true })
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('round-trips the latest report (survives "restart" = fresh read from disk)', () => {
    saveHealthReport(dir, report)
    expect(loadHealthReport(dir)).toEqual(report)
  })

  it('reads back null for a missing or malformed report instead of throwing', () => {
    expect(loadHealthReport(dir)).toBeNull()
    writeFileSync(join(dir, '.cherry', 'health.json'), '{not json')
    expect(loadHealthReport(dir)).toBeNull()
  })

  it('overwrites atomically enough that the final file is always complete JSON', () => {
    saveHealthReport(dir, report)
    saveHealthReport(dir, { ...report, scannedAt: '2027-01-01T00:00:00.000Z' })
    const onDisk = JSON.parse(readFileSync(join(dir, '.cherry', 'health.json'), 'utf8'))
    expect(onDisk.scannedAt).toBe('2027-01-01T00:00:00.000Z')
    expect(onDisk.findings).toEqual(report.findings)
  })
})
