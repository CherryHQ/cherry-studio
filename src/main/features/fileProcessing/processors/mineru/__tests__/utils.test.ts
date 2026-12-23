import type * as NodeFs from 'node:fs'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const { fetchMock, createReadStreamMock, destroyMock } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  destroyMock: vi.fn(),
  createReadStreamMock: vi.fn(() => ({
    destroy: vi.fn()
  }))
}))

vi.mock('electron', () => ({
  net: {
    fetch: fetchMock
  }
}))

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof NodeFs>('node:fs')

  return {
    ...actual,
    createReadStream: createReadStreamMock
  }
})

import { buildPollResult } from '../documentToMarkdown/handler'
import { createUploadTask, uploadFile } from '../utils'

describe('mineru utils', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    createReadStreamMock.mockReturnValue({
      destroy: destroyMock
    })
  })

  it('uploads file content through a read stream', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(null, {
        status: 200,
        statusText: 'OK'
      })
    )

    await expect(
      uploadFile(
        {
          path: '/tmp/file.pdf'
        } as never,
        'https://mineru.oss-cn-shanghai.aliyuncs.com/api-upload/task-1.pdf?Expires=1&Signature=abc',
        'https://mineru.net',
        { Authorization: 'Bearer secret' }
      )
    ).resolves.toBeUndefined()

    expect(createReadStreamMock).toHaveBeenCalledWith('/tmp/file.pdf')
    expect(fetchMock).toHaveBeenCalledWith(
      'https://mineru.oss-cn-shanghai.aliyuncs.com/api-upload/task-1.pdf?Expires=1&Signature=abc',
      expect.objectContaining({
        method: 'PUT',
        headers: { Authorization: 'Bearer secret' },
        body: expect.any(Object),
        duplex: 'half',
        redirect: 'error',
        signal: undefined
      })
    )
    expect(destroyMock).toHaveBeenCalled()
  })

  it('creates upload tasks with the full filename and data id', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 0,
          data: {
            batch_id: 'batch-1',
            file_urls: ['https://upload.example.com/file.pdf'],
            headers: [{ Authorization: 'Bearer upload' }]
          }
        }),
        {
          status: 200,
          statusText: 'OK'
        }
      )
    )

    await expect(
      createUploadTask({
        apiHost: 'https://mineru.net',
        apiKey: 'secret',
        dataId: '019606a0-0000-7000-8000-000000000001',
        file: {
          path: '/tmp/file.pdf',
          name: 'file',
          ext: 'pdf'
        },
        modelVersion: 'pipeline'
      } as never)
    ).resolves.toEqual({
      batchId: 'batch-1',
      uploadUrl: 'https://upload.example.com/file.pdf',
      uploadHeaders: { Authorization: 'Bearer upload' }
    })

    expect(fetchMock).toHaveBeenCalledWith(
      'https://mineru.net/api/v4/file-urls/batch',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          files: [
            {
              name: 'file.pdf',
              data_id: '019606a0-0000-7000-8000-000000000001'
            }
          ],
          model_version: 'pipeline'
        })
      })
    )
  })

  it('rejects unsafe upload urls before dispatching the request', async () => {
    await expect(
      uploadFile(
        {
          path: '/tmp/file.pdf'
        } as never,
        'http://localhost:9000/upload',
        'https://mineru.net',
        { Authorization: 'Bearer secret' }
      )
    ).rejects.toThrow('Unsafe remote url: local or private addresses are not allowed (localhost)')

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('allows local upload urls when they match the configured apiHost', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(null, {
        status: 200,
        statusText: 'OK'
      })
    )

    await expect(
      uploadFile(
        {
          path: '/tmp/file.pdf'
        } as never,
        'http://localhost:9000/upload',
        'http://127.0.0.1:9000',
        { Authorization: 'Bearer secret' },
        undefined
      )
    ).resolves.toBeUndefined()

    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:9000/upload',
      expect.objectContaining({
        method: 'PUT',
        headers: { Authorization: 'Bearer secret' },
        body: expect.any(Object),
        duplex: 'half',
        redirect: 'error',
        signal: undefined
      })
    )
  })

  it('maps batch poll results and rejects completed results without full_zip_url', () => {
    expect(buildPollResult(undefined, 'https://mineru.net')).toEqual({
      status: 'processing',
      progress: 0
    })

    expect(
      buildPollResult(
        {
          state: 'running',
          extract_progress: {
            extracted_pages: 1,
            total_pages: 4,
            start_time: '2026-03-31T00:00:00.000Z'
          }
        },
        'https://mineru.net'
      )
    ).toEqual({
      status: 'processing',
      progress: 25
    })

    expect(
      buildPollResult(
        {
          state: 'failed',
          err_msg: 'provider failed'
        },
        'https://mineru.net'
      )
    ).toEqual({
      status: 'failed',
      error: 'provider failed'
    })

    expect(() =>
      buildPollResult(
        {
          state: 'done'
        },
        'https://mineru.net'
      )
    ).toThrow('Mineru task completed without full_zip_url')

    expect(
      buildPollResult(
        {
          state: 'done',
          full_zip_url: 'https://cdn.example.com/result.zip'
        },
        'https://mineru.net'
      )
    ).toEqual({
      status: 'completed',
      output: {
        kind: 'remote-zip-url',
        downloadUrl: 'https://cdn.example.com/result.zip',
        configuredApiHost: 'https://mineru.net',
        extractImages: true
      }
    })
  })
})

it.each(['vlm', 'MinerU-HTML'])('maps batch options at the correct level for %s', async (modelVersion) => {
  fetchMock
    .mockReset()
    .mockResolvedValueOnce(Response.json({ code: 0, data: { batch_id: 'batch', file_urls: ['url'] } }))
  await createUploadTask({
    apiHost: 'https://mineru.net',
    apiKey: 'test',
    file: { name: 'report', ext: 'pdf' } as never,
    dataId: 'id',
    modelVersion,
    isOcr: false,
    enableFormula: false,
    enableTable: true,
    language: 'en',
    pageRanges: '1-5, 8',
    extraFormats: ['docx']
  })
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
    files: [
      { name: 'report.pdf', data_id: 'id', page_ranges: '1-5,8', ...(modelVersion === 'vlm' ? { is_ocr: false } : {}) }
    ],
    model_version: modelVersion,
    extra_formats: ['docx'],
    ...(modelVersion === 'vlm' ? { enable_formula: false, enable_table: true, language: 'en' } : {})
  })
})
