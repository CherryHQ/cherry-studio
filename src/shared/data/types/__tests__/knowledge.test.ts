import { describe, expect, it } from 'vitest'

import { PosixRelativeFilePathSchema } from '@shared/utils/file'

import {
  DirectoryItemDataSchema,
  FileItemDataSchema,
  getKnowledgeItemConflictKey,
  getKnowledgeItemDisplayTitle,
  getKnowledgeNoteFirstLine,
  getKnowledgePathBasename,
  KnowledgeRelativePathSchema,
  KnowledgeSearchResultSchema
} from '../knowledge'

describe('KnowledgeRelativePathSchema', () => {
  it.each([
    ['a deduped filename', '测试_2.pdf'],
    ['a directory-expanded leaf', 'docs/a.pdf'],
    ['a leading space, which sanitizeFilename does not strip', ' a.pdf'],
    ['a backslash, which is one legal POSIX filename', 'a\\b.txt'],
    ['a name that only Windows would refuse', 'CON.txt']
  ])('accepts %s', (_label, value) => {
    expect(KnowledgeRelativePathSchema.safeParse(value).success).toBe(true)
  })

  it.each([
    ['the material root itself', '.'],
    ['a climb landing back on the root', 'a/..'],
    ['the empty string', ''],
    ['an escape above the root', '../x'],
    ['an absolute path', '/x'],
    ['a null byte', 'a\0b']
  ])('rejects %s', (_label, value) => {
    expect(KnowledgeRelativePathSchema.safeParse(value).success).toBe(false)
  })

  it('returns the value unchanged — the old .trim() desynced a stored path from the file on disk', () => {
    expect(KnowledgeRelativePathSchema.parse(' a.pdf')).toBe(' a.pdf')
  })

  it('owns the containment rule the shape brand deliberately does not', () => {
    // `PosixRelativeFilePathSchema` accepts `../x` — it is a relative path, just one
    // pointing outside its base. Keeping material inside the root is this layer's job.
    expect(PosixRelativeFilePathSchema.safeParse('../escape.md').success).toBe(true)
    expect(KnowledgeRelativePathSchema.safeParse('../escape.md').success).toBe(false)
    expect(KnowledgeRelativePathSchema.safeParse('a/../../escape.md').success).toBe(false)
  })

  it('leaves the reserved .cherry prefix to the filesystem-boundary guard', () => {
    // Shape is fine; `assertSafeKnowledgeRelativePath` owns the business rule.
    expect(KnowledgeRelativePathSchema.safeParse('.cherry/index.sqlite').success).toBe(true)
  })

  it('does not judge whether the value could be restored onto Windows', () => {
    // `CON.txt` and `a\b.txt` are storable POSIX names with no Windows spelling.
    // That is a migration-time conflict, not a reason to refuse the row.
    expect(KnowledgeRelativePathSchema.safeParse('CON.txt').success).toBe(true)
    expect(KnowledgeRelativePathSchema.safeParse('a\\b.txt').success).toBe(true)
  })

  it('gates the persisted item data fields', () => {
    expect(FileItemDataSchema.safeParse({ source: '/a/b.pdf', relativePath: 'b.pdf' }).success).toBe(true)
    expect(FileItemDataSchema.safeParse({ source: '/a/b.pdf', relativePath: '../b.pdf' }).success).toBe(false)
    expect(
      FileItemDataSchema.safeParse({ source: '/a/b.pdf', relativePath: 'b.pdf', indexedRelativePath: '/tmp/b.md' })
        .success
    ).toBe(false)
    expect(DirectoryItemDataSchema.safeParse({ source: '/a/docs', relativePath: 'docs_2' }).success).toBe(true)
    expect(DirectoryItemDataSchema.safeParse({ source: '/a/docs', relativePath: '.' }).success).toBe(false)
    expect(DirectoryItemDataSchema.parse({ source: '/docs/Nested ' }).source).toBe('/docs/Nested ')
    expect(FileItemDataSchema.parse({ source: '/docs/Nested /a.md ', relativePath: 'Nested /a.md ' }).source).toBe(
      '/docs/Nested /a.md '
    )
    expect(DirectoryItemDataSchema.safeParse({ source: '   ' }).success).toBe(false)
    expect(FileItemDataSchema.safeParse({ source: '   ', relativePath: 'a.md' }).success).toBe(false)
  })
})

describe('KnowledgeSearchResultSchema', () => {
  const result = {
    pageContent: 'hello',
    score: 0.9,
    scoreKind: 'relevance',
    rank: 1,
    metadata: {
      itemId: '0198f3f2-7d1a-7abc-8def-123456789abc',
      itemType: 'note',
      source: 'note-1',
      chunkIndex: 0,
      tokenCount: 1
    },
    itemId: '0198f3f2-7d1a-7abc-8def-123456789abc',
    chunkId: 'chunk-1'
  }

  it('accepts explicit chunk metadata', () => {
    expect(KnowledgeSearchResultSchema.parse(result)).toEqual(result)
  })

  it('rejects search results without required metadata fields', () => {
    const invalidResult = {
      ...result,
      metadata: {
        itemId: '0198f3f2-7d1a-7abc-8def-123456789abc',
        itemType: 'note',
        source: 'note-1',
        chunkIndex: 0
      }
    }

    expect(() => KnowledgeSearchResultSchema.parse(invalidResult)).toThrow()
  })
})

describe('getKnowledgePathBasename', () => {
  it('returns the last path segment for posix and windows separators', () => {
    expect(getKnowledgePathBasename('/Users/me/docs/report.pdf')).toBe('report.pdf')
    expect(getKnowledgePathBasename('C:\\Users\\me\\report.pdf')).toBe('report.pdf')
  })

  it('strips trailing separators and falls back to the input', () => {
    expect(getKnowledgePathBasename('/Users/me/projects/downloads/')).toBe('downloads')
    expect(getKnowledgePathBasename('plain-name')).toBe('plain-name')
  })
})

describe('getKnowledgeNoteFirstLine', () => {
  it('returns the first non-empty trimmed line', () => {
    expect(getKnowledgeNoteFirstLine('\n  \n  Meeting notes  \nbody')).toBe('Meeting notes')
    expect(getKnowledgeNoteFirstLine('')).toBe('')
  })
})

describe('getKnowledgeItemDisplayTitle', () => {
  it('prefers the deduped relativePath basename for file items, else the source basename', () => {
    // The deduped stored name keeps "保留全部" copies distinguishable in the list.
    expect(
      getKnowledgeItemDisplayTitle({ type: 'file', data: { source: '/a/b/测试.pdf', relativePath: '测试_2.pdf' } })
    ).toBe('测试_2.pdf')
    expect(getKnowledgeItemDisplayTitle({ type: 'file', data: { source: '/a/b/report.pdf' } })).toBe('report.pdf')
  })

  it('prefers the deduped relativePath basename for directory items, else the source basename', () => {
    // The deduped `raw/` directory name (e.g. `docs_2`) keeps same-named folders distinct in the list.
    expect(
      getKnowledgeItemDisplayTitle({ type: 'directory', data: { source: '/a/b/docs', relativePath: 'docs_2' } })
    ).toBe('docs_2')
    expect(getKnowledgeItemDisplayTitle({ type: 'directory', data: { source: '/a/b/docs' } })).toBe('docs')
  })

  it('prefers the captured snapshot name for note items, then the title, else the first content line', () => {
    expect(
      getKnowledgeItemDisplayTitle({ type: 'note', data: { content: 'Title\nbody', relativePath: 'Title_2.md' } })
    ).toBe('Title_2')
    // Before the first index there is no snapshot yet, so the user's title stands in — otherwise the
    // row would show the body's first line and then visibly flip once indexing lands.
    expect(getKnowledgeItemDisplayTitle({ type: 'note', data: { source: 'Alpha', content: 'Shared\nbody' } })).toBe(
      'Alpha'
    )
    expect(getKnowledgeItemDisplayTitle({ type: 'note', data: { content: 'Title\nbody' } })).toBe('Title')
  })

  it("does not render a migrated note's whole body as its title", () => {
    // The v1 migrator sets `source = content` for legacy notes with no sourceUrl, so the title has
    // to be read a line at a time or the row (and kb_search results) show the entire note.
    const content = 'Meeting notes\n\n- item one\n- item two'
    expect(getKnowledgeItemDisplayTitle({ type: 'note', data: { source: content, content } })).toBe('Meeting notes')
  })

  it('prefers the captured snapshot name over the raw url, else falls back to the url', () => {
    expect(
      getKnowledgeItemDisplayTitle({ type: 'url', data: { url: 'https://x.com', relativePath: 'Page Title.md' } })
    ).toBe('Page Title')
    expect(getKnowledgeItemDisplayTitle({ type: 'url', data: { source: 'https://x.com', url: 'https://x.com' } })).toBe(
      'https://x.com'
    )
  })
})

describe('getKnowledgeItemConflictKey', () => {
  it('keys file and directory off the full source path, not the basename', () => {
    // relativePath is ignored: detection compares original paths on both sides.
    expect(getKnowledgeItemConflictKey({ type: 'file', data: { source: '/a/report.pdf' } })).toBe('/a/report.pdf')
    expect(getKnowledgeItemConflictKey({ type: 'directory', data: { source: '/a/docs' } })).toBe('/a/docs')
    expect(
      getKnowledgeItemConflictKey({ type: 'file', data: { source: '/a/test.md', relativePath: 'test_2.md' } })
    ).toBe('/a/test.md')
  })

  it('gives same-basename files in different folders distinct keys (no phantom conflict)', () => {
    expect(getKnowledgeItemConflictKey({ type: 'file', data: { source: '/a/report.docx' } })).not.toBe(
      getKnowledgeItemConflictKey({ type: 'file', data: { source: '/b/report.docx' } })
    )
  })

  it('gives the same source path the same key (real same-path conflict still fires)', () => {
    expect(getKnowledgeItemConflictKey({ type: 'file', data: { source: '/a/report.docx' } })).toBe(
      getKnowledgeItemConflictKey({ type: 'file', data: { source: '/a/report.docx' } })
    )
    // A trailing separator on a directory source does not change the key.
    expect(getKnowledgeItemConflictKey({ type: 'directory', data: { source: '/a/docs/' } })).toBe(
      getKnowledgeItemConflictKey({ type: 'directory', data: { source: '/a/docs' } })
    )
  })

  it('keeps a non-empty key for a POSIX root source (so it can still collide and be replaced)', () => {
    // A byte-exact trailing-trim would reduce `/` to '', which detection excludes —
    // selecting `/` twice would then never conflict. The root must stay a real key.
    const rootKey = getKnowledgeItemConflictKey({ type: 'directory', data: { source: '/' } })
    expect(rootKey).not.toBe('')
    expect(rootKey).toBe(getKnowledgeItemConflictKey({ type: 'directory', data: { source: '/' } }))
  })

  it('treats equivalent Windows and UNC spellings as the same path', () => {
    // The accepted path contract preserves both separator spellings; a byte-exact key
    // would wrongly treat them as different sources.
    expect(getKnowledgeItemConflictKey({ type: 'file', data: { source: 'C:\\Docs\\a.pdf' } })).toBe(
      getKnowledgeItemConflictKey({ type: 'file', data: { source: 'C:/Docs/a.pdf' } })
    )
    expect(getKnowledgeItemConflictKey({ type: 'file', data: { source: '\\\\server\\share\\a.pdf' } })).toBe(
      getKnowledgeItemConflictKey({ type: 'file', data: { source: '//server/share/a.pdf' } })
    )
  })

  it('returns an empty key for an empty source (excluded from detection)', () => {
    expect(getKnowledgeItemConflictKey({ type: 'file', data: { source: '' } })).toBe('')
    expect(getKnowledgeItemConflictKey({ type: 'file', data: {} })).toBe('')
  })

  it('keys note off the same name it displays, so replace cannot purge a differently-titled note', () => {
    // Two notes the user gave distinct titles must not collide just because their bodies open with
    // the same line — `replace` would delete the existing one, content and all.
    expect(getKnowledgeItemConflictKey({ type: 'note', data: { source: 'Alpha', content: 'Shared\nbody1' } })).toBe(
      'Alpha'
    )
    expect(getKnowledgeItemConflictKey({ type: 'note', data: { source: 'Beta', content: 'Shared\nbody2' } })).toBe(
      'Beta'
    )
    // ...and the converse: one title, differing first lines, still collides.
    expect(getKnowledgeItemConflictKey({ type: 'note', data: { source: 'Alpha', content: 'one\nbody' } })).toBe('Alpha')
    // An existing note keys off its deduped snapshot name, so replace targets a single copy.
    expect(getKnowledgeItemConflictKey({ type: 'note', data: { source: 'Alpha', relativePath: 'Alpha_2.md' } })).toBe(
      'Alpha_2'
    )
    // Untitled notes still fall back to the first line.
    expect(getKnowledgeItemConflictKey({ type: 'note', data: { content: 'Title\nbody' } })).toBe('Title')
  })

  it('normalizes a raw note title to the snapshot slug an indexed note is stored under', () => {
    // `Q4: plan` is captured as `Q4_ plan.md`, so keying the add-input off the raw title would miss
    // the re-add of any ordinary title containing a character sanitizeFilename rewrites.
    expect(getKnowledgeItemConflictKey({ type: 'note', data: { source: 'Q4: plan', content: 'draft' } })).toBe(
      'Q4_ plan'
    )
    expect(
      getKnowledgeItemConflictKey({ type: 'note', data: { source: 'Q4: plan', relativePath: 'Q4_ plan.md' } })
    ).toBe('Q4_ plan')
  })

  it('keeps an unnamed note on the empty key so detection skips it', () => {
    expect(getKnowledgeItemConflictKey({ type: 'note', data: { source: '', content: '' } })).toBe('')
  })

  it('keys url off the raw url, ignoring any captured snapshot name', () => {
    // Detection must match real duplicate urls even after one side captured a snapshot
    // whose display title diverges from the url.
    expect(
      getKnowledgeItemConflictKey({ type: 'url', data: { url: 'https://x.com', relativePath: 'Page Title.md' } })
    ).toBe('https://x.com')
  })
})
