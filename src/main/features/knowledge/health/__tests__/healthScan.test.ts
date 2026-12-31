import { describe, expect, it } from 'vitest'

import type { KnowledgeHealthFindingKind } from '@shared/data/types/knowledge'

import { diffHealthFindings, scanKnowledgeBaseHealth } from '../healthScan'
import type { HealthFinding } from '../healthTypes'

const NOW = new Date('2026-12-31T12:00:00.000Z')

function leaf(id: string, over: Record<string, unknown> = {}) {
  return { id, type: 'url', status: 'completed', ...over } as never
}

describe('scanKnowledgeBaseHealth', () => {
  it('returns no findings for an empty base (never throws)', () => {
    const findings = scanKnowledgeBaseHealth({
      items: [],
      duplicateGroups: [],
      snapshotTimestamps: new Map(),
      now: NOW,
      staleDays: 90
    })
    expect(findings).toEqual([])
  })

  it('reports failed, unindexed, duplicate-content, stale-snapshot and empty-folder findings', () => {
    const items = [
      leaf('i-failed', {
        data: { source: 'https://a', url: 'https://a', relativePath: 'a.md' },
        status: 'failed',
        error: 'boom'
      }),
      leaf('i-idle', { type: 'note', data: { source: 'never indexed', content: 'x' }, status: 'idle' }),
      leaf('i-old', { data: { source: 'https://old', url: 'https://old', relativePath: 'old.md' } }),
      leaf('i-ok', { data: { source: 'https://fresh', url: 'https://fresh', relativePath: 'fresh.md' } }),
      { id: 'd-1', type: 'directory', status: 'completed', data: { source: 'docs' } } as never,
      { id: 'd-2', type: 'directory', status: 'completed', data: { source: 'with child' } } as never,
      leaf('child', { data: { source: 'c', content: 'c' }, groupId: 'd-2' })
    ]
    const duplicateGroups = [
      {
        contentHash: 'h1',
        materials: [
          { materialId: 'm1', relativePath: 'a.md' },
          { materialId: 'm2', relativePath: 'b.md' }
        ]
      }
    ]
    const snapshotTimestamps = new Map([
      ['i-old', '2026-01-01T00:00:00.000Z'], // 364 days old → stale at 90
      ['i-ok', '2026-12-25T00:00:00.000Z']
    ])

    const findings = scanKnowledgeBaseHealth({ items, duplicateGroups, snapshotTimestamps, now: NOW, staleDays: 90 })
    const kinds = findings.map((f) => f.kind).sort()

    expect(kinds).toEqual(['duplicate_content', 'empty_folder', 'failed', 'stale_snapshot', 'unindexed'])
    const failed = findings.find((f) => f.kind === 'failed')!
    expect(failed.itemIds).toEqual(['i-failed'])
    expect(failed.label).toContain('https://a')
    const stale = findings.find((f) => f.kind === 'stale_snapshot')!
    expect(stale.itemIds).toEqual(['i-old'])
    expect(stale.ageDays).toBeGreaterThan(90)
    const dup = findings.find((f) => f.kind === 'duplicate_content')!
    expect(dup.itemIds).toEqual(['m1', 'm2'])
  })

  it('does not flag fresh snapshots or non-empty folders', () => {
    const items = [
      leaf('i-ok', { data: { source: 'https://fresh', url: 'https://fresh', relativePath: 'fresh.md' } }),
      { id: 'd', type: 'directory', status: 'completed', data: { source: 'docs' } } as never,
      leaf('child', { data: { source: 'c', content: 'c' }, groupId: 'd' })
    ]
    const snapshotTimestamps = new Map([['i-ok', '2026-12-25T00:00:00.000Z']])
    const findings = scanKnowledgeBaseHealth({
      items,
      duplicateGroups: [],
      snapshotTimestamps,
      now: NOW,
      staleDays: 90
    })
    expect(findings).toEqual([])
  })

  it('skips a stale check when the snapshot timestamp is unreadable or the file is gone', () => {
    const items = [leaf('i-1', { data: { source: 'https://x', url: 'https://x', relativePath: 'x.md' } })]
    const snapshotTimestamps = new Map<string, string | undefined>([
      ['i-1', undefined],
      ['i-1b', undefined]
    ])
    for (const ts of [snapshotTimestamps.get('i-1'), snapshotTimestamps.get('i-1b')]) {
      const findings = scanKnowledgeBaseHealth({
        items,
        duplicateGroups: [],
        snapshotTimestamps: new Map([['i-1', ts]]),
        now: NOW,
        staleDays: 90
      })
      expect(findings.filter((f) => f.kind === 'stale_snapshot')).toEqual([])
    }
  })
})

describe('diffHealthFindings', () => {
  const f = (kind: KnowledgeHealthFindingKind, itemIds: string[]): HealthFinding => ({
    kind,
    itemIds,
    label: kind,
    fingerprint: `${kind}:${itemIds.join(',')}`
  })

  it('reports nothing new when the finding set is identical', () => {
    const prev = [f('failed', ['a']), f('empty_folder', ['d'])]
    expect(diffHealthFindings(prev, [f('failed', ['a']), f('empty_folder', ['d'])])).toEqual([])
  })

  it('reports only the appeared finding, ignoring resolved ones for the new list', () => {
    const prev = [f('failed', ['a'])]
    const next = [f('failed', ['a']), f('duplicate_content', ['m1', 'm2'])]
    expect(diffHealthFindings(prev, next)).toEqual([f('duplicate_content', ['m1', 'm2'])])
  })
})
