import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { application } from '@application'
import { fileEntryService } from '@data/services/FileEntryService'
import { BaseService } from '@main/core/lifecycle'
import { FileManager } from '@main/services/file/FileManager'

import { deepseekContent } from '../deepseekContent'
import { message } from './fixtures'

async function* chunksOf(bytes: Buffer, chunkSize = 1024): AsyncGenerator<Buffer, void, void> {
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    yield bytes.subarray(offset, offset + chunkSize)
  }
}

setupTestDatabase()
let root: string
let manager: FileManager
beforeEach(async () => {
  BaseService.resetInstances()
  root = await mkdtemp(join(tmpdir(), 'deepseek-files-'))
  vi.mocked(application.getPath).mockImplementation((key, name) => join(root, key, name ?? ''))
  await mkdir(join(root, 'feature.files.data'), { recursive: true })
  manager = new FileManager()
  MockApplicationUtils.setService('FileManager', manager)
})
afterEach(async () => {
  MockApplicationUtils.resetServices()
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

it('keeps search and opened pages as inert records without inventing answer citations', async () => {
  const source = message(2, 1, 'ASSISTANT', 'An answer with sources')
  source.fragments.push(
    {
      type: 'TOOL_SEARCH',
      queries: ['example question'],
      results: [
        { url: 'https://example.com/search', title: 'Search result', snippet: 'Relevant evidence' },
        { url: 'javascript:alert(1)', title: 'Unsafe URL' },
        { url: null }
      ],
      status: 'FINISHED'
    },
    { type: 'TOOL_OPEN', url: 'https://example.com/search', title: 'Same page', status: 'FINISHED' },
    { type: 'TOOL_OPEN', url: 'https://example.com/open', title: 'Opened page', status: 'FINISHED' }
  )
  const result = await deepseekContent(
    source,
    () => chunksOf(Buffer.alloc(0)),
    {},
    () => {}
  )
  expect(result.parts.filter((part) => part.type === 'source-url')).toEqual([])
  expect(result.parts.filter((part) => part.type === 'text')).toEqual([
    { type: 'text', text: 'An answer with sources' }
  ])
  const records = result.parts.filter((part) => part.type === 'dynamic-tool')
  expect(records).toHaveLength(3)
  expect(new Set(records.map((part) => part.toolCallId)).size).toBe(3)
  expect(records.every((part) => part.state === 'output-available')).toBe(true)
  expect(records[0]).toMatchObject({
    toolName: 'deepseek_search',
    state: 'output-available',
    input: { queries: ['example question'] },
    output: {
      type: 'TOOL_SEARCH',
      queries: ['example question'],
      status: 'FINISHED',
      results: [
        { url: 'https://example.com/search', title: 'Search result', snippet: 'Relevant evidence' },
        { url: 'javascript:alert(1)', title: 'Unsafe URL' },
        { url: null }
      ]
    }
  })
  expect(records[1]).toMatchObject({
    toolName: 'deepseek_open',
    input: { url: 'https://example.com/search' },
    output: { title: 'Same page' }
  })
  expect(records[2]).toMatchObject({
    toolName: 'deepseek_open',
    input: { url: 'https://example.com/open' },
    output: { title: 'Opened page' }
  })
})

it('retains zero-result searches as visible inert history', async () => {
  const source = message(2, 1, 'ASSISTANT', 'No evidence found')
  source.fragments.push({ type: 'TOOL_SEARCH', queries: ['unanswered question'], results: [], status: 'FINISHED' })
  const result = await deepseekContent(
    source,
    () => chunksOf(Buffer.alloc(0)),
    {},
    () => {}
  )
  expect(result.parts).toContainEqual(
    expect.objectContaining({
      type: 'dynamic-tool',
      toolName: 'deepseek_search',
      state: 'output-available',
      input: { queries: ['unanswered question'] },
      output: { type: 'TOOL_SEARCH', queries: ['unanswered question'], results: [], status: 'FINISHED' }
    })
  )
})

// Catch references to the source ZIP instead of persistent image bytes, and accidental executable search records.
it('stores an independent image and keeps reasoning, missing files, and searches inert', async () => {
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jAusAAAAASUVORK5CYII=',
    'base64'
  )
  const source = message(1, null, 'USER', 'Image question')
  source.fragments.push({
    type: 'FILE',
    files: [
      { id: 'image', file_name: 'pixel.png', file_size: image.length, export_path: 'files/pixel.png', is_image: true },
      { id: 'missing', file_name: 'missing.pdf', file_size: 10, export_path: null, is_image: false }
    ]
  })
  const receipts: Record<string, string> = {}
  const result = await deepseekContent(
    source,
    () => chunksOf(image, 16),
    receipts,
    (id, entry) => {
      receipts[id] = entry
    }
  )
  expect(await readFile(manager.getPhysicalPath(receipts.image))).toEqual(image)
  expect(result.parts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: 'file',
        filename: 'pixel.png',
        mediaType: 'image/png',
        url: manager.getUrl(receipts.image)
      })
    ])
  )
  expect(JSON.stringify(result.parts)).toContain('missing.pdf')
  const assistant = message(2, 1, 'ASSISTANT', 'Partial answer')
  assistant.status = 'TIMEOUT'
  assistant.fragments.push(
    { type: 'THINK', content: 'Historical thought', elapsed_secs: 1.5 },
    { type: 'TOOL_SEARCH', queries: ['example'], results: [{ url: 'https://example.com' }], status: 'FINISHED' }
  )
  const answer = await deepseekContent(
    assistant,
    () => {
      throw new Error('Unexpected attachment read')
    },
    {},
    () => {}
  )
  expect(answer.parts).toEqual(
    expect.arrayContaining([expect.objectContaining({ type: 'reasoning', text: 'Historical thought' })])
  )
})

it('does not stringify wrongly-typed text or invent tool completion', async () => {
  const source = message(2, 1, 'ASSISTANT', 'Answer with malformed typed fragments')
  source.fragments.push(
    { type: 'REQUEST', content: { text: 'hello' } },
    { type: 'RESPONSE', content: ['hello'] },
    { type: 'THINK', content: { text: 'secret' } },
    { type: 'TOOL_SEARCH', queries: ['q'], results: [] },
    { type: 'TOOL_OPEN', url: 'https://example.com', status: null },
    { type: 'TOOL_IMAGE_SEARCH', results: [], status: 123 },
    { type: 'TOOL_SEARCH', queries: [{ bad: 1 }], results: [], status: 'FINISHED' }
  )
  const result = await deepseekContent(
    source,
    () => {
      throw new Error('Inert fragments must not read the archive')
    },
    {},
    () => {}
  )
  expect(result.parts).toEqual([{ type: 'text', text: 'Answer with malformed typed fragments' }])
  expect(JSON.stringify(result.parts)).not.toContain('[object Object]')
})

it('omits thinkingMs for null or empty elapsed_secs instead of fabricating 0', async () => {
  const source = message(2, 1, 'ASSISTANT', 'Answer with thinking times')
  source.fragments.push(
    { type: 'THINK', content: 'null elapsed', elapsed_secs: null },
    { type: 'THINK', content: 'empty elapsed', elapsed_secs: '' },
    { type: 'THINK', content: 'blank elapsed', elapsed_secs: '  ' },
    { type: 'THINK', content: 'bool elapsed', elapsed_secs: true },
    { type: 'THINK', content: 'timed', elapsed_secs: 1.5 },
    { type: 'THINK', content: 'zero elapsed', elapsed_secs: 0 }
  )
  const result = await deepseekContent(
    source,
    () => chunksOf(Buffer.alloc(0)),
    {},
    () => {}
  )
  const thinkingMs = result.parts
    .filter((part) => part.type === 'reasoning')
    .map(
      (part) =>
        (part as { providerMetadata?: { cherry?: { thinkingMs?: number } } }).providerMetadata?.cherry?.thinkingMs
    )
  expect(thinkingMs).toEqual([undefined, undefined, undefined, undefined, 1500, 0])
})

it('keeps malformed and unknown fragments inert without completed tool records', async () => {
  const source = message(2, 1, 'ASSISTANT', 'Answer with bad fragments')
  source.fragments.push(
    { type: 'UNKNOWN', originalType: 'FILE', files: [null] },
    { type: 'UNKNOWN', originalType: 'TOOL_SEARCH', queries: ['q'], results: ['bad'] },
    { type: 'PATTERN', stage: 'agent-run' }
  )
  const result = await deepseekContent(
    source,
    () => {
      throw new Error('Inert fragments must not read the archive')
    },
    {},
    () => {
      throw new Error('Inert fragments must not create managed files')
    }
  )
  expect(result.parts).toEqual([{ type: 'text', text: 'Answer with bad fragments' }])
  expect(result.parts.filter((part) => part.type === 'dynamic-tool')).toEqual([])
})

it('streams multi-chunk attachments to FileManager and reuses saved receipts without reopening the ZIP', async () => {
  const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(16 * 1024, 0x41)])
  const source = message(1, null, 'USER', 'Large document')
  source.fragments.push({
    type: 'FILE',
    files: [
      { id: 'doc-1', file_name: 'report.pdf', file_size: pdf.length, export_path: 'files/report.pdf', is_image: false }
    ]
  })
  const receipts: Record<string, string> = {}
  const openStream = vi.fn(() => chunksOf(pdf, 2048))
  const first = await deepseekContent(source, openStream, receipts, (id, entryId) => {
    receipts[id] = entryId
  })
  expect(openStream).toHaveBeenCalledTimes(1)
  expect(await readFile(manager.getPhysicalPath(receipts['doc-1']))).toEqual(pdf)
  expect(first.parts).toContainEqual(
    expect.objectContaining({
      type: 'file',
      filename: 'report.pdf',
      mediaType: 'application/pdf',
      url: manager.getUrl(receipts['doc-1'])
    })
  )

  const second = await deepseekContent(
    source,
    () => {
      throw new Error('Saved attachment receipt must not re-stream from archive')
    },
    receipts,
    () => {
      throw new Error('Saved attachment receipt must not re-save')
    }
  )
  expect(second.parts).toEqual(first.parts)
})

it('surfaces unsupported images on the header chunk as missing without creating a managed file or reading trailing chunks', async () => {
  const source = message(1, null, 'USER', 'Bad image')
  source.fragments.push({
    type: 'FILE',
    files: [{ id: 'bad', file_name: 'fake.png', file_size: 16 * 1024, export_path: 'files/fake.png', is_image: true }]
  })
  let yieldedChunks = 0
  let closed = false
  async function* fakeStream() {
    try {
      for (let i = 0; i < 4; i++) {
        yieldedChunks++
        yield Buffer.alloc(4100, 0x58)
      }
    } finally {
      closed = true
    }
  }
  const result = await deepseekContent(
    source,
    () => fakeStream(),
    {},
    () => {
      throw new Error('Unsupported image must not save a receipt')
    }
  )
  expect(JSON.stringify(result.parts)).toContain('fake.png')
  expect(result.parts.filter((part) => part.type === 'file')).toEqual([])
  expect(yieldedChunks).toBe(1)
  expect(closed).toBe(true)
  expect(fileEntryService.listAllIds().size).toBe(0)
  expect(await readdir(join(root, 'feature.files.data'))).toEqual([])
})

it('stops streaming and cleans up when aborted mid-attachment', async () => {
  const source = message(1, null, 'USER', 'Aborted file')
  source.fragments.push({
    type: 'FILE',
    files: [{ id: 'doc', file_name: 'big.bin', file_size: 32 * 1024, export_path: 'files/big.bin', is_image: false }]
  })
  const controller = new AbortController()
  let closed = false
  async function* slowStream() {
    try {
      yield Buffer.alloc(4100, 0x61)
      controller.abort()
      yield Buffer.alloc(4100, 0x62)
    } finally {
      closed = true
    }
  }
  await expect(
    deepseekContent(
      source,
      () => slowStream(),
      {},
      () => {
        throw new Error('Aborted attachment must not save a receipt')
      },
      controller.signal
    )
  ).rejects.toThrow()
  expect(closed).toBe(true)
  expect(fileEntryService.listAllIds().size).toBe(0)
  expect(await readdir(join(root, 'feature.files.data'))).toEqual([])
})

it('streams empty non-image attachments cleanly', async () => {
  const source = message(1, null, 'USER', 'Empty file')
  source.fragments.push({
    type: 'FILE',
    files: [{ id: 'empty', file_name: 'empty.txt', file_size: 0, export_path: 'files/empty.txt', is_image: false }]
  })
  const receipts: Record<string, string> = {}
  const result = await deepseekContent(
    source,
    () => chunksOf(Buffer.alloc(0)),
    receipts,
    (id, entryId) => {
      receipts[id] = entryId
    }
  )
  expect(await readFile(manager.getPhysicalPath(receipts.empty))).toEqual(Buffer.alloc(0))
  expect(result.parts).toContainEqual(
    expect.objectContaining({
      type: 'file',
      filename: 'empty.txt',
      mediaType: 'application/octet-stream',
      url: manager.getUrl(receipts.empty)
    })
  )
})

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  return Buffer.concat([length, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)])
}

it('surfaces an APNG whose acTL chunk appears past the header prefix as missing without leaving a managed entry', async () => {
  const apng = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', Buffer.alloc(13)),
    pngChunk('tEXt', Buffer.alloc(8000, 0x61)),
    pngChunk('acTL', Buffer.alloc(8)),
    pngChunk('IDAT', Buffer.alloc(4)),
    pngChunk('IEND', Buffer.alloc(0))
  ])
  const source = message(1, null, 'USER', 'Animated PNG')
  source.fragments.push({
    type: 'FILE',
    files: [
      { id: 'apng', file_name: 'anim.png', file_size: apng.length, export_path: 'files/anim.png', is_image: true }
    ]
  })
  const result = await deepseekContent(
    source,
    () => chunksOf(apng, 2048),
    {},
    () => {
      throw new Error('Unsupported APNG must not save a receipt')
    }
  )
  expect(JSON.stringify(result.parts)).toContain('anim.png')
  expect(result.parts.filter((part) => part.type === 'file')).toEqual([])
  expect(fileEntryService.listAllIds().size).toBe(0)
  expect(await readdir(join(root, 'feature.files.data'))).toEqual([])
})

it('accepts a valid PNG with metadata larger than the header prefix consistently across reuse', async () => {
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', Buffer.alloc(13)),
    pngChunk('tEXt', Buffer.alloc(8000, 0x62)),
    pngChunk('IDAT', Buffer.alloc(4)),
    pngChunk('IEND', Buffer.alloc(0))
  ])
  const source = message(1, null, 'USER', 'PNG with large metadata')
  source.fragments.push({
    type: 'FILE',
    files: [{ id: 'png', file_name: 'meta.png', file_size: png.length, export_path: 'files/meta.png', is_image: true }]
  })
  const receipts: Record<string, string> = {}
  const first = await deepseekContent(
    source,
    () => chunksOf(png, 2048),
    receipts,
    (id, entryId) => {
      receipts[id] = entryId
    }
  )
  expect(first.parts).toContainEqual(
    expect.objectContaining({
      type: 'file',
      filename: 'meta.png',
      mediaType: 'image/png',
      url: manager.getUrl(receipts.png)
    })
  )
  const reused = await deepseekContent(
    source,
    () => {
      throw new Error('Saved PNG receipt must not re-stream from archive')
    },
    receipts,
    () => {
      throw new Error('Saved PNG receipt must not re-save')
    }
  )
  expect(reused.parts).toEqual(first.parts)
})
