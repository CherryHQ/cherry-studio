import { describe, expect, it, vi } from 'vitest'

import type * as DeepseekArchiveModule from '../deepseekArchive'
import { openDeepseekArchive } from '../deepseekArchive'
import { DeepSeekImporter } from '../DeepSeekImporter'
import { archiveFixture, archiveFixtureMulti, conversation } from './fixtures'

vi.mock('../deepseekArchive', async (importOriginal) => {
  const actual = await importOriginal<typeof DeepseekArchiveModule>()
  return { ...actual, openDeepseekArchive: vi.fn(actual.openDeepseekArchive) }
})

describe('DeepSeek importer normalization', () => {
  it('maps source roles, status, graph, timestamps and model into the import contract', async () => {
    const source = conversation()
    source.messages[1].status = 'TIMEOUT'
    source.messages = [source.messages[2], source.messages[1], source.messages[0]]
    const archive = await new DeepSeekImporter().open(await archiveFixture([], 3, source))
    try {
      expect(archive.sourceIds).toEqual(['sample'])
      expect(await archive.preview()).toEqual({ messages: 3, missingFiles: [] })
      const result = await archive.load('sample', {
        signal: new AbortController().signal,
        files: {},
        saveFile: () => {
          throw new Error('Text-only history must not create managed files')
        }
      })
      expect(result).toMatchObject({
        name: 'A synthetic branch',
        activeSourceId: '2',
        createdAt: Date.parse('2026-01-01T00:00:00Z'),
        updatedAt: Date.parse('2026-01-02T00:00:00Z')
      })
      const user = result.messages.find((node) => node.sourceId === '1')!
      expect(result.messages[0]).toBe(user)
      expect(user).toMatchObject({
        parentSourceId: null,
        role: 'user',
        status: 'success',
        createdAt: Date.parse('2026-01-01T00:00:00Z'),
        data: { parts: [{ type: 'text', text: 'Remember the word mango' }] }
      })
      expect(result.messages.find((node) => node.sourceId === '2')).toMatchObject({
        parentSourceId: '1',
        role: 'assistant',
        status: 'error',
        model: { id: 'imported-history', name: 'DeepSeek', provider: 'deepseek' },
        data: { importedHistory: { source: 'deepseek', messageId: '2', status: 'TIMEOUT' } }
      })
      expect(result.messages.find((node) => node.sourceId === '3')?.parentSourceId).toBe('1')
    } finally {
      await archive.close()
    }
  })

  it.each([null, 'chat_sessions/missing.png'])(
    'keeps history and warns about unavailable attachment %s',
    async (exportPath) => {
      const source = conversation()
      source.title = ''
      source.messages[0].fragments.push({
        type: 'FILE',
        files: [{ id: 'missing', file_name: 'missing.png', file_size: 3, is_image: true, export_path: exportPath }]
      })
      const archive = await new DeepSeekImporter().open(await archiveFixture([], 3, source))
      try {
        expect(await archive.preview()).toEqual({ messages: 3, missingFiles: ['missing.png'] })
        const result = await archive.load('sample', {
          signal: new AbortController().signal,
          files: {},
          saveFile: () => {
            throw new Error('An unavailable attachment must not create a managed file')
          }
        })
        expect(result.name).toBe('DeepSeek')
        expect(result.messages[0].data.parts).toEqual([
          { type: 'text', text: 'Remember the word mango' },
          { type: 'text', text: expect.stringContaining('missing.png') }
        ])
        expect(result.messages[0].data.importedHistory?.missingFiles).toEqual([
          { id: 'missing', name: 'missing.png', size: 3, isImage: true }
        ])
      } finally {
        await archive.close()
      }
    }
  )

  it('skips a malformed conversation during preview but still counts valid ones', async () => {
    const valid = conversation()
    valid.id = 'valid'
    const broken = conversation()
    broken.id = 'broken'
    broken.messages = [{ ...broken.messages[1], parent_id: 'missing-parent' }]
    const archive = await new DeepSeekImporter().open(await archiveFixtureMulti([valid, broken]))
    try {
      expect(archive.sourceIds).toEqual(['valid', 'broken'])
      expect(await archive.preview()).toEqual({ messages: 3, missingFiles: [] })
    } finally {
      await archive.close()
    }
  })

  it('rejects an archive whose valid conversations exceed the message cap', async () => {
    const dense = (id: string) => ({
      id,
      inserted_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-02T00:00:00Z',
      title: id,
      current_message_id: null,
      messages: Array.from({ length: 60_000 }, (_, index) => ({
        id: `${id}-${index}`,
        parent_id: null,
        role: 'USER',
        status: 'FINISHED',
        inserted_at: '2026-01-01T00:00:00Z',
        fragments: []
      }))
    })
    vi.mocked(openDeepseekArchive).mockResolvedValueOnce({
      digest: 'f'.repeat(64),
      index: [{ id: 'a' }, { id: 'b' }],
      load: async () => dense('x'),
      close: async () => {},
      read: async () => Buffer.alloc(0)
    } as never)
    const archive = await new DeepSeekImporter().open('fake.zip')
    try {
      await expect(archive.preview()).rejects.toThrow('too many messages')
    } finally {
      await archive.close()
    }
  })

  it('keeps unknown fragments as inert provenance without visible tool parts', async () => {
    const source = conversation()
    source.messages[0].fragments.push({ type: 'PATTERN', stage: 'agent-run' })
    source.messages[0].fragments.push({ type: 'FILE', files: [null] })
    source.messages[0].fragments.push({ type: 'FILE', files: 'corrupt' })
    source.messages[1].fragments.push({ type: 'TOOL_SEARCH', queries: ['q'], results: ['bad'] })
    source.messages[1].fragments.push({ type: 'TOOL_SEARCH', queries: 'corrupt', results: 'corrupt' })
    const archive = await new DeepSeekImporter().open(await archiveFixture([], 3, source))
    try {
      const result = await archive.load('sample', {
        signal: new AbortController().signal,
        files: {},
        saveFile: () => {
          throw new Error('Inert fragments must not create managed files')
        }
      })
      expect(result.messages[0].data.parts).toEqual([{ type: 'text', text: 'Remember the word mango' }])
      expect(result.messages[0].data.importedHistory?.inertFragments).toEqual(
        expect.arrayContaining(['PATTERN', 'FILE'])
      )
      expect(result.messages[1].data.parts).toEqual([{ type: 'text', text: 'Mango recorded' }])
      expect(result.messages[1].data.importedHistory?.inertFragments).toEqual(expect.arrayContaining(['TOOL_SEARCH']))
    } finally {
      await archive.close()
    }
  })
})
