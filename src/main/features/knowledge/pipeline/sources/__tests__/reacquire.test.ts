import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { KnowledgeItemOf, KnowledgeSynthesisMeta } from '@shared/data/types/knowledge'
import type { PosixRelativeFilePath } from '@shared/utils/file'

import type * as PathStorage from '../../../pathStorage'
import type * as NoteSnapshot from '../noteSnapshot'

const {
  buildNoteSnapshotFileMock,
  copyFileIntoKnowledgeBaseAtMock,
  fetchKnowledgeWebPageMock,
  writeFileIntoKnowledgeBaseAtMock
} = vi.hoisted(() => ({
  buildNoteSnapshotFileMock: vi.fn(),
  copyFileIntoKnowledgeBaseAtMock: vi.fn(),
  fetchKnowledgeWebPageMock: vi.fn(),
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

// The note branch never fetches; url.ts is only pulled in at module load.
vi.mock('../url', () => ({ fetchKnowledgeWebPage: fetchKnowledgeWebPageMock }))

// Spy on the snapshot builder; everything else in the module stays real.
vi.mock('../noteSnapshot', async () => {
  const actual = await vi.importActual<typeof NoteSnapshot>('../noteSnapshot')
  return { ...actual, buildNoteSnapshotFile: buildNoteSnapshotFileMock }
})

vi.mock('../../../pathStorage', async () => {
  const actual = await vi.importActual<typeof PathStorage>('../../../pathStorage')
  return {
    ...actual,
    copyFileIntoKnowledgeBaseAt: copyFileIntoKnowledgeBaseAtMock,
    writeFileIntoKnowledgeBaseAt: writeFileIntoKnowledgeBaseAtMock
  }
})

const { resolveKnowledgeReacquireProducer } = await import('../reacquire')

describe('resolveKnowledgeReacquireProducer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    buildNoteSnapshotFileMock.mockReturnValue({ slug: 'synthesis-note', fileText: 'FRONTMATTER+BODY' })
    writeFileIntoKnowledgeBaseAtMock.mockResolvedValue('synthesis-note.md')
  })

  it('passes the persisted note synthesis through to the snapshot builder on reindex re-acquire', async () => {
    // If the fourth argument were dropped, the builder would render a plain Note
    // frontmatter and reindex would silently overwrite the Synthesis snapshot,
    // losing its §5.1 sources and §5.2 trust records — so the exact metadata
    // object must reach the builder.
    const synthesis: KnowledgeSynthesisMeta = {
      sources: [{ resource: '/docs/a.md', title: 'A' }, { resource: 'kb://other/x.md' }],
      generated: { by: 'cherry-agent', at: '2026-06-11T10:00:00.000Z' },
      verified: { by: 'human:owner', at: '2026-06-11T10:05:00.000Z' }
    }
    const note: KnowledgeItemOf<'note'> = {
      id: 'note-1',
      baseId: 'kb-1',
      groupId: null,
      type: 'note',
      data: {
        source: 'Synthesis note',
        content: 'synth body',
        synthesis,
        relativePath: 'synthesis-note.md' as PosixRelativeFilePath
      },
      status: 'completed',
      error: null,
      createdAt: '2026-04-08T00:00:00.000Z',
      updatedAt: '2026-04-08T00:00:00.000Z'
    }

    const producer = resolveKnowledgeReacquireProducer(note)
    if (!producer) {
      throw new Error('A captured note must have a re-acquire producer')
    }

    const signal = new AbortController().signal
    const write = await producer(signal)
    await write(signal)

    expect(buildNoteSnapshotFileMock).toHaveBeenCalledWith(
      'Synthesis note',
      'synth body',
      expect.any(String),
      synthesis
    )
    // The builder output is what lands on disk at the item's pinned path.
    expect(writeFileIntoKnowledgeBaseAtMock).toHaveBeenCalledWith('kb-1', 'synthesis-note.md', 'FRONTMATTER+BODY', {
      overwrite: true
    })
  })
})
