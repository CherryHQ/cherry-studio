import { parsePatchFiles } from '@pierre/diffs'
import { describe, expect, it } from 'vitest'

import {
  buildCompactedDiffFileTree,
  collectDirectoryPaths,
  formatCompactDiffPath,
  getFileDiffStats,
  isLineInFileDiff,
  isTestFilePath,
  isWhitespaceOnlyFileDiff
} from '../diffFileTreeModel'

describe('diffFileTreeModel', () => {
  it('compacts single-child directory chains and sorts folders before files', () => {
    const tree = buildCompactedDiffFileTree([
      { path: 'README.md', status: 'M', additions: 2, deletions: 1 },
      { path: 'src/a/b/FileTwo.tsx', status: 'A', additions: 10, deletions: 0 },
      { path: 'src/a/b/FileOne.tsx', status: 'M', additions: 1, deletions: 1 }
    ])

    expect(tree).toHaveLength(2)
    expect(tree[0]).toMatchObject({
      kind: 'dir',
      path: 'src/a/b',
      name: 'src/a/b',
      filePaths: ['src/a/b/FileOne.tsx', 'src/a/b/FileTwo.tsx']
    })
    expect(tree[1]).toMatchObject({
      kind: 'file',
      path: 'README.md',
      name: 'README.md'
    })
    expect(collectDirectoryPaths(tree)).toEqual(['src/a/b'])
  })

  it('detects test file paths and compact header path split', () => {
    expect(isTestFilePath('src/foo/__tests__/bar.test.ts')).toBe(true)
    expect(isTestFilePath('plugins/github/src/ui/GitHubIssuesPage.tsx')).toBe(false)
    expect(isTestFilePath('pkg/handler_test.go')).toBe(true)

    expect(formatCompactDiffPath('src/components/Agent.tsx')).toEqual({
      dir: 'src/components/',
      fileName: 'Agent.tsx'
    })
    expect(formatCompactDiffPath('package.json')).toEqual({
      dir: '',
      fileName: 'package.json'
    })
  })

  it('detects hunk line membership and whitespace-only diffs', () => {
    const wsPatch = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1,2 +1,2 @@',
      '-const x = 1',
      '+const   x =   1',
      ' export default x'
    ].join('\n')
    const [wsParsed] = parsePatchFiles(wsPatch)
    const wsFile = wsParsed.files[0]
    expect(isWhitespaceOnlyFileDiff(wsFile)).toBe(true)
    expect(isLineInFileDiff(wsFile, 1)).toBe(true)
    expect(isLineInFileDiff(wsFile, 50)).toBe(false)
    expect(getFileDiffStats(wsFile)).toEqual({ additions: 1, deletions: 1 })

    const codePatch = [
      'diff --git a/b.ts b/b.ts',
      '--- a/b.ts',
      '+++ b/b.ts',
      '@@ -10,2 +10,2 @@',
      '-const x = 1',
      '+const x = 2',
      ' export default x'
    ].join('\n')
    const [codeParsed] = parsePatchFiles(codePatch)
    expect(isWhitespaceOnlyFileDiff(codeParsed.files[0])).toBe(false)
  })
})
