import { afterEach, describe, expect, it, vi } from 'vitest'

import { KB_SEARCH_NO_MATCHES_PREFIX, kbManageInputSchema, kbTreeOutputSchema } from '@shared/ai/builtinTools'

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() }) }
}))

const {
  knowledgeSearchMock,
  addItemsMock,
  createBaseMock,
  getOrganizationTreeMock,
  listBasesForDiscoveryMock,
  listRootItemsMock
} = vi.hoisted(() => ({
  knowledgeSearchMock: vi.fn<() => Promise<unknown[]>>(),
  addItemsMock: vi.fn<() => Promise<unknown>>(),
  createBaseMock: vi.fn<() => Promise<unknown>>(),
  getOrganizationTreeMock: vi.fn(),
  listBasesForDiscoveryMock: vi.fn(),
  listRootItemsMock: vi.fn()
}))
vi.mock('@application', () => ({
  application: {
    get: (name: string) => {
      if (name === 'KnowledgeService') {
        return {
          search: knowledgeSearchMock,
          addItems: addItemsMock,
          createBase: createBaseMock,
          getOrganizationTree: getOrganizationTreeMock,
          listBasesForDiscovery: listBasesForDiscoveryMock,
          listRootItems: listRootItemsMock
        }
      }
      throw new Error(`Unexpected application.get(${name})`)
    }
  }
}))

import {
  KNOWLEDGE_LOOKUP_ERROR_NOTE,
  knowledgeListModelOutput,
  knowledgeManageModelOutput,
  knowledgeReadModelOutput,
  knowledgeSearchModelOutput,
  manageKnowledge,
  listOrOutlineKnowledge,
  searchKnowledge
} from '../knowledgeLookup'

afterEach(() => vi.restoreAllMocks())

describe('searchKnowledge', () => {
  it('guides the model to list bases and retry an empty search with query refinement strategies', () => {
    const result = knowledgeSearchModelOutput([])
    expect(result.type).toBe('text')
    const value = result.value as string
    expect(value.startsWith(`${KB_SEARCH_NO_MATCHES_PREFIX} `)).toBe(true)
    expect(value).toMatch(/call kb_list first.*retry kb_search/)
    expect(value).toMatch(
      /domain-neutral terms.*without domain-specific nouns.*embedding recall clusters by topic domain/
    )
    expect(value).toMatch(/alternate access paths.*concept names.*author names.*synonyms/)
  })

  it('passes non-empty search results through as json and maps lookup errors to the error note', () => {
    const hits = [{ id: 'abc-1', content: 'matched chunk', score: 0.8 }]
    expect(knowledgeSearchModelOutput(hits)).toEqual({ type: 'json', value: hits })
    expect(knowledgeSearchModelOutput({ error: 'vector store down' })).toEqual({
      type: 'text',
      value: KNOWLEDGE_LOOKUP_ERROR_NOTE
    })
  })

  it('tags each hit with the base it came from', async () => {
    // conceptId is base-relative, so without baseId two bases' `README.md` are
    // indistinguishable downstream — and kb_read needs the baseId to follow a hit up.
    knowledgeSearchMock
      .mockResolvedValueOnce([
        { pageContent: 'from A', score: 0.9, conceptId: 'README.md', title: 'README', metadata: { itemType: 'file' } }
      ])
      .mockResolvedValueOnce([
        { pageContent: 'from B', score: 0.8, conceptId: 'README.md', title: 'README', metadata: { itemType: 'file' } }
      ])

    const output = (await searchKnowledge('query', ['base1', 'base2'], [])) as Array<{
      baseId: string
      conceptId: string
    }>

    expect(output.map((r) => [r.baseId, r.conceptId])).toEqual([
      ['base1', 'README.md'],
      ['base2', 'README.md']
    ])
  })
})

// `toModelOutput` re-runs over every stored tool part on each turn, so a part whose output no longer
// matches a known shape must render a note. Throwing there fails the whole request — the reported
// symptom was a knowledge-base conversation that could not be continued until the base was removed.
describe('model output formatters on unreadable stored output', () => {
  const listInput = { query: null, groupId: null, baseId: null, cursor: null }

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a rendered marker string', '<persisted-output>…</persisted-output>'],
    ['an MCP result envelope', { content: [{ type: 'text', text: 'kb_list output' }] }],
    ['an object with neither items nor nodes', {}],
    ['nodes without the array', { baseId: 'base1', nodes: undefined }],
    ['items without the array', { total: 3, items: undefined }]
  ])('kb_list renders the note for %s instead of throwing', (_label, output) => {
    expect(knowledgeListModelOutput(output as never, listInput)).toEqual({
      type: 'text',
      value: expect.any(String)
    })
  })

  it('kb_list still renders its known shapes', () => {
    expect(knowledgeListModelOutput({ items: [{ id: 'b1' }], total: 1 } as never, listInput)).toEqual({
      type: 'json',
      value: { items: [{ id: 'b1' }], total: 1 }
    })
    expect(
      knowledgeListModelOutput(
        { baseId: 'b1', totalItems: 0, truncated: false, nodes: [] },
        {
          ...listInput,
          baseId: 'b1'
        }
      )
    ).toEqual({ type: 'text', value: expect.any(String) })
  })

  it('kb_read and kb_manage render the note for a non-object output', () => {
    expect(knowledgeReadModelOutput(undefined as never)).toEqual({
      type: 'text',
      value: expect.any(String)
    })
    expect(knowledgeManageModelOutput('marker' as never)).toEqual({
      type: 'text',
      value: expect.any(String)
    })
  })
})

// kb_manage add with `type: file` stores the absolute path as the row's source
// identifier, not the basename — reindex re-acquires from source, so a
// basename-only source silently breaks every refresh (issue #19954).
describe('manageKnowledge add for file type', () => {
  it('persists the absolute path as source so kb_manage refresh can find it (REGRESSION #19954)', async () => {
    addItemsMock.mockResolvedValueOnce({ status: 'added' })

    const result = await manageKnowledge(
      { action: 'add', baseId: 'base-1', type: 'file', path: 'D:\\AI_Model_tmp\\test.md' },
      []
    )

    expect(result).toEqual({ action: 'add', added: ['D:\\AI_Model_tmp\\test.md'] })
    expect(addItemsMock).toHaveBeenCalledWith('base-1', [
      expect.objectContaining({
        type: 'file',
        data: expect.objectContaining({
          source: 'D:\\AI_Model_tmp\\test.md',
          path: 'D:\\AI_Model_tmp\\test.md'
        })
      })
    ])
  })
})

// Synthesis file-back (issue #31382): a note add carrying `sources` becomes a Synthesis snapshot.
// The tool layer resolves concept references to §5.1 resource strings (same-base bundle-relative,
// cross-base kb://) preserving the exact material path kb_search reported — appending `.md` merged
// `report.txt` with `report.txt.md` into one identity (PR #31408 review finding 2). The §5.2
// `verified` record is only stamped when the runtime proves a human approval was actually
// consumed (review finding 4): manageKnowledge takes that evidence as a third argument and
// omits `verified` without it.
describe('manageKnowledge add for synthesis notes', () => {
  it('resolves sources verbatim and attaches synthesis metadata for an approved add', async () => {
    addItemsMock.mockResolvedValueOnce({ status: 'added' })

    const result = await manageKnowledge(
      {
        action: 'add',
        baseId: 'base-1',
        type: 'note',
        content: '# Analysis\n\nA implies B.',
        title: 'Analysis',
        sources: [{ conceptId: 'readme.md' }, { baseId: 'base-2', conceptId: 'docs/policy.md', title: 'Policy' }]
      },
      [],
      { humanApproved: true }
    )

    expect(result).toEqual({ action: 'add', added: ['Analysis'] })
    expect(addItemsMock).toHaveBeenCalledWith('base-1', [
      expect.objectContaining({
        type: 'note',
        data: expect.objectContaining({
          synthesis: {
            sources: [
              { resource: '/readme.md', title: undefined },
              { resource: 'kb://base-2/docs/policy.md', title: 'Policy' }
            ],
            generated: { by: 'cherry-agent', at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) },
            verified: { by: 'human:owner', at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) }
          }
        })
      })
    ])
  })

  // Review finding 4: `kb_manage` can be set to run automatically — an automatic execution has
  // no human review to record, so claiming `human:owner` would fabricate a trust classification.
  it('omits the human verification record when no approval evidence is supplied', async () => {
    addItemsMock.mockResolvedValueOnce({ status: 'added' })

    await manageKnowledge(
      {
        action: 'add',
        baseId: 'base-1',
        type: 'note',
        content: 'body',
        title: 'Auto',
        sources: [{ conceptId: 'a.md' }]
      },
      []
    )

    const call = addItemsMock.mock.calls.at(-1) as unknown as [
      string,
      { data: { synthesis: Record<string, unknown> } }[]
    ]
    expect(call[1][0].data.synthesis).not.toHaveProperty('verified')
    expect(call[1][0].data.synthesis.generated).toEqual({
      by: 'cherry-agent',
      at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/)
    })
  })

  // Review finding 2: `report.txt` and `report.txt.md` are two documents a base can hold; the
  // old `.md` append collapsed both provenances onto the same resource string.
  it('keeps distinct resources for paths differing by a trailing .md', async () => {
    addItemsMock.mockResolvedValueOnce({ status: 'added' })

    await manageKnowledge(
      {
        action: 'add',
        baseId: 'base-1',
        type: 'note',
        content: 'body',
        title: 'Report',
        sources: [{ conceptId: 'report.txt' }, { conceptId: 'report.txt.md' }]
      },
      [],
      { humanApproved: true }
    )

    const call = addItemsMock.mock.calls.at(-1) as unknown as [
      string,
      { data: { synthesis: { sources: { resource: string }[] } } }[]
    ]
    expect(call[1][0].data.synthesis.sources.map((entry) => entry.resource)).toEqual(['/report.txt', '/report.txt.md'])
  })

  // Review finding G2: a material path may legitimately begin with a space on POSIX (` report.pdf`),
  // so `KnowledgeRelativePathSchema` accepts it; trimming rewrote it onto `report.pdf`'s identity.
  it('carries a space-leading conceptId verbatim into the resource', async () => {
    addItemsMock.mockResolvedValueOnce({ status: 'added' })

    await manageKnowledge(
      {
        action: 'add',
        baseId: 'base-1',
        type: 'note',
        content: 'body',
        title: 'Spaced',
        sources: [{ conceptId: ' report.pdf' }]
      },
      [],
      { humanApproved: true }
    )

    const call = addItemsMock.mock.calls.at(-1) as unknown as [
      string,
      { data: { synthesis: { sources: { resource: string }[] } } }[]
    ]
    expect(call[1][0].data.synthesis.sources.map((entry) => entry.resource)).toEqual(['/ report.pdf'])
  })

  // G2 guard: without a trim, a whitespace-only id would survive the non-empty checks. It steers as
  // a missing conceptId (never mutated, never written) instead of reaching `KnowledgeRelativePathSchema`,
  // which legitimately accepts a POSIX filename of spaces.
  it('steers a whitespace-only conceptId and writes nothing', async () => {
    addItemsMock.mockClear()

    const result = await manageKnowledge(
      { action: 'add', baseId: 'base-1', type: 'note', content: 'body', sources: [{ conceptId: '   ' }] },
      []
    )

    expect(result).toEqual({ error: expect.stringContaining('sources') })
    expect(addItemsMock).not.toHaveBeenCalled()
  })

  // Review finding G4: `a\b.txt` is one legal Linux filename segment (KnowledgeRelativePathSchema
  // accepts it — `\` is not a POSIX separator), so the blanket rejection broke round-tripping.
  it('carries a backslash conceptId verbatim into the resource', async () => {
    addItemsMock.mockResolvedValueOnce({ status: 'added' })

    await manageKnowledge(
      {
        action: 'add',
        baseId: 'base-1',
        type: 'note',
        content: 'body',
        title: 'Backslash',
        sources: [{ conceptId: 'a\\b.txt' }]
      },
      [],
      { humanApproved: true }
    )

    const call = addItemsMock.mock.calls.at(-1) as unknown as [
      string,
      { data: { synthesis: { sources: { resource: string }[] } } }[]
    ]
    expect(call[1][0].data.synthesis.sources.map((entry) => entry.resource)).toEqual(['/a\\b.txt'])
  })

  // Review finding 1: the prompt's single-note form must survive the actual tool schema
  // (`kbManageInputSchema` — the input schema both adapters parse with). Previously `sources`
  // existed only on the batch-entry schema, so Zod stripped it and the approved synthesis
  // silently persisted as a plain Note.
  it('carries single-form sources through the tool schema into the synthesis write', async () => {
    addItemsMock.mockResolvedValueOnce({ status: 'added' })

    const parsed = kbManageInputSchema.parse({
      action: 'add',
      baseId: 'base-1',
      type: 'note',
      content: 'Combined analysis',
      title: 'combined',
      sources: [{ conceptId: 'a.md' }, { conceptId: 'b.md' }]
    })
    const result = await manageKnowledge(parsed, [])

    expect(result).toEqual({ action: 'add', added: ['combined'] })
    const call = addItemsMock.mock.calls.at(-1) as unknown as [string, { data: { synthesis?: unknown } }[]]
    expect(call[1][0].data.synthesis).toBeDefined()
  })

  it('leaves a plain note add untouched (no synthesis key)', async () => {
    addItemsMock.mockResolvedValueOnce({ status: 'added' })

    await manageKnowledge({ action: 'add', baseId: 'base-1', type: 'note', content: 'body', title: 'Plain' }, [])

    const lastCall = addItemsMock.mock.calls.at(-1) as unknown as [string, { data: Record<string, unknown> }[]]
    expect(lastCall[1][0].data).not.toHaveProperty('synthesis')
  })

  it('rejects top-level sources combined with items (mixed forms)', async () => {
    addItemsMock.mockClear()

    const result = await manageKnowledge(
      {
        action: 'add',
        baseId: 'base-1',
        items: [{ type: 'note', content: 'x' }],
        sources: [{ conceptId: 'a.md' }]
      } as unknown as Parameters<typeof manageKnowledge>[0],
      []
    )

    expect(result).toEqual({ error: expect.stringContaining('not both') })
    expect(addItemsMock).not.toHaveBeenCalled()
  })

  it.each([
    ['empty sources array', { sources: [] }],
    ['entry without conceptId', { sources: [{ baseId: 'base-2' }] }],
    ['conceptId climbing out of the base', { sources: [{ conceptId: '../secret' }] }],
    ['conceptId climbing out after a folder', { sources: [{ conceptId: 'a/../../b' }] }],
    ['absolute conceptId', { sources: [{ conceptId: '/etc/passwd' }] }],
    ['non-canonical conceptId', { sources: [{ conceptId: 'docs/../a.md' }] }],
    ['non-canonical empty segment', { sources: [{ conceptId: 'docs//a.md' }] }],
    ['cross-base id carrying a path separator', { sources: [{ baseId: 'a/b', conceptId: 'a.md' }] }]
  ] as const)('steers an invalid sources payload: %s', async (_label, override) => {
    addItemsMock.mockClear()

    const result = await manageKnowledge(
      { action: 'add', baseId: 'base-1', type: 'note', content: 'body', ...override } as unknown as Parameters<
        typeof manageKnowledge
      >[0],
      []
    )

    expect(result).toEqual({ error: expect.stringContaining('sources') })
    expect(addItemsMock).not.toHaveBeenCalled()
  })
})

// `groupId` places new sources inside a folder (a directory item's `itemId` from kb_list). The
// single-source form and every `items` entry carry it; an entry's own groupId wins over the top level.
describe('manageKnowledge add into a folder', () => {
  it('passes the folder id to addItems for a single source', async () => {
    addItemsMock.mockResolvedValueOnce({ status: 'added' })

    await manageKnowledge(
      {
        action: 'add',
        baseId: 'base-1',
        type: 'note',
        content: 'hello',
        groupId: '019a4000-0000-7000-8000-000000000001'
      },
      []
    )

    expect(addItemsMock).toHaveBeenCalledWith('base-1', [
      expect.objectContaining({ type: 'note', groupId: '019a4000-0000-7000-8000-000000000001' })
    ])
  })

  it('applies the top-level folder to batch items unless an item names its own', async () => {
    addItemsMock.mockResolvedValueOnce({ status: 'added' })

    await manageKnowledge(
      {
        action: 'add',
        baseId: 'base-1',
        groupId: '019a4000-0000-7000-8000-000000000001',
        items: [
          { type: 'note', content: 'a' },
          { type: 'note', content: 'b', groupId: '019a4000-0000-7000-8000-000000000002' }
        ]
      },
      []
    )

    expect(addItemsMock).toHaveBeenCalledWith('base-1', [
      expect.objectContaining({ groupId: '019a4000-0000-7000-8000-000000000001' }),
      expect.objectContaining({ groupId: '019a4000-0000-7000-8000-000000000002' })
    ])
  })
})
// `create` builds a new BM25-only base by name. It is deliberately NOT run through the
// `allowedIds` scope check: the ceiling governs which *existing* bases the assistant may
// reach, and every create is user-approved like the other kb_manage actions.
describe('manageKnowledge create', () => {
  it('creates a base by trimmed name and reports it for follow-up calls', async () => {
    createBaseMock.mockResolvedValueOnce({ id: 'kb-new', name: 'Research' })

    const result = await manageKnowledge({ action: 'create', name: '  Research  ' }, ['kb-1'])

    expect(createBaseMock).toHaveBeenCalledWith({ name: 'Research' })
    expect(result).toEqual({ action: 'create', created: { baseId: 'kb-new', name: 'Research' } })
  })

  it('steers instead of creating when `name` is missing or blank', async () => {
    expect(await manageKnowledge({ action: 'create' }, [])).toEqual({ error: expect.stringContaining('`name`') })
    expect(await manageKnowledge({ action: 'create', name: '   ' }, [])).toEqual({
      error: expect.stringContaining('`name`')
    })
    expect(createBaseMock).not.toHaveBeenCalled()
  })

  it('maps a failed create to the error shape instead of throwing', async () => {
    createBaseMock.mockRejectedValueOnce(new Error('index store busy'))

    expect(await manageKnowledge({ action: 'create', name: 'Research' }, [])).toEqual({ error: 'index store busy' })
  })
})

describe('manageKnowledge batch add via items', () => {
  it('imports every item in one addItems call and reports each source', async () => {
    addItemsMock.mockResolvedValueOnce({ status: 'added' })

    const result = await manageKnowledge(
      {
        action: 'add',
        baseId: 'base-1',
        items: [
          { type: 'note', content: 'first note' },
          { type: 'url', url: 'https://example.com/a' }
        ]
      },
      []
    )

    expect(addItemsMock).toHaveBeenCalledTimes(1)
    expect(addItemsMock).toHaveBeenCalledWith('base-1', [
      { type: 'note', data: { source: 'first note', content: 'first note' } },
      { type: 'url', data: { source: 'https://example.com/a', url: 'https://example.com/a' } }
    ])
    expect(result).toEqual({ action: 'add', added: ['first note', 'https://example.com/a'] })
  })

  it('rejects the mixed form (items + single-source fields) without calling the service', async () => {
    const result = await manageKnowledge(
      {
        action: 'add',
        baseId: 'base-1',
        type: 'note',
        content: 'single',
        items: [{ type: 'note', content: 'batched' }]
      },
      []
    )

    expect(result).toEqual({ error: expect.stringContaining('not both') })
    expect(addItemsMock).not.toHaveBeenCalled()
  })

  it('reports the failing index when one item is invalid', async () => {
    const result = await manageKnowledge(
      {
        action: 'add',
        baseId: 'base-1',
        items: [
          { type: 'note', content: 'ok' },
          { type: 'file', path: 'relative/a.pdf' }
        ]
      },
      []
    )

    expect(result).toEqual({ error: expect.stringContaining('items[1]') })
    expect(addItemsMock).not.toHaveBeenCalled()
  })

  it('requires a baseId now that the schema leaves it optional', async () => {
    const result = await manageKnowledge({ action: 'add', type: 'note', content: 'x' }, [])

    expect(result).toEqual({ error: expect.stringContaining('`baseId`') })
    expect(addItemsMock).not.toHaveBeenCalled()
  })
})

describe('kb_list folder identity', () => {
  it('forwards the folder itemId through the tool output schema', async () => {
    getOrganizationTreeMock.mockReturnValue({
      baseId: 'base-1',
      totalItems: 1,
      truncated: false,
      nodes: [
        {
          depth: 0,
          title: 'Docs',
          itemType: 'directory',
          status: 'completed',
          itemId: '019a4000-0000-7000-8000-000000000001'
        }
      ]
    })
    const result = await listOrOutlineKnowledge({ baseId: 'base-1', limit: 100 }, [])
    expect(kbTreeOutputSchema.safeParse(result).success).toBe(true)
    expect(result).toMatchObject({ nodes: [{ itemId: '019a4000-0000-7000-8000-000000000001' }] })
  })
})

describe('note source truncation', () => {
  it('keeps a surrogate pair intact when deriving a note title from content', async () => {
    addItemsMock.mockResolvedValueOnce({ status: 'added' })
    const content = `${'a'.repeat(79)}😀${'b'.repeat(10)}`

    const result = await manageKnowledge({ action: 'add', baseId: 'base-1', type: 'note', content }, [])

    expect(result).toEqual({ action: 'add', added: ['a'.repeat(79)] })
    expect(addItemsMock).toHaveBeenCalledWith('base-1', [
      expect.objectContaining({ type: 'note', data: expect.objectContaining({ source: 'a'.repeat(79) }) })
    ])
  })

  it('keeps a surrogate pair intact when deriving a note sample source', async () => {
    listBasesForDiscoveryMock.mockReturnValueOnce({
      items: [{ id: 'base-1', name: 'KB', groupId: null, status: 'completed' }],
      total: 1
    })
    const content = `${'a'.repeat(78)}😀${'b'.repeat(10)}`
    listRootItemsMock.mockReturnValueOnce([{ type: 'note', status: 'completed', data: { source: content, content } }])

    const result = await listOrOutlineKnowledge({ limit: 10 }, [])

    expect(result).toEqual({
      items: [
        {
          id: 'base-1',
          name: 'KB',
          groupId: null,
          status: 'completed',
          itemCount: 1,
          sampleSources: [`${'a'.repeat(78)}…`]
        }
      ],
      total: 1
    })
  })
})
