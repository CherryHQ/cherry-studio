import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { application } from '@application'
import { BaseService } from '@main/core/lifecycle'
import { FileManager } from '@main/services/file/FileManager'

import { deepseekContent } from '../deepseekContent'
import { message } from './fixtures'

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
    async () => Buffer.alloc(0),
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
    async () => Buffer.alloc(0),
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
    async () => image,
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
    async () => {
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
    async () => {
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
    async () => Buffer.alloc(0),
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
    async () => {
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
