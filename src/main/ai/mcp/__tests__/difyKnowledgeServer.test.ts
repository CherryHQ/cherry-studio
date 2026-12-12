import { beforeEach, describe, expect, it, vi } from 'vitest'

const fetchMock = vi.hoisted(() => vi.fn())

vi.mock('electron', () => ({ net: { fetch: fetchMock } }))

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
