import { describe, expect, it } from 'vitest'

import type { GitRefItem } from '../../server/rpcContract'
import { formatRefDisplayName, groupGitRefs, isActiveGitRef, toQualifiedLocalRef } from '../groupGitRefs'

function ref(name: string, opts: Partial<Omit<GitRefItem, 'ref' | 'name'>> = {}): GitRefItem {
  return {
    ref: name,
    name,
    kind: opts.kind ?? 'local',
    isCurrent: opts.isCurrent ?? false,
    isDefault: opts.isDefault ?? false,
    isWorktree: opts.isWorktree ?? false
  }
}

describe('groupGitRefs', () => {
  it('pins current, default, and selected activeRef once without duplicating them inside sections', () => {
    const items: GitRefItem[] = [
      ref('feat/current', { isCurrent: true }),
      ref('main', { isDefault: true }),
      ref('feat/worktree-a', { isWorktree: true }),
      ref('feat/other'),
      ref('origin/release-v2', { kind: 'remote' }),
      ref('origin/feat/remote-a', { kind: 'remote' }),
      ref('origin/feat/remote-b', { kind: 'remote' })
    ]

    const grouped = groupGitRefs(items, 'origin/release-v2')

    expect(grouped.pinned.map((i) => i.ref)).toEqual(['feat/current', 'main', 'origin/release-v2'])

    expect(grouped.sections.map((s) => s.kind)).toEqual(['local', 'remote'])
    const localSection = grouped.sections[0]
    expect(localSection.totalCount).toBe(2)
    expect(localSection.direct).toEqual([])
    expect(localSection.groups).toEqual([
      {
        key: 'local:feat',
        label: 'feat/',
        items: [
          { item: items[2], displayName: 'worktree-a' },
          { item: items[3], displayName: 'other' }
        ]
      }
    ])

    const remoteSection = grouped.sections[1]
    expect(remoteSection.totalCount).toBe(2)
    expect(remoteSection.direct).toEqual([])
    expect(remoteSection.groups).toEqual([
      {
        key: 'remote:origin/feat',
        label: 'origin/feat/',
        items: [
          { item: items[5], displayName: 'remote-a' },
          { item: items[6], displayName: 'remote-b' }
        ]
      }
    ])
  })

  it('deduplicates pinned refs when current, default, and activeRef refer to the same branch', () => {
    const main = ref('main', { isCurrent: true, isDefault: true })
    const featA = ref('feat/a')
    const grouped = groupGitRefs([main, featA], 'main')

    expect(grouped.pinned).toEqual([main])
    expect(grouped.sections).toHaveLength(1)
    expect(grouped.sections[0].direct.map((e) => e.displayName)).toEqual(['feat/a'])
  })

  it('preserves recency order of prefix groups and keeps <= 8 unprefixed or single-prefix branches direct', () => {
    const items: GitRefItem[] = [
      ref('fix/a'),
      ref('release'),
      ref('feat/a'),
      ref('chore/one'),
      ref('fix/b'),
      ref('feat/b')
    ]

    const grouped = groupGitRefs(items)
    const [localSection] = grouped.sections

    expect(localSection.direct.map((e) => e.displayName)).toEqual(['release', 'chore/one'])
    expect(localSection.groups.map((g) => g.label)).toEqual(['fix/', 'feat/'])
    expect(localSection.groups[0].items.map((e) => e.displayName)).toEqual(['a', 'b'])
    expect(localSection.groups[1].items.map((e) => e.displayName)).toEqual(['a', 'b'])
  })

  it('folds > 8 remaining local branches into an Other group', () => {
    const items: GitRefItem[] = [ref('feat/a'), ref('feat/b'), ...Array.from({ length: 9 }, (_, i) => ref(`solo-${i}`))]

    const grouped = groupGitRefs(items)
    const [localSection] = grouped.sections

    expect(localSection.direct).toEqual([])
    expect(localSection.groups.map((g) => ({ key: g.key, label: g.label, isOther: g.isOther ?? false }))).toEqual([
      { key: 'local:feat', label: 'feat/', isOther: false },
      { key: 'local:__other__', label: '', isOther: true }
    ])
    expect(localSection.groups[1].items).toHaveLength(9)
    expect(localSection.groups[1].items[0].displayName).toBe('solo-0')
  })

  it('folds > 8 remaining remote root branches under <remote>/ while keeping remote sub-prefixes grouped', () => {
    const items: GitRefItem[] = [
      ref('origin/feat/one', { kind: 'remote' }),
      ref('origin/feat/two', { kind: 'remote' }),
      ...Array.from({ length: 9 }, (_, i) => ref(`origin/root-${i}`, { kind: 'remote' })),
      ref('upstream/solo-upstream', { kind: 'remote' })
    ]

    const grouped = groupGitRefs(items)
    const [remoteSection] = grouped.sections

    expect(remoteSection.kind).toBe('remote')
    expect(remoteSection.totalCount).toBe(12)
    expect(remoteSection.direct.map((e) => e.displayName)).toEqual(['upstream/solo-upstream'])
    expect(remoteSection.groups.map((g) => ({ key: g.key, label: g.label, count: g.items.length }))).toEqual([
      { key: 'remote:origin/feat', label: 'origin/feat/', count: 2 },
      { key: 'remote:__root__:origin', label: 'origin/', count: 9 }
    ])
    expect(remoteSection.groups[1].items[0].displayName).toBe('root-0')
  })

  it('strips refs/heads and refs/remotes prefixes in formatRefDisplayName', () => {
    expect(formatRefDisplayName('refs/heads/main')).toBe('main')
    expect(formatRefDisplayName('refs/heads/feat/topic')).toBe('feat/topic')
    expect(formatRefDisplayName('refs/remotes/origin/main')).toBe('origin/main')
    expect(formatRefDisplayName('feat/direct')).toBe('feat/direct')
  })

  it('matches qualified activeRef values against qualified GitRefItem.ref entries', () => {
    const current: GitRefItem = {
      ref: 'refs/heads/main',
      name: 'main',
      kind: 'local',
      isCurrent: true,
      isDefault: true,
      isWorktree: false
    }
    const release: GitRefItem = {
      ref: 'refs/remotes/origin/release',
      name: 'origin/release',
      kind: 'remote',
      isCurrent: false,
      isDefault: false,
      isWorktree: false
    }
    const other: GitRefItem = {
      ref: 'refs/heads/feat/one',
      name: 'feat/one',
      kind: 'local',
      isCurrent: false,
      isDefault: false,
      isWorktree: false
    }

    const grouped = groupGitRefs([current, release, other], 'refs/remotes/origin/release')
    expect(grouped.pinned).toEqual([current, release])
    expect(grouped.sections.map((s) => s.kind)).toEqual(['local'])
  })

  it('does not pin a colliding local branch whose short name equals a qualified remote activeRef', () => {
    const collidingLocal: GitRefItem = {
      ref: 'refs/heads/refs/remotes/origin/release',
      name: 'refs/remotes/origin/release',
      kind: 'local',
      isCurrent: false,
      isDefault: false,
      isWorktree: false
    }
    const remote: GitRefItem = {
      ref: 'refs/remotes/origin/release',
      name: 'origin/release',
      kind: 'remote',
      isCurrent: false,
      isDefault: false,
      isWorktree: false
    }

    const grouped = groupGitRefs([collidingLocal, remote], 'refs/remotes/origin/release')
    expect(grouped.pinned).toEqual([remote])
    expect(isActiveGitRef(remote, 'refs/remotes/origin/release')).toBe(true)
    expect(isActiveGitRef(collidingLocal, 'refs/remotes/origin/release')).toBe(false)
    expect(toQualifiedLocalRef('refs/remotes/origin/release')).toBe('refs/heads/refs/remotes/origin/release')
  })
})
