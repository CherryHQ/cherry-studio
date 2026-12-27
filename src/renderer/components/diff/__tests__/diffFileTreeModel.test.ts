import { describe, expect, it } from 'vitest'

import type { DiffFileSummary } from '@cherrystudio/protocol/ui/diff'

import { buildDiffFileTree, collectDiffTreeDirIds, filterDiffFiles } from '../diffFileTreeModel'

function makeFile(path: string, additions = 1, deletions = 0, previousPath: string | null = null): DiffFileSummary {
  return {
    path,
    previousPath,
    kind: previousPath ? 'renamed' : 'modified',
    additions,
    deletions,
    binary: false
  }
}

describe('diffFileTreeModel', () => {
  it('compacts single-child directory chains, sorts dirs before files, and aggregates counts', () => {
    const files = [
      makeFile('README.md', 2, 1),
      makeFile('src/renderer/components/diff/View.tsx', 10, 3),
      makeFile('src/renderer/components/diff/Tree.tsx', 5, 2)
    ]

    const tree = buildDiffFileTree(files)
    expect(tree).toHaveLength(2)
    expect(tree[0]).toMatchObject({
      kind: 'dir',
      id: 'dir:src/renderer/components/diff',
      name: 'src/renderer/components/diff',
      path: 'src/renderer/components/diff',
      fileCount: 2,
      additions: 15,
      deletions: 5
    })
    expect(tree[1]).toMatchObject({
      kind: 'file',
      name: 'README.md',
      path: 'README.md'
    })

    if (tree[0].kind === 'dir') {
      expect(tree[0].children.map((child) => child.name)).toEqual(['Tree.tsx', 'View.tsx'])
    }
  })

  it('preserves full hierarchy when compactSingleChildDirs is false and collects dir ids', () => {
    const files = [makeFile('a\\b\\c.ts', 1, 0)]
    const tree = buildDiffFileTree(files, { compactSingleChildDirs: false })

    expect(collectDiffTreeDirIds(tree)).toEqual(['dir:a', 'dir:a/b'])
  })

  it('filters files case-insensitively across path and previousPath', () => {
    const files = [
      makeFile('src/main.ts', 1, 0),
      makeFile('src/newName.ts', 2, 1, 'src/LegacyWidget.ts'),
      makeFile('docs/guide.md', 3, 0)
    ]

    expect(filterDiffFiles(files, '  WIDGET  ').map((f) => f.path)).toEqual(['src/newName.ts'])
    expect(filterDiffFiles(files, 'MAIN').map((f) => f.path)).toEqual(['src/main.ts'])
    expect(filterDiffFiles(files, '')).toHaveLength(3)
  })
})
