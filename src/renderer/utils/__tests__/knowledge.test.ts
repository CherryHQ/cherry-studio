import { describe, expect, it, vi } from 'vitest'

import type { ExportableMessage } from '@renderer/types/messageExport'

import { CONTENT_TYPES, processMessageContent } from '../knowledge'
import {
  resolveKnowledgeFileBatch,
  resolveKnowledgeFileMetadataEntryData,
  selectKnowledgeFileBatchOutcome
} from '../knowledgeFileEntry'

vi.mock('@renderer/utils/message/getTopicMessages', () => ({
  getTopicMessages: vi.fn()
}))

const message = (parts: unknown[]): ExportableMessage =>
  ({
    id: 'message-1',
    role: 'assistant',
    topicId: 'topic-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'success',
    parts
  }) as ExportableMessage

describe('processMessageContent', () => {
  it('converts file part URLs to absolute filesystem paths for file metadata', () => {
    const result = processMessageContent(
      message([
        {
          type: 'file',
          url: 'file:///tmp/report%20final.pdf',
          filename: 'report final.pdf',
          mediaType: 'application/pdf'
        }
      ]),
      [CONTENT_TYPES.FILE]
    )

    expect(result.files).toEqual([
      expect.objectContaining({
        name: 'report final.pdf',
        path: '/tmp/report final.pdf',
        type: 'application/pdf'
      })
    ])
  })

  it('uses the current attachment path and skips missing entries even when old URLs still work', async () => {
    const moved = '00000000-0000-4000-8000-000000000001'
    const missing = '00000000-0000-4000-8000-000000000002'
    const { files } = processMessageContent(
      message(
        [moved, missing].map((fileEntryId) => ({
          type: 'file',
          mediaType: 'application/pdf',
          url: `file:///old/${fileEntryId}.pdf`,
          providerMetadata: { cherry: { fileEntryId } }
        }))
      ),
      [CONTENT_TYPES.FILE]
    )
    vi.mocked(window.api.ipcApi.request).mockImplementation(async (route) =>
      route === 'file.batch_get_physical_paths'
        ? { ok: true, data: { [moved]: '/current/report.pdf', [missing]: null } }
        : { ok: true, data: { kind: 'file' } }
    )

    const batch = await resolveKnowledgeFileBatch(files, resolveKnowledgeFileMetadataEntryData, (file) => file.name)
    expect(batch.resolved).toEqual([{ path: '/current/report.pdf', source: '/current/report.pdf' }])
    expect(batch.skipped.map(({ index }) => index)).toEqual([1])
  })

  it('skips unsupported recovered attachments while saving supported siblings', async () => {
    const pythonId = '00000000-0000-4000-8000-000000000003'
    const pdfId = '00000000-0000-4000-8000-000000000004'
    const { files } = processMessageContent(
      message([
        {
          type: 'file',
          filename: 'script.py',
          mediaType: 'text/x-python',
          url: 'file:///old/script.py',
          providerMetadata: { cherry: { fileEntryId: pythonId } }
        },
        {
          type: 'file',
          filename: 'report.pdf',
          mediaType: 'application/pdf',
          url: 'file:///old/report.pdf',
          providerMetadata: { cherry: { fileEntryId: pdfId } }
        }
      ]),
      [CONTENT_TYPES.FILE]
    )
    vi.mocked(window.api.ipcApi.request).mockImplementation(async (route) =>
      route === 'file.batch_get_physical_paths'
        ? { ok: true, data: { [pythonId]: '/current/script.py', [pdfId]: '/current/report.PDF' } }
        : { ok: true, data: { kind: 'file' } }
    )

    const batch = await resolveKnowledgeFileBatch(files, resolveKnowledgeFileMetadataEntryData, (file) => file.name)
    const outcome = selectKnowledgeFileBatchOutcome(batch)
    expect(outcome.fatal).toBeUndefined()
    expect(outcome.resolved).toEqual([{ path: '/current/report.PDF', source: '/current/report.PDF' }])
    expect(outcome.skipped.map(({ source }) => source)).toEqual(['script.py'])
  })

  it('keeps the fence and language tag on code parts', () => {
    const result = processMessageContent(
      message([{ type: 'data-code', data: { language: 'typescript', content: 'const a = 1' } }]),
      [CONTENT_TYPES.CODE]
    )

    expect(result.text).toBe('```typescript\nconst a = 1\n```')
  })

  it('drops the part types the user did not select', () => {
    const result = processMessageContent(
      message([
        { type: 'text', text: 'answer' },
        { type: 'data-code', data: { language: 'ts', content: 'const a = 1' } },
        { type: 'data-error', data: { name: 'ApiError', message: 'boom' } }
      ]),
      [CONTENT_TYPES.TEXT]
    )

    expect(result.text).toBe('answer')
  })
})
