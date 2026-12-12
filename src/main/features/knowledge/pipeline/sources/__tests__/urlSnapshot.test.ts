import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as PathStorage from '../../../pathStorage'

const { writeFileIntoKnowledgeBaseAtMock } = vi.hoisted(() => ({
  writeFileIntoKnowledgeBaseAtMock: vi.fn()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ error: vi.fn(), info: vi.fn(), warn: vi.fn() })
  }
}))

// Keep reserveImportedFileRelativePath real (it is pure); only stub the disk write so
// the test exercises name derivation + dedupe without touching the filesystem.
vi.mock('../../../pathStorage', async () => {
  const actual = await vi.importActual<typeof PathStorage>('../../../pathStorage')
  return { ...actual, writeFileIntoKnowledgeBaseAt: writeFileIntoKnowledgeBaseAtMock }
})

const { buildUrlSnapshotFile, deriveUrlSnapshotSlug, captureUrlSnapshotFile } = await import('../urlSnapshot')
const { stripOkfFrontmatter } = await import('../okfFrontmatter')

describe('deriveUrlSnapshotSlug', () => {
  it('uses the first markdown heading', () => {
    expect(deriveUrlSnapshotSlug('# Quarterly Report\n\nbody', 'https://x.com')).toBe('Quarterly Report')
  })

  it('uses the first non-empty line when there is no heading', () => {
    expect(deriveUrlSnapshotSlug('\n\nJust a line\nmore', 'https://x.com')).toBe('Just a line')
  })

  it('sanitizes filesystem-forbidden characters out of the heading', () => {
    expect(deriveUrlSnapshotSlug('# A/B:C', 'https://x.com')).toBe('A_B_C')
  })

  it('falls back to the URL host and last path segment when the markdown has no title', () => {
    expect(deriveUrlSnapshotSlug('   \n  ', 'https://example.com/docs/page')).toBe('example.com-page')
  })

  it('decodes the percent-encoded path segment it derives the file name from', () => {
    // `new URL().pathname` keeps percent escapes, so a non-ASCII or spaced title used to be
    // written to disk as `docs.example.com-%E4%BD%BF...`.
    expect(deriveUrlSnapshotSlug('   \n  ', 'https://docs.example.com/guide/使用指南')).toBe(
      'docs.example.com-使用指南'
    )
    expect(deriveUrlSnapshotSlug('   \n  ', 'https://docs.example.com/guide/getting%20started')).toBe(
      'docs.example.com-getting started'
    )
  })

  it('keeps a segment with a malformed escape instead of dropping the stem', () => {
    expect(deriveUrlSnapshotSlug('   \n  ', 'https://docs.example.com/guide/100%')).toBe('docs.example.com-100%')
  })
})

describe('buildUrlSnapshotFile', () => {
  it.each(['page title', 'URL fallback'])(
    'keeps the snapshot title and slug valid when truncating the %s',
    (source) => {
      const url = 'https://example.com/'
      const prefix = 'a'.repeat(79)
      const { slug, fileText } =
        source === 'page title'
          ? buildUrlSnapshotFile(url, '', '2026-01-01T00:00:00.000Z', `${prefix}😀 tail`)
          : buildUrlSnapshotFile(`${url}${'a'.repeat(67)}😀tail`, '', '2026-01-01T00:00:00.000Z')
      const title = source === 'page title' ? prefix : `example.com-${'a'.repeat(67)}`

      expect(slug).toBe(title)
      expect(fileText).toContain(`title: "${title}"\n`)
    }
  )
})

describe('captureUrlSnapshotFile', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // The real writer returns the relative path it wrote to; mirror that.
    writeFileIntoKnowledgeBaseAtMock.mockImplementation(async (_baseId: string, relativePath: string) => relativePath)
  })

  it('writes the snapshot under a heading-derived name and returns its relative path', async () => {
    const markdown = '# My Page\n\nbody'
    const relativePath = await captureUrlSnapshotFile('kb-1', 'https://example.com/p', markdown, new Set())

    expect(relativePath).toBe('My Page.md')
    expect(writeFileIntoKnowledgeBaseAtMock).toHaveBeenCalledWith('kb-1', 'My Page.md', expect.any(String))
  })

  it('prefixes the markdown with an OKF frontmatter block that strips back off exactly', async () => {
    const markdown = '# My Page\n\nbody'
    await captureUrlSnapshotFile('kb-1', 'https://example.com/p', markdown, new Set())

    const written = writeFileIntoKnowledgeBaseAtMock.mock.calls[0][2] as string
    expect(written).toMatch(/^---\ntype: "URL"\ntitle: "My Page"\nresource: "https:\/\/example\.com\/p"\n/)
    expect(written).toMatch(/timestamp: "\d{4}-\d{2}-\d{2}T[^"]+"\n/)
    expect(stripOkfFrontmatter(written)).toBe(markdown)
  })

  it('uses the fetched page title instead of markdown section links', async () => {
    const markdown =
      'Intro text\n\n## Install[\u200b](https://example.com/docs#install "Direct link to Install")\n\nbody'
    const relativePath = await captureUrlSnapshotFile(
      'kb-1',
      'https://example.com/docs',
      markdown,
      new Set(),
      'Example Documentation'
    )

    expect(relativePath).toBe('Example Documentation.md')
    const written = writeFileIntoKnowledgeBaseAtMock.mock.calls[0][2] as string
    expect(written).toContain('title: "Example Documentation"')
    expect(stripOkfFrontmatter(written)).toBe(markdown)
  })

  it('uses the user name for the snapshot title and a safe collision-free file stem', async () => {
    const markdown = '# Different page title\n\nbody'
    const relativePath = await captureUrlSnapshotFile(
      'kb-1',
      'https://example.com/docs',
      markdown,
      new Set(['Research_ notes.md']),
      'Fetched title',
      '  Research: notes  '
    )
    expect(relativePath).toBe('Research_ notes_1.md')
    const written = writeFileIntoKnowledgeBaseAtMock.mock.calls[0][2] as string
    expect(written).toContain('title: "Research: notes"')
    expect(stripOkfFrontmatter(written)).toBe(markdown)
  })

  it('uses the fetched title when the optional name is blank', async () => {
    expect(
      await captureUrlSnapshotFile('kb-1', 'https://example.com', '# Heading', new Set(), 'Fetched title', '  ')
    ).toBe('Fetched title.md')
  })

  it('renames around an already-reserved snapshot name', async () => {
    const reserved = new Set<string>(['My Page.md'])
    const relativePath = await captureUrlSnapshotFile('kb-1', 'https://example.com/p', '# My Page\n\nbody', reserved)

    expect(relativePath).toBe('My Page_1.md')
    expect(writeFileIntoKnowledgeBaseAtMock).toHaveBeenCalledWith('kb-1', 'My Page_1.md', expect.any(String))
  })
})
