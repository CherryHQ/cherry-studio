import { describe, expect, it } from 'vitest'

import type { DiffFileSummary } from '@cherrystudio/protocol/ui/diff'

import { applyDiffFileFilters, isGeneratedFilePath, isTestFilePath } from '../diffFileFilters'

function makeFile(path: string, digest = `digest:${path}`): DiffFileSummary {
  return {
    path,
    previousPath: null,
    kind: 'modified',
    additions: 1,
    deletions: 1,
    binary: false,
    contentDigest: digest
  }
}

describe('diffFileFilters', () => {
  it('identifies test and generated file paths deterministically', () => {
    expect(isTestFilePath('src/foo/__tests__/bar.test.ts')).toBe(true)
    expect(isTestFilePath('src/foo/bar.spec.tsx')).toBe(true)
    expect(isTestFilePath('pkg/foo_test.go')).toBe(true)
    expect(isTestFilePath('src/foo/test_bar.py')).toBe(true)
    expect(isTestFilePath('src/foo/bar.ts')).toBe(false)

    expect(isGeneratedFilePath('pnpm-lock.yaml')).toBe(true)
    expect(isGeneratedFilePath('src/foo/__snapshots__/bar.snap')).toBe(true)
    expect(isGeneratedFilePath('dist/bundle.min.js')).toBe(true)
    expect(isGeneratedFilePath('src/foo/bar.ts')).toBe(false)
  })

  it('applies search, hideTests, hideIgnored, hideGenerated, and content-keyed hideReviewed together', () => {
    const files = [
      makeFile('src/app.ts', 'v1'),
      makeFile('src/app.test.ts', 'v1'),
      makeFile('.context/cherry-electron-dev/step2.mjs', 'v1'),
      makeFile('pnpm-lock.yaml', 'v1'),
      makeFile('src/done.ts', 'done-v1'),
      makeFile('src/changed.ts', 'changed-v2')
    ]
    const result = applyDiffFileFilters(files, {
      query: '',
      hideTests: true,
      hideIgnored: true,
      hideGenerated: true,
      hideReviewed: true,
      ignoredPaths: new Set(['.context/cherry-electron-dev/step2.mjs']),
      reviewedFiles: {
        'src/done.ts': { contentDigest: 'done-v1', reviewedAt: 10 },
        // Stale digest must NOT hide the file when content changed.
        'src/changed.ts': { contentDigest: 'changed-v1', reviewedAt: 10 }
      }
    })

    expect(result.visibleFiles.map((f) => f.path)).toEqual(['src/app.ts', 'src/changed.ts'])
    expect(result.hiddenCounts).toEqual({
      total: 4,
      search: 0,
      tests: 1,
      ignored: 1,
      generated: 1,
      reviewed: 1
    })
    expect(result.activeToggleCount).toBe(4)
  })
})
