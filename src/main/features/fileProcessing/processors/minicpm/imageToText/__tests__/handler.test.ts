import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import type { UIMessage } from 'ai'
import { net } from 'electron'
import sharp from 'sharp'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { collectFileAttachments, prepareChatMessages } from '@main/ai/messages/attachmentRouting'
import { ocrImageToText } from '@main/features/fileProcessing/ocrImageToText'
import { FILE_PROCESSOR_PRESET_MAP, FileProcessorMergedSchema } from '@shared/data/presets/fileProcessing'
import { FILE_TYPE, FileInfoSchema, type FileInfo } from '@shared/types/file'

import { processorRegistry } from '../../../registry'

vi.mock('@main/services/file', () => ({ toFileInfo: async () => file }))
vi.mock('@main/ai/messages/attachmentWorkerClient', () => ({ runAttachmentWorker: vi.fn() }))

vi.mock('@main/i18n', () => ({
  t: (key: string, params?: { status: number }) => `${key} ${params?.status ?? ''}`.trim()
}))

const requests: { method?: string; url?: string; auth?: string; body: unknown }[] = []
let reply: (res: ServerResponse) => void
const server = createServer(async (req, res) => {
  let body = ''
  for await (const chunk of req) body += chunk
  requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(body) })
  reply(res)
})

const markdown = '  **total**\n\n  42  \n'
const completion = (content: string) => JSON.stringify({ choices: [{ message: { content } }] })
let apiHost: string
let dir: string
let file: FileInfo

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'minicpm-'))
  const path = join(dir, 'image.jpg')
  const { size } = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'white' } })
    .jpeg()
    .toFile(path)
  file = FileInfoSchema.parse({
    path,
    name: 'image',
    ext: 'jpg',
    size,
    mime: 'image/jpeg',
    type: FILE_TYPE.IMAGE,
    createdAt: 0,
    modifiedAt: 0
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing HTTP server address')
  apiHost = `http://127.0.0.1:${address.port}/v1/`
})

afterAll(async () => {
  server.close()
  server.closeAllConnections()
  await rm(dir, { recursive: true, force: true })
})

beforeEach(() => {
  vi.mocked(net.fetch).mockImplementation(globalThis.fetch)
  requests.length = 0
  reply = (res) => res.end(completion(markdown))
})

async function execute(options: { host?: string; modelId?: string; apiKeys?: string[]; signal?: AbortSignal } = {}) {
  const config = FileProcessorMergedSchema.parse({
    id: 'minicpm',
    type: 'api',
    apiKeys: options.apiKeys,
    capabilities: [
      {
        ...FILE_PROCESSOR_PRESET_MAP.minicpm.capabilities[0],
        apiHost: options.host ?? apiHost,
        modelId: options.modelId
      }
    ]
  })
  const job = await processorRegistry.minicpm.capabilities.image_to_text.prepare(file, config, options.signal)
  if (job.mode !== 'background') throw new Error('Expected a background job')
  return job.execute({ signal: options.signal ?? new AbortController().signal, reportProgress: vi.fn() })
}

describe('MiniCPM-OCR image processing', () => {
  it('posts the processed PNG before the prompt without credentials and preserves Markdown', async () => {
    await expect(execute()).resolves.toEqual({ kind: 'text', text: markdown })
    expect(requests).toEqual([
      {
        method: 'POST',
        url: '/v1/chat/completions',
        auth: undefined,
        body: {
          model: 'minicpm-ocr',
          messages: [
            {
              role: 'user',
              content: [
                { type: 'image_url', image_url: { url: expect.stringMatching(/^data:image\/png;base64,iVBOR/) } },
                { type: 'text', text: 'Text Recognition:' }
              ]
            }
          ],
          mm_processor_kwargs: { max_slice_nums: 9, downsample_mode: '4x' }
        }
      }
    ])
  })

  it('uses the served model name and rotates configured keys', async () => {
    const options = { modelId: ' my-model ', apiKeys: ['first', 'second'] }
    await execute(options)
    await execute(options)
    expect(requests.map((request) => request.auth)).toEqual(['Bearer first', 'Bearer second'])
    expect(requests[0].body).toMatchObject({ model: 'my-model' })
  })

  it.each([
    [
      400,
      JSON.stringify({
        error: {
          message:
            'Per-request mm_processor_kwargs are disabled by default because they can change multimodal preprocessing resource usage.',
          param: 'mm_processor_kwargs'
        }
      })
    ],
    [422, 'Unknown field mm_processor_kwargs']
  ] as const)('retries once without unsupported processor options on HTTP %i', async (status, body) => {
    reply = (res) => {
      if (requests.length === 1) res.writeHead(status).end(body)
      else res.end(completion('read'))
    }
    await expect(execute()).resolves.toEqual({ kind: 'text', text: 'read' })
    expect(requests).toHaveLength(2)
    expect(requests[0].body).toHaveProperty('mm_processor_kwargs')
    expect(requests[1].body).not.toHaveProperty('mm_processor_kwargs')
  })

  it.each([
    [401, 'Unauthorized', 'request_failed'],
    [400, 'Unknown model', 'request_failed'],
    [400, 'Invalid mm_processor_kwargs: max_slice_nums must be positive', 'request_failed'],
    [200, '<html>', 'invalid_response'],
    [200, '{}', 'invalid_response'],
    [200, '{"choices":[{"message":{}}]}', 'invalid_response'],
    [200, completion('  \n'), 'empty_text']
  ] as const)('reports HTTP %i with body %s', async (status, body, error) => {
    reply = (res) => res.writeHead(status).end(body)
    await expect(execute()).rejects.toThrow(`file_processing.errors.minicpm_${error} ${status}`)
    expect(requests).toHaveLength(1)
  })

  it('keeps a later text turn sendable when MiniCPM finds no text in an earlier image', async ({ onTestFinished }) => {
    onTestFinished(() => {
      MockApplicationUtils.resetServices()
      MockMainPreferenceServiceUtils.resetMocks()
    })
    MockApplicationUtils.setService('FileProcessingService', { ocrImage: ocrImageToText })
    MockApplicationUtils.setService('FileManager', {
      getById: async () => file,
      getMetadata: async () => ({ kind: 'file' }),
      getVersion: async () => ({ mtime: 1, size: file.size })
    })
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.file_processing.default_image_to_text', 'minicpm')
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.file_processing.overrides', {
      minicpm: { capabilities: { image_to_text: { apiHost } } }
    })
    reply = (res) => res.end(completion('  \n'))
    const messages: UIMessage[] = [
      {
        id: 'past',
        role: 'user',
        parts: [
          {
            type: 'file',
            url: 'file:///image.jpg',
            filename: 'image.jpg',
            mediaType: file.mime,
            providerMetadata: { cherry: { fileEntryId: 'old-image' } }
          }
        ]
      },
      { id: 'now', role: 'user', parts: [{ type: 'text', text: 'Keep going' }] }
    ]
    const result = await prepareChatMessages(messages, {
      attachments: collectFileAttachments(messages),
      nativeSupport: { image: false, pdf: false, audio: false, video: false },
      isToolCapable: true
    })
    expect(requests).toHaveLength(1)
    expect(result[0].parts).toMatchObject([{ type: 'text', text: expect.stringContaining('omitted') }])
    expect(result[1]).toEqual(messages[1])
  })

  it('rejects missing hosts before sending an image', async () => {
    await expect(execute({ host: ' ' })).rejects.toThrow('API host is required')
    expect(requests).toHaveLength(0)
  })

  it('reports connection errors', async () => {
    reply = (res) => res.destroy()
    await expect(execute()).rejects.toThrow('file_processing.errors.minicpm_unreachable')
  })

  it('cancels an in-flight request', async () => {
    const controller = new AbortController()
    reply = () => controller.abort()
    await expect(execute({ signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
  })
})
