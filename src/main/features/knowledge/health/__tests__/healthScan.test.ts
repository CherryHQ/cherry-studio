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
      // PR #31422 review F3: duplicate members must reconcile against live item rows —
      // members without a completed item row are no longer reportable as current duplicates.
      leaf('m1', { data: { source: 'a', content: 'same' } }),
      leaf('m2', { data: { source: 'b', content: 'same' } }),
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

  // PR #31422 review F2: production directory expansion preserves hierarchy (docs/ → sub/ →
  // files), so occupancy must propagate to ancestors — a folder containing only populated
  // subfolders is not empty.
  it('does not flag folders whose live content sits in nested subfolders', () => {
    const items = [
      { id: 'docs', type: 'directory', status: 'completed', data: { source: 'docs' } } as never,
      { id: 'sub', type: 'directory', status: 'completed', groupId: 'docs', data: { source: 'sub' } } as never,
      leaf('one', { groupId: 'sub', data: { source: 'one', content: 'a' } }),
      leaf('two', { groupId: 'sub', data: { source: 'two', content: 'b' } })
    ]
    const findings = scanKnowledgeBaseHealth({
      items,
      duplicateGroups: [],
      snapshotTimestamps: new Map(),
      now: NOW,
      staleDays: 90
    })
    expect(findings.filter((f) => f.kind === 'empty_folder')).toEqual([])
  })

  it('flags every folder level once all descendants are deleting', () => {
    const items = [
      { id: 'docs', type: 'directory', status: 'completed', data: { source: 'docs' } } as never,
      { id: 'sub', type: 'directory', status: 'completed', groupId: 'docs', data: { source: 'sub' } } as never,
      leaf('one', { groupId: 'sub', status: 'deleting', data: { source: 'one' } })
    ]
    const findings = scanKnowledgeBaseHealth({
      items,
      duplicateGroups: [],
      snapshotTimestamps: new Map(),
      now: NOW,
      staleDays: 90
    })
    expect(
      findings
        .filter((f) => f.kind === 'empty_folder')
        .map((f) => f.itemIds[0])
        .sort()
    ).toEqual(['docs', 'sub'])
  })

  // PR #31422 review F3: a failed reindex keeps the leaf's previous index row for vector
  // reuse (operation-guards.md), so the stale hash must not classify the failed item as a
  // current duplicate; ineligible members are removed before the group-size check.
  it('drops non-completed and orphan members before reporting duplicates', () => {
    const items = [
      leaf('m1', { status: 'failed', error: 'empty_indexable_text', data: { source: 'a' } }),
      leaf('m2', { data: { source: 'b', content: 'hello' } }),
      leaf('m3', { data: { source: 'c', content: 'hello' } })
    ]
    const duplicateGroups = [
      {
        contentHash: 'h1',
        materials: [
          { materialId: 'm1', relativePath: 'a.md' },
          { materialId: 'm2', relativePath: 'b.md' },
          { materialId: 'm3', relativePath: 'c.md' }
        ]
      }
    ]
    const findings = scanKnowledgeBaseHealth({
      items,
      duplicateGroups,
      snapshotTimestamps: new Map(),
      now: NOW,
      staleDays: 90
    })
    const dup = findings.find((f) => f.kind === 'duplicate_content')!
    expect(dup.itemIds).toEqual(['m2', 'm3'])
    expect(findings.map((f) => f.kind)).toContain('failed')
  })

  it('reports no duplicate finding when fewer than two members survive reconciliation', () => {
    const items = [leaf('m1', { status: 'failed', error: 'boom', data: { source: 'a' } })]
    const duplicateGroups = [
      {
        contentHash: 'h1',
        materials: [
          { materialId: 'm1', relativePath: 'a.md' },
          { materialId: 'ghost', relativePath: 'gone.md' }
        ]
      }
    ]
    const findings = scanKnowledgeBaseHealth({
      items,
      duplicateGroups,
      snapshotTimestamps: new Map(),
      now: NOW,
      staleDays: 90
    })
    expect(findings.filter((f) => f.kind === 'duplicate_content')).toEqual([])
  })

  // PR #31422 review F4: folder rebuilds reassign child ids, so the duplicate fingerprint
  // must derive from content identity (hash + relative paths), not item ids.
  it('keeps duplicate fingerprints stable when a folder rebuild replaces item ids', () => {
    const scanWith = (ids: [string, string]) =>
      scanKnowledgeBaseHealth({
        items: [leaf(ids[0], { data: { source: 'one' } }), leaf(ids[1], { data: { source: 'two' } })],
        duplicateGroups: [
          {
            contentHash: 'h1',
            materials: [
              { materialId: ids[0], relativePath: 'sub/one.md' },
              { materialId: ids[1], relativePath: 'sub/two.md' }
            ]
          }
        ],
        snapshotTimestamps: new Map(),
        now: NOW,
        staleDays: 90
      })
    const first = scanWith(['i2', 'i3'])
    const second = scanWith(['i5', 'i6'])
    const fp = (findings: HealthFinding[]) => findings.find((f) => f.kind === 'duplicate_content')!.fingerprint
    expect(fp(second)).toEqual(fp(first))
    expect(diffHealthFindings(first, second)).toEqual([])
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
