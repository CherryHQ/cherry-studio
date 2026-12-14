import path from 'node:path'

import { describe, expect, it } from 'vitest'

import type { PosixRelativeFilePath } from '@shared/utils/file'

import {
  hasMaterialUnderDirectoryPrefixes,
  isIndependentDirectoryChild,
  nextFreeKnowledgeRelativePath
} from '../knowledge'

describe('nextFreeKnowledgeRelativePath', () => {
  const free =
    (taken: string[]) =>
    (candidate: string): boolean =>
      !taken.includes(candidate)

  it('returns the bare path when it is free', () => {
    expect(nextFreeKnowledgeRelativePath('report.pdf', free([]))).toBe('report.pdf')
  })

  it('inserts a `_N` suffix before the extension on collision', () => {
    expect(nextFreeKnowledgeRelativePath('report.pdf', free(['report.pdf']))).toBe('report_1.pdf')
  })

  it('advances the suffix past every taken variant', () => {
    expect(nextFreeKnowledgeRelativePath('report.pdf', free(['report.pdf', 'report_1.pdf', 'report_2.pdf']))).toBe(
      'report_3.pdf'
    )
  })

  it('handles a name with no extension', () => {
    expect(nextFreeKnowledgeRelativePath('notes', free(['notes']))).toBe('notes_1')
  })

  it('keeps directory segments and only suffixes the file stem', () => {
    expect(nextFreeKnowledgeRelativePath('sub/dir/report.md', free(['sub/dir/report.md']))).toBe('sub/dir/report_1.md')
  })

  it('keeps a deduplicated filename within the filesystem limit', () => {
    const relativePath = `sub/${'a'.repeat(251)}.pdf`

    const result = nextFreeKnowledgeRelativePath(relativePath, free([relativePath]))

    expect(result).toBe(`sub/${'a'.repeat(249)}_1.pdf`)
    expect(path.posix.basename(result)).toHaveLength(255)
  })

  it('keeps an unusually long extension within the filesystem limit', () => {
    const relativePath = `a.${'x'.repeat(253)}`

    const result = nextFreeKnowledgeRelativePath(relativePath, free([relativePath]))

    expect(result).toBe(`_1.${'x'.repeat(252)}`)
    expect(result).toHaveLength(255)
  })

  it('removes a Windows-invalid ending exposed by truncating an extension', () => {
    const relativePath = `a.${'x'.repeat(251)} y`

    const result = nextFreeKnowledgeRelativePath(relativePath, free([relativePath]))

    expect(result).toBe(`_1.${'x'.repeat(251)}`)
    expect(result).not.toMatch(/[\s.]$/)
  })

  it('appends the suffix after a dotted name when splitExtension is false', () => {
    // A directory prefix is not a filename: `report.v2` must dedupe to `report.v2_1`,
    // not `report_1.v2` (which would split a meaningful name on a non-extension dot).
    expect(nextFreeKnowledgeRelativePath('report.v2', free(['report.v2']), false)).toBe('report.v2_1')
  })

  it('lets the predicate veto several related paths per candidate', () => {
    // A candidate is only free when both it and its ".md" sibling are untaken.
    const taken = new Set(['report.md'])
    const result = nextFreeKnowledgeRelativePath('report.pdf', (candidate) => {
      const sibling = candidate.replace(/\.[^.]+$/, '.md')
      return !taken.has(candidate) && !taken.has(sibling)
    })
    expect(result).toBe('report_1.pdf')
  })
})

describe('directory move eligibility', () => {
  it.each([
    ['note', 'note', true],
    ['url', 'https://example.org', true],
    ['file', '/outside/a', true],
    ['file', '/docs/.hidden', true],
    ['file', '/docs/sub/a', true],
    ['directory', '/docs/sub/nested', true],
    ['directory', '/docs/.hidden', true],
    ['file', '/docs/a', false],
    ['directory', '/docs/Nested ', false]
  ] as const)('classifies %s %s by its direct parent', (type, source, expected) => {
    expect(isIndependentDirectoryChild('/docs', { type, data: { source } })).toBe(expected)
  })
  it('keeps expanded files with an independent directory', () => {
    expect(isIndependentDirectoryChild('/outside', { type: 'file', data: { source: '/outside/a' } })).toBe(false)
  })
  it('matches exact raw path segments for both original and indexed files', () => {
    const prefixes = new Set(['docs/'])
    const matches = (relativePath: string, indexedRelativePath?: string) =>
      hasMaterialUnderDirectoryPrefixes(
        [
          {
            type: 'file',
            data: {
              source: '/a',
              relativePath: relativePath as PosixRelativeFilePath,
              indexedRelativePath: indexedRelativePath as PosixRelativeFilePath
            }
          }
        ],
        prefixes
      )
    expect(matches('docs_2/a.pdf')).toBe(false)
    expect(matches('docs')).toBe(true)
    expect(matches('docs/a.pdf')).toBe(true)
    expect(matches('a.pdf', 'docs/a.md')).toBe(true)
  })
})
