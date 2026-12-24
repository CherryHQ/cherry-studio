import { beforeEach, describe, expect, it, vi } from 'vitest'

const fetchMock = vi.hoisted(() => vi.fn())

vi.mock('electron', () => ({ net: { fetch: fetchMock } }))

import { createInProcessMcpConnection } from '../connections/InProcessMcpConnection'
import { callBuiltinTool, toolText } from '../servers/__tests__/builtinMcpClient'
import { createDifyKnowledgeServer } from '../servers/difyKnowledge'

const searchKnowledge = (args: Record<string, unknown>) =>
  callBuiltinTool(() => createDifyKnowledgeServer('key', ['https://api.example.com']), 'search_knowledge', args)

function sentTopK(): unknown {
  const [, init] = fetchMock.mock.calls[0] as [string, { body: string }]
  return JSON.parse(init.body).retrieval_model.top_k
}

describe('dify-knowledge list_knowledges', () => {
  const listKnowledges = () =>
    callBuiltinTool(() => createDifyKnowledgeServer('key', ['https://api.example.com/v1/']), 'list_knowledges')

  beforeEach(() => {
    fetchMock.mockReset()
  })

  it('lists knowledge bases in order across all advertised pages', async () => {
    const pages: number[] = []
    fetchMock.mockImplementation(async (url, init) => {
      const { pathname, searchParams } = new URL(url)
      expect(pathname).toBe('/v1/datasets')
      expect(init.headers.Authorization).toBe('Bearer key')
      const page = Number(searchParams.get('page') ?? 1)
      pages.push(page)
      return Response.json({ data: [{ id: `kb-${page}`, name: `KB ${page}` }], has_more: page < 3 })
    })

    const result = await listKnowledges()

    expect(pages).toEqual([1, 2, 3])
    expect(toolText(result).match(/KB \d/g)).toEqual(['KB 1', 'KB 2', 'KB 3'])
  })

  it('lists each knowledge base once when a front insertion shifts the next page', async () => {
    const initialWorkspace = Array.from({ length: 41 }, (_, index) => ({
      id: `kb-${index + 1}`,
      name: `KB ${index + 1}`
    }))
    const expectedText = `### Available Knowledge Bases:\n\n${initialWorkspace
      .map(({ id, name }) => `- **${name}** (ID: ${id})\n  No Description`)
      .join('\n')}`
    const pageSize = 20
    let workspace = [...initialWorkspace]
    fetchMock.mockImplementation(async (url: string) => {
      const page = Number(new URL(url).searchParams.get('page'))
      const end = page * pageSize
      const response = Response.json({ data: workspace.slice(end - pageSize, end), has_more: end < workspace.length })
      if (page === 1) workspace.unshift({ id: 'kb-new', name: 'New KB' })
      return response
    })

    const connection = await createInProcessMcpConnection({
      appVersion: 'test',
      endpoint: {
        createServer: () => createDifyKnowledgeServer('key', ['https://api.example.com/v1/']),
        close: async () => undefined
      },
      events: {
        toolsChanged: vi.fn(),
        promptsChanged: vi.fn(),
        resourcesChanged: vi.fn(),
        resourceUpdated: vi.fn(),
        log: vi.fn()
      },
      connectTimeoutMs: 10_000
    })
    const listOnConnection = () =>
      connection.callTool('list_knowledges', {}, { signal: new AbortController().signal, timeoutMs: 10_000 })
    try {
      const result = await listOnConnection()

      expect(result.isError).toBeFalsy()
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        'https://api.example.com/v1/datasets?page=1',
        'https://api.example.com/v1/datasets?page=2',
        'https://api.example.com/v1/datasets?page=3'
      ])
      expect(toolText(result)).toBe(expectedText)

      workspace = [...initialWorkspace]
      const repeatedResult = await listOnConnection()

      expect(repeatedResult.isError).toBeFalsy()
      expect(toolText(repeatedResult)).toBe(expectedText)
    } finally {
      await connection.close()
    }
  })

  it('reports a later page failure to the caller', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ data: [{ id: 'one', name: 'First' }], has_more: true }))
    fetchMock.mockResolvedValueOnce(new Response('unavailable', { status: 503 }))

    const result = await listKnowledges()

    expect(result.isError).toBe(true)
    expect(toolText(result)).toContain('503: unavailable')
  })

  it('keeps the empty-list response when there is no next page', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ data: [], has_more: false }))

    expect(toolText(await listKnowledges())).toContain('No knowledges found.')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('dify-knowledge search_knowledge', () => {
  beforeEach(() => {
    fetchMock.mockReset()
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ records: [] }) })
  })

  it('sends an explicit topK of 0 to the retrieval API instead of the default', async () => {
    const result = await searchKnowledge({ id: 'ds-1', query: 'hello', topK: 0 })

    expect(sentTopK()).toBe(0)
    expect(result.isError).toBeFalsy()
  })

  it('falls back to the default topK when the argument is omitted', async () => {
    await searchKnowledge({ id: 'ds-1', query: 'hello' })

    expect(sentTopK()).toBe(6)
  })

  it('rejects a call without a knowledge id before reaching the API', async () => {
    const result = await searchKnowledge({ query: 'hello' })

    expect(result.isError).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('surfaces an API failure as a tool error', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 401, text: async () => 'bad key' })

    const result = await searchKnowledge({ id: 'ds-1', query: 'hello' })

    expect(result.isError).toBe(true)
    expect(toolText(result)).toContain('bad key')
  })
})
