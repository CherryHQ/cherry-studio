import { inspect } from 'node:util'

import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { APICallError, type UIMessageChunk } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import type { KnowledgeSearchResult } from '@shared/data/types/knowledge'

import { KNOWLEDGE_LOOKUP_ERROR_NOTE } from '../../tools/knowledgeLookup'
import { extractUserMessageText, insertAfterStartChunk, retrieveAssistantKnowledge } from '../knowledgeRetrieval'

const context = { topicId: 'topic-1', assistantId: 'assistant-1', baseIds: ['kb-a'] }
const search = vi.fn<(baseId: string, query: string) => Promise<KnowledgeSearchResult[]>>()
const get = vi.mocked(application.get).getMockImplementation()!
const loggerSpies = [
  mockMainLoggerService.error,
  mockMainLoggerService.warn,
  mockMainLoggerService.info,
  mockMainLoggerService.verbose,
  mockMainLoggerService.debug,
  mockMainLoggerService.silly
]

describe('retrieveAssistantKnowledge', () => {
  beforeEach(() => {
    search.mockReset().mockResolvedValue([])
    for (const spy of loggerSpies) spy.mockClear()
    vi.mocked(application.get).mockImplementation((name) =>
      name === 'KnowledgeService' ? ({ search } as unknown as ReturnType<typeof get>) : get(name)
    )
  })

  afterEach(() => {
    vi.mocked(application.get).mockImplementation(get)
  })

  it('puts the same citation ID in the model context and the UI result for a one-character query', async () => {
    search.mockResolvedValue([
      {
        title: '茶经',
        pageContent: '煎茶用泉水。',
        score: 0.8,
        scoreKind: 'relevance',
        chunkId: 'chunk-1',
        rank: 1,
        metadata: { itemId: 'item-1', itemType: 'file', source: '茶经.md', chunkIndex: 0, tokenCount: 8 }
      }
    ])
    const { contextText, uiChunks } = await retrieveAssistantKnowledge({ ...context, query: '茶' })
    expect(search).toHaveBeenCalledExactlyOnceWith('kb-a', '茶')
    const [input, output] = uiChunks
    expect(input).toMatchObject({
      type: 'tool-input-available',
      toolCallId: expect.any(String),
      toolName: 'kb_search',
      input: { query: '茶', baseIds: ['kb-a'] },
      providerMetadata: { cherry: { transport: 'kb-pre-retrieval' } }
    })
    if (input.type !== 'tool-input-available' || output.type !== 'tool-output-available') {
      throw new Error('Expected a knowledge search input and result')
    }
    expect(output.toolCallId).toBe(input.toolCallId)
    expect(output.output).toMatchObject([{ id: expect.any(String), title: '茶经', content: '煎茶用泉水。' }])
    const [{ id }] = output.output as Array<{ id: string }>
    expect(contextText).toContain('<knowledge-base-results>')
    expect(contextText).toContain(id)
    expect(contextText).toContain('茶经')
    expect(contextText).toContain('煎茶用泉水。')
    expect(contextText).toContain('[cite:ID]')
    expect(mockMainLoggerService.info).toHaveBeenCalledWith(expect.any(String), context)
    expect(mockMainLoggerService.info).toHaveBeenCalledWith(expect.any(String), { ...context, resultCount: 1 })
  })

  it('signals an empty search to both consumers', async () => {
    const { contextText, uiChunks } = await retrieveAssistantKnowledge({ ...context, query: 'compass' })
    expect(search).toHaveBeenCalledExactlyOnceWith('kb-a', 'compass')
    expect(contextText).toContain('status="empty"')
    expect(uiChunks[1]).toMatchObject({ type: 'tool-output-available', output: [] })
    expect(mockMainLoggerService.info).toHaveBeenCalledWith(expect.any(String), { ...context, resultCount: 0 })
  })

  it('distinguishes a failed search from empty results without rejecting the chat', async () => {
    const canary = 'Find the compass for knowledge-log-canary-26765.'
    search.mockRejectedValue(
      new APICallError({
        message: `Rejected embedding input: ${canary}`,
        url: 'https://api.example/v1/embeddings',
        requestBodyValues: { input: [canary] },
        statusCode: 400
      })
    )
    const { contextText, uiChunks } = await retrieveAssistantKnowledge({ ...context, query: canary })
    expect(search).toHaveBeenCalledExactlyOnceWith('kb-a', canary)
    expect(contextText).toContain('status="error"')
    expect(contextText).toContain(KNOWLEDGE_LOOKUP_ERROR_NOTE)
    expect(uiChunks[1]).toMatchObject({
      type: 'tool-output-available',
      output: { error: expect.stringContaining('Rejected embedding input') }
    })
    for (const spy of loggerSpies) {
      expect(inspect(spy.mock.calls, { depth: null })).not.toContain(canary)
    }
    expect(mockMainLoggerService.warn).toHaveBeenCalledWith(expect.any(String), {
      baseId: 'kb-a',
      errorName: 'AI_APICallError',
      statusCode: 400
    })
    expect(mockMainLoggerService.warn).toHaveBeenCalledWith(expect.any(String), context)
  })

  it.each(['', '???'])('skips search when the raw message has no FTS tokens (%j)', async (query) => {
    const text = extractUserMessageText({
      id: 'user',
      role: 'user',
      parts: [
        { type: 'text', text: query },
        { type: 'file', mediaType: 'image/png', url: 'file://compass.png' }
      ]
    })
    const { contextText, uiChunks } = await retrieveAssistantKnowledge({ ...context, query: text })
    expect(search).not.toHaveBeenCalled()
    expect(contextText).toContain('status="empty"')
    expect(uiChunks[1]).toMatchObject({ type: 'tool-output-available', output: [] })
    expect(mockMainLoggerService.info).toHaveBeenCalledWith(expect.any(String), context)
    expect(mockMainLoggerService.info).toHaveBeenCalledWith(expect.any(String), {
      ...context,
      resultCount: 0,
      skipped: true
    })
  })

  it('queries only the raw user text alongside a long attachment and caps the displayed query', async () => {
    const rawText = 'compass '.repeat(40).trim()
    const query = extractUserMessageText({
      id: 'user',
      role: 'user',
      parts: [
        { type: 'text', text: `  ${rawText}  ` },
        { type: 'file', mediaType: 'text/plain', url: `data:text/plain,${'attachment-body '.repeat(1000)}` },
        { type: 'text', text: 'vault  ' }
      ]
    })
    const { contextText, uiChunks } = await retrieveAssistantKnowledge({ ...context, query })
    expect(search).toHaveBeenCalledExactlyOnceWith('kb-a', `${rawText}  \nvault`)
    expect(contextText).toContain('status="empty"')
    expect(uiChunks[0]).toMatchObject({ input: { query: rawText.slice(0, 200), baseIds: ['kb-a'] } })
    expect(mockMainLoggerService.info).toHaveBeenCalledWith(expect.any(String), context)
  })

  it('does not start a search for an already aborted turn', async () => {
    const reason = new Error('Turn cancelled')
    await expect(
      retrieveAssistantKnowledge({ ...context, query: 'compass', signal: AbortSignal.abort(reason) })
    ).rejects.toBe(reason)
    expect(search).not.toHaveBeenCalled()
  })

  it('discards results if the turn is aborted during search', async () => {
    const abort = new AbortController()
    const reason = new Error('Turn cancelled')
    search.mockImplementationOnce(async () => {
      abort.abort(reason)
      return []
    })
    await expect(retrieveAssistantKnowledge({ ...context, query: 'compass', signal: abort.signal })).rejects.toBe(
      reason
    )
    expect(search).toHaveBeenCalledExactlyOnceWith('kb-a', 'compass')
  })
})

describe('insertAfterStartChunk', () => {
  const retry = { type: 'data-retry', data: { attempt: 1 } } as const
  const start = { type: 'start', messageId: 'assistant-turn' } as const
  const result: UIMessageChunk[] = [
    { type: 'tool-input-available', toolCallId: 'kb-call', toolName: 'kb_search', input: {} },
    { type: 'tool-output-available', toolCallId: 'kb-call', output: [] }
  ]

  it('inserts the pair immediately after the first start, preserving other chunks', async () => {
    const finish = { type: 'finish' } as const
    const upstream = new ReadableStream<UIMessageChunk>({
      start(controller) {
        for (const chunk of [retry, start, start, finish]) controller.enqueue(chunk)
        controller.close()
      }
    })
    const received: UIMessageChunk[] = []
    for await (const chunk of insertAfterStartChunk(upstream, result)) received.push(chunk)
    expect(received).toEqual([retry, start, ...result, start, finish])
  })

  it('passes through a failure before start without emitting tool chunks', async () => {
    const reason = new Error('Provider connection failed')
    const upstream = new ReadableStream<UIMessageChunk>({
      start(controller) {
        controller.enqueue(retry)
      },
      pull(controller) {
        controller.error(reason)
      }
    })
    const received: UIMessageChunk[] = []
    const read = async () => {
      for await (const chunk of insertAfterStartChunk(upstream, result)) received.push(chunk)
    }
    await expect(read()).rejects.toBe(reason)
    expect(received).toEqual([retry])
  })
})
