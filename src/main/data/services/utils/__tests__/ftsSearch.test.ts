import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { sql } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'

import { buildSearchSnippet } from '@main/utils/searchSnippet'

import { type SearchFetchContext, searchWithCursor } from '../ftsSearch'

type TestSearchRow = {
  id: string
  createdAt: number
  searchableText: string
}

type TestSearchItem = {
  id: string
  createdAt: number
  snippet: string
}

describe('searchWithCursor', () => {
  it('uses caller-provided snippet construction', async () => {
    const fetchRows = vi
      .fn()
      .mockReturnValueOnce([{ id: 'message-1', createdAt: 100, searchableText: '**needle**' }])
      .mockReturnValueOnce([])
    const buildSnippet = vi.fn(() => 'custom snippet')

    const result = searchWithCursor<TestSearchRow, TestSearchItem>({
      q: 'needle',
      cursorConfig: {
        fieldMessage: 'must be a valid search cursor',
        errorMessage: 'Invalid search cursor'
      },
      fetchRows,
      getSearchableText: (row) => row.searchableText,
      buildSnippet,
      mapRow: (row, { snippet }) => ({
        item: {
          id: row.id,
          createdAt: row.createdAt,
          snippet
        },
        sort: {
          createdAt: row.createdAt,
          id: row.id
        }
      })
    })

    expect(buildSnippet).toHaveBeenCalledWith('**needle**', ['needle'], 'substring')
    expect(result.items).toEqual([{ id: 'message-1', createdAt: 100, snippet: 'custom snippet' }])
  })

  it('retains a candidate whose search term is between literal comparison operators', () => {
    const text = 'score < 100 and limit > 10'
    const row = { id: 'comparison', createdAt: 100, searchableText: text }
    const result = searchWithCursor<TestSearchRow, TestSearchItem>({
      q: 'limit',
      cursorConfig: { fieldMessage: 'invalid cursor', errorMessage: 'Invalid cursor' },
      fetchRows: ({ offset }) => (offset === 0 ? [row] : []),
      getSearchableText: (candidate) => candidate.searchableText,
      buildSnippet: buildSearchSnippet,
      mapRow: (candidate, { snippet }) => ({
        item: { id: candidate.id, createdAt: candidate.createdAt, snippet },
        sort: { createdAt: candidate.createdAt, id: candidate.id }
      })
    })

    expect(result.items).toEqual([{ id: 'comparison', createdAt: 100, snippet: text }])
  })

  it('retains an email autolink candidate and displays the address without brackets', () => {
    const row = {
      id: 'email-autolink',
      createdAt: 100,
      searchableText: 'Contact <314qa@example.invalid> if 41<42 and demand > 10.'
    }
    const result = searchWithCursor<TestSearchRow, TestSearchItem>({
      q: '314qa@example.invalid',
      cursorConfig: { fieldMessage: 'invalid cursor', errorMessage: 'Invalid cursor' },
      fetchRows: ({ offset }) => (offset === 0 ? [row] : []),
      getSearchableText: (candidate) => candidate.searchableText,
      buildSnippet: buildSearchSnippet,
      mapRow: (candidate, { snippet }) => ({
        item: { id: candidate.id, createdAt: candidate.createdAt, snippet },
        sort: { createdAt: candidate.createdAt, id: candidate.id }
      })
    })

    expect(result.items).toEqual([
      { id: 'email-autolink', createdAt: 100, snippet: 'Contact 314qa@example.invalid if 41<42 and demand > 10.' }
    ])
  })

  it('unwraps an email autolink when the query also contains a comparison operator', () => {
    const row = {
      id: 'email-autolink-after-comparison',
      createdAt: 100,
      searchableText: 'Rule 41<42. Contact <919mcv19qa@example.invalid>.'
    }
    const result = searchWithCursor<TestSearchRow, TestSearchItem>({
      q: '41<42 919mcv19qa@example.invalid',
      cursorConfig: { fieldMessage: 'invalid cursor', errorMessage: 'Invalid cursor' },
      fetchRows: ({ offset }) => (offset === 0 ? [row] : []),
      getSearchableText: (candidate) => candidate.searchableText,
      buildSnippet: buildSearchSnippet,
      mapRow: (candidate, { snippet }) => ({
        item: { id: candidate.id, createdAt: candidate.createdAt, snippet },
        sort: { createdAt: candidate.createdAt, id: candidate.id }
      })
    })

    expect(result.items).toEqual([
      {
        id: 'email-autolink-after-comparison',
        createdAt: 100,
        snippet: 'Rule 41<42. Contact 919mcv19qa@example.invalid.'
      }
    ])
  })

  it.each([
    {
      name: 'unclosed fence',
      id: 'raw-unclosed-fence',
      searchableText: '```jsx\n<MCV_UnclosedCheckout />',
      q: 'MCV_UnclosedCheckout'
    },
    {
      name: 'bare JSX tag',
      id: 'raw-bare-tag',
      searchableText: 'Render <MCV_RawCheckout /> in checkout.',
      q: 'MCV_RawCheckout'
    }
  ])('retains a candidate when $name only matches raw searchableText', ({ id, searchableText, q }) => {
    const buildSnippet = vi.fn(() => 'snippet from raw row')
    const result = searchWithCursor<TestSearchRow, TestSearchItem>({
      q,
      cursorConfig: { fieldMessage: 'invalid cursor', errorMessage: 'Invalid cursor' },
      fetchRows: ({ offset }) => (offset === 0 ? [{ id, createdAt: 100, searchableText }] : []),
      getSearchableText: (row) => row.searchableText,
      buildSnippet,
      mapRow: (row, { snippet }) => ({
        item: { id: row.id, createdAt: row.createdAt, snippet },
        sort: { createdAt: row.createdAt, id: row.id }
      })
    })

    expect(buildSnippet).toHaveBeenCalledWith(searchableText, [q], 'substring')
    expect(result.items).toEqual([{ id, createdAt: 100, snippet: 'snippet from raw row' }])
  })

  it.each([
    {
      name: 'quoted fence',
      id: 'quoted-fence',
      searchableText: '> ```jsx\n> <MCV_QuotedCheckout />\n> ```',
      q: 'MCV_QuotedCheckout',
      expectedSnippet: '<MCV_QuotedCheckout />'
    },
    {
      name: 'long closing fence',
      id: 'long-closing-fence',
      searchableText: '```jsx\n<MCV_LongFenceCheckout />\n````',
      q: 'MCV_LongFenceCheckout',
      expectedSnippet: '<MCV_LongFenceCheckout />'
    },
    {
      name: 'nested tilde fence beside a single-level control',
      id: 'nested-quoted-fence',
      searchableText: '> ~~~html\n> <QaSingleQuoteMarker>\n> ~~~\n\n> > ~~~html\n> > <QaNestedQuoteMarker>\n> > ~~~',
      q: 'QaNestedQuoteMarker',
      expectedSnippet: '<QaNestedQuoteMarker>'
    }
  ])('returns $name matches with a snippet containing the identifier', ({ id, searchableText, q, expectedSnippet }) => {
    const result = searchWithCursor<TestSearchRow, TestSearchItem>({
      q,
      cursorConfig: { fieldMessage: 'invalid cursor', errorMessage: 'Invalid cursor' },
      fetchRows: ({ offset }) => (offset === 0 ? [{ id, createdAt: 100, searchableText }] : []),
      getSearchableText: (row) => row.searchableText,
      buildSnippet: buildSearchSnippet,
      mapRow: (row, { snippet }) => ({
        item: { id: row.id, createdAt: row.createdAt, snippet },
        sort: { createdAt: row.createdAt, id: row.id }
      })
    })

    expect(result.items).toMatchObject([{ id, snippet: expect.stringContaining(expectedSnippet) }])
  })

  it('retains a candidate when one term matches stripped text and another matches only raw text', () => {
    const searchableText = 'Save 50`%` off today. <MCV_RawCheckout />'
    const result = searchWithCursor<TestSearchRow, TestSearchItem>({
      q: '50% MCV_RawCheckout',
      cursorConfig: { fieldMessage: 'invalid cursor', errorMessage: 'Invalid cursor' },
      fetchRows: ({ offset }) => (offset === 0 ? [{ id: 'mixed-match', createdAt: 100, searchableText }] : []),
      getSearchableText: (row) => row.searchableText,
      buildSnippet: buildSearchSnippet,
      mapRow: (row, { snippet }) => ({
        item: { id: row.id, createdAt: row.createdAt, snippet },
        sort: { createdAt: row.createdAt, id: row.id }
      })
    })

    expect(result.items.map((item) => item.id)).toEqual(['mixed-match'])
  })

  it('filters out a candidate when neither raw nor stripped text matches every term', () => {
    const searchableText = 'Render <OtherComponent /> and Save 50`%` off today.'
    const result = searchWithCursor<TestSearchRow, TestSearchItem>({
      q: '50% MCV_RawCheckout',
      cursorConfig: { fieldMessage: 'invalid cursor', errorMessage: 'Invalid cursor' },
      fetchRows: ({ offset }) => (offset === 0 ? [{ id: 'non-match', createdAt: 100, searchableText }] : []),
      getSearchableText: (row) => row.searchableText,
      buildSnippet: buildSearchSnippet,
      mapRow: (row, { snippet }) => ({
        item: { id: row.id, createdAt: row.createdAt, snippet },
        sort: { createdAt: row.createdAt, id: row.id }
      })
    })

    expect(result.items).toEqual([])
  })

  it('rejects an empty raw cursor before fetching rows', async () => {
    const fetchRows = vi.fn(() => [])

    let err: unknown
    try {
      searchWithCursor({
        q: 'needle',
        cursor: '',
        cursorConfig: {
          fieldMessage: 'must be a valid message cursor',
          errorMessage: 'Invalid message cursor'
        },
        fetchRows,
        getSearchableText: () => 'needle',
        buildSnippet: (text) => text,
        mapRow: () => ({
          item: {
            id: 'message-1',
            createdAt: 100,
            snippet: 'needle'
          },
          sort: {
            id: 'message-1',
            createdAt: 100
          }
        })
      })
    } catch (e) {
      err = e
    }
    expect(err).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Invalid message cursor'
    })

    expect(fetchRows).not.toHaveBeenCalled()
  })

  it('continues scanning into a later chunk when the first candidates fail regex validation', async () => {
    const fetchRows = vi
      .fn()
      .mockReturnValueOnce([
        { id: 'rejected-1', createdAt: 400, searchableText: 'haystack only' },
        { id: 'rejected-2', createdAt: 300, searchableText: 'haystack again' }
      ])
      .mockReturnValueOnce([{ id: 'accepted-1', createdAt: 200, searchableText: 'needle appears here' }])

    const result = searchWithCursor<TestSearchRow, TestSearchItem>({
      q: 'needle',
      limit: 1,
      cursorConfig: {
        fieldMessage: 'must be a valid search cursor',
        errorMessage: 'Invalid search cursor'
      },
      fetchRows,
      getSearchableText: (row) => row.searchableText,
      buildSnippet: (text) => text,
      mapRow: (row, { snippet }) => ({
        item: {
          id: row.id,
          createdAt: row.createdAt,
          snippet
        },
        sort: {
          createdAt: row.createdAt,
          id: row.id
        }
      })
    })

    expect(result.items).toEqual([{ id: 'accepted-1', createdAt: 200, snippet: 'needle appears here' }])
    expect(fetchRows.mock.calls.map(([context]) => context.chunkSize)).toEqual([2, 200])
  })

  it.each([
    { matchCount: 300, expectedIds: ['m-0', 'm-1', 'm-2', 'm-3', 'm-4'], expectedCursor: '996:m-4' },
    { matchCount: 3, expectedIds: ['m-0', 'm-1', 'm-2'], expectedCursor: undefined }
  ])(
    'fills a page of five from $matchCount matches with one small query',
    ({ matchCount, expectedIds, expectedCursor }) => {
      const matches = Array.from({ length: matchCount }, (_, index) => ({
        id: `m-${index}`,
        createdAt: 1000 - index,
        searchableText: 'needle'
      }))
      const fetchRows = vi.fn(({ offset, chunkSize }: SearchFetchContext) => matches.slice(offset, offset + chunkSize))

      const result = searchWithCursor<TestSearchRow, TestSearchItem>({
        q: 'needle',
        limit: 5,
        cursorConfig: { fieldMessage: 'invalid cursor', errorMessage: 'Invalid cursor' },
        fetchRows,
        getSearchableText: (row) => row.searchableText,
        buildSnippet: (text) => text,
        mapRow: (row, { snippet }) => ({
          item: { id: row.id, createdAt: row.createdAt, snippet },
          sort: { createdAt: row.createdAt, id: row.id }
        })
      })

      expect(result.items.map((item) => item.id)).toEqual(expectedIds)
      expect(result.nextCursor).toBe(expectedCursor)
      expect(fetchRows.mock.calls.map(([context]) => context.chunkSize)).toEqual([6])
    }
  )

  it('uses the last returned item as the next cursor boundary when limit plus one matches exist', async () => {
    const fetchRows = vi.fn().mockReturnValueOnce([
      { id: 'c', createdAt: 300, searchableText: 'needle newest' },
      { id: 'b', createdAt: 200, searchableText: 'needle middle' },
      { id: 'a', createdAt: 100, searchableText: 'needle oldest' }
    ])

    const result = searchWithCursor<TestSearchRow, TestSearchItem>({
      q: 'needle',
      limit: 2,
      cursorConfig: {
        fieldMessage: 'must be a valid search cursor',
        errorMessage: 'Invalid search cursor'
      },
      fetchRows,
      getSearchableText: (row) => row.searchableText,
      buildSnippet: (text) => text,
      mapRow: (row, { snippet }) => ({
        item: {
          id: row.id,
          createdAt: row.createdAt,
          snippet
        },
        sort: {
          createdAt: row.createdAt,
          id: row.id
        }
      })
    })

    expect(result.items.map((item) => item.id)).toEqual(['c', 'b'])
    expect(result.nextCursor).toBe('200:b')
  })

  it('passes undefined createdAtFromMs when createdAtFrom is not a valid date string', async () => {
    const fetchRows = vi.fn().mockReturnValueOnce([])

    searchWithCursor<TestSearchRow, TestSearchItem>({
      q: 'needle',
      createdAtFrom: 'today',
      cursorConfig: {
        fieldMessage: 'must be a valid search cursor',
        errorMessage: 'Invalid search cursor'
      },
      fetchRows,
      getSearchableText: (row) => row.searchableText,
      buildSnippet: (text) => text,
      mapRow: (row, { snippet }) => ({
        item: {
          id: row.id,
          createdAt: row.createdAt,
          snippet
        },
        sort: {
          createdAt: row.createdAt,
          id: row.id
        }
      })
    })

    expect(fetchRows).toHaveBeenCalledWith(expect.objectContaining({ createdAtFromMs: undefined }))
  })

  it('stops scanning when the candidate ceiling is reached without enough regex-confirmed results', async () => {
    mockMainLoggerService.warn.mockClear()
    const fetchRows = vi.fn().mockReturnValueOnce([
      { id: 'rejected-1', createdAt: 300, searchableText: 'haystack one' },
      { id: 'rejected-2', createdAt: 200, searchableText: 'haystack two' }
    ])

    const result = searchWithCursor<TestSearchRow, TestSearchItem>({
      q: 'needle',
      maxCandidates: 2,
      cursorConfig: {
        fieldMessage: 'must be a valid search cursor',
        errorMessage: 'Invalid search cursor'
      },
      fetchRows,
      getSearchableText: (row) => row.searchableText,
      buildSnippet: (text) => text,
      mapRow: (row, { snippet }) => ({
        item: {
          id: row.id,
          createdAt: row.createdAt,
          snippet
        },
        sort: {
          createdAt: row.createdAt,
          id: row.id
        }
      })
    })

    expect(fetchRows).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ items: [], nextCursor: undefined })
    expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
      'FTS search candidate scan limit reached',
      expect.objectContaining({
        scannedCandidates: 2,
        maxCandidates: 2,
        termCount: 1
      })
    )
    expect(mockMainLoggerService.warn.mock.calls[0]?.[1]).not.toHaveProperty('query')
  })

  it('sets usesFts=false for short/wildcard queries and usesFts=true when FTS fragments exist', () => {
    const fetchShort = vi.fn().mockReturnValueOnce([])
    searchWithCursor<TestSearchRow, TestSearchItem>({
      q: 'ab 50%',
      nonFtsTextColumn: sql.raw('sm.searchable_text'),
      cursorConfig: {
        fieldMessage: 'must be a valid search cursor',
        errorMessage: 'Invalid search cursor'
      },
      fetchRows: fetchShort,
      getSearchableText: (row) => row.searchableText,
      buildSnippet: (text) => text,
      mapRow: () => ({
        item: { id: '1', createdAt: 1, snippet: '' },
        sort: { id: '1', createdAt: 1 }
      })
    })
    expect(fetchShort).toHaveBeenCalledWith(expect.objectContaining({ usesFts: false }))

    const fetchLong = vi.fn().mockReturnValueOnce([])
    searchWithCursor<TestSearchRow, TestSearchItem>({
      q: 'needle ab',
      nonFtsTextColumn: sql.raw('sm.searchable_text'),
      cursorConfig: {
        fieldMessage: 'must be a valid search cursor',
        errorMessage: 'Invalid search cursor'
      },
      fetchRows: fetchLong,
      getSearchableText: (row) => row.searchableText,
      buildSnippet: (text) => text,
      mapRow: () => ({
        item: { id: '1', createdAt: 1, snippet: '' },
        sort: { id: '1', createdAt: 1 }
      })
    })
    expect(fetchLong).toHaveBeenCalledWith(expect.objectContaining({ usesFts: true }))
  })
})
