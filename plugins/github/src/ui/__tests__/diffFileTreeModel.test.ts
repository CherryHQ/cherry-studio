import { describe, expect, it } from 'vitest'

import {
  buildCompactedDiffFileTree,
  collectDirectoryPaths,
  formatCompactDiffPath,
  isLineInFileDiff,
  isTestFilePath,
  parseUnifiedDiffFiles
} from '../../diffFileTreeModel'

describe('diffFileTreeModel', () => {
  it('keeps filename whitespace while discarding tab-delimited header timestamps', () => {
    const files = parseUnifiedDiffFiles(
      [
        'diff --git a/name b/name',
        '--- a/name',
        '+++ b/name',
        '@@ -1 +1 @@',
        '-a',
        '+b',
        'diff --git a/name  b/name ',
        '--- a/name \t',
        '+++ b/name \t2026-01-01',
        '@@ -1 +1 @@',
        '-c',
        '+d',
        'diff --git "a/name\\t " "b/name\\t "',
        '--- "a/name\\t "\t',
        '+++ "b/name\\t "\t',
        '@@ -1 +1 @@',
        '-e',
        '+f'
      ].join('\n')
    )
    expect(files.map((file) => file.path)).toEqual(['name', 'name ', 'name\t '])
    expect(files.map((file) => file.status)).toEqual(['M', 'M', 'M'])
  })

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

  it('parses multi-file unified diffs, statuses, quoted UTF-8 paths, whitespace-only changes, and hunk ranges', () => {
    const multiPatch = [
      'diff --git a/ws.ts b/ws.ts',
      '--- a/ws.ts',
      '+++ b/ws.ts',
      '@@ -1,2 +1,2 @@',
      '-const x = 1',
      '+const   x =   1',
      ' export default x',
      'diff --git a/code.ts b/code.ts',
      '--- a/code.ts',
      '+++ b/code.ts',
      '@@ -10,2 +10,2 @@',
      '-const x = 1',
      '+const x = 2',
      ' export default x',
      'diff --git "a/docs/\\344\\270\\255\\346\\226\\207.md" "b/docs/\\344\\270\\255\\346\\226\\207.md"',
      'new file mode 100644',
      '--- /dev/null',
      '+++ "b/docs/\\344\\270\\255\\346\\226\\207.md"',
      '@@ -0,0 +1,2 @@',
      '+line 1',
      '+line 2',
      'diff --git a/old.ts b/new.ts',
      'similarity index 90%',
      'rename from old.ts',
      'rename to new.ts',
      '--- a/old.ts',
      '+++ b/new.ts',
      '@@ -4 +4 @@',
      '-oldLine()',
      '+newLine()',
      'diff --git a/removed.ts b/removed.ts',
      'deleted file mode 100644',
      '--- a/removed.ts',
      '+++ /dev/null',
      '@@ -2,2 +0,0 @@',
      '-gone 1',
      '-gone 2'
    ].join('\n')

    const files = parseUnifiedDiffFiles(multiPatch)
    expect(files).toHaveLength(5)

    const [wsFile, codeFile, addedUtf8, renamedFile, deletedFile] = files
    expect(wsFile).toMatchObject({
      path: 'ws.ts',
      status: 'M',
      additions: 1,
      deletions: 1,
      isWhitespaceOnly: true
    })
    expect(isLineInFileDiff(wsFile, 1)).toBe(true)
    expect(isLineInFileDiff(wsFile, 50)).toBe(false)

    expect(codeFile).toMatchObject({
      path: 'code.ts',
      status: 'M',
      additions: 1,
      deletions: 1,
      isWhitespaceOnly: false
    })
    expect(codeFile.patch).toContain('diff --git a/code.ts b/code.ts')
    expect(isLineInFileDiff(codeFile, 10, 'deletions')).toBe(true)
    expect(isLineInFileDiff(codeFile, 11, 'additions')).toBe(true)
    expect(isLineInFileDiff(codeFile, 12, 'additions')).toBe(false)

    expect(addedUtf8).toMatchObject({
      path: 'docs/中文.md',
      status: 'A',
      additions: 2,
      deletions: 0,
      isWhitespaceOnly: false
    })

    expect(renamedFile).toMatchObject({
      path: 'new.ts',
      prevPath: 'old.ts',
      status: 'R',
      additions: 1,
      deletions: 1
    })
    expect(isLineInFileDiff(renamedFile, 4)).toBe(true)

    expect(deletedFile).toMatchObject({
      path: 'removed.ts',
      status: 'D',
      additions: 0,
      deletions: 2,
      isWhitespaceOnly: false
    })
    expect(isLineInFileDiff(deletedFile, 3, 'deletions')).toBe(true)
    expect(isLineInFileDiff(deletedFile, 1, 'additions')).toBe(false)
  })

  it('does not misclassify files whose path contains " b/" as renames and handles quoted rename targets', () => {
    const patch = [
      'diff --git a/foo b/bar.txt b/foo b/bar.txt',
      '--- a/foo b/bar.txt',
      '+++ b/foo b/bar.txt',
      '@@ -1 +1 @@',
      '-old',
      '+new',
      'diff --git a/dir b/file.ts b/dir b/file.ts',
      '--- a/dir b/file.ts',
      '+++ b/dir b/file.ts',
      '@@ -1 +1 @@',
      '-a',
      '+b',
      'diff --git a/plain.ts "b/dir/with b/space.ts"',
      'similarity index 100%',
      'rename from plain.ts',
      'rename to dir/with b/space.ts'
    ].join('\n')

    const files = parseUnifiedDiffFiles(patch)
    expect(files).toHaveLength(3)
    expect(files[0]).toMatchObject({
      path: 'foo b/bar.txt',
      status: 'M'
    })
    expect(files[0]?.prevPath).toBeUndefined()
    expect(files[1]).toMatchObject({
      path: 'dir b/file.ts',
      status: 'M'
    })
    expect(files[1]?.prevPath).toBeUndefined()
    expect(files[2]).toMatchObject({
      path: 'dir/with b/space.ts',
      prevPath: 'plain.ts',
      status: 'R'
    })
  })
})
