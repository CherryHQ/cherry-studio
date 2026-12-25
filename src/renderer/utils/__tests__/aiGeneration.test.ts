import { mockPreferenceService } from '@test-mocks/renderer/PreferenceService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { preferenceService } from '@data/PreferenceService'
import i18n from '@renderer/i18n/resolver'

import { fetchGenerate, fetchMessagesSummary, fetchNoteSummary } from '../aiGeneration'

// Stand-in Model — only `.id` reaches the request; nothing else is inspected.
const TEST_MODEL = { id: 'quick-model', provider: 'test-provider' }

const { generateTextMock, ipcRequestMock, ipcEvents } = vi.hoisted(() => ({
  ipcEvents: new Map<string, Set<(payload: any) => void>>(),
  generateTextMock:
    vi.fn<
      (args: {
        requestId?: string
        uniqueModelId: string
        utilityTask?: boolean
        reasoningEffort?: string
        system?: string
        prompt?: string
        streamDeltas?: boolean
      }) => Promise<{ text: string }>
    >(),
  ipcRequestMock: vi.fn()
}))
vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: (route: string, input: any) => ipcRequestMock(route, input),
    on: (event: string, callback: (payload: any) => void) => {
      const listeners = ipcEvents.get(event) ?? new Set()
      listeners.add(callback)
      ipcEvents.set(event, listeners)
      return () => listeners.delete(callback)
    }
  }
}))
const emit = (event: string, payload: unknown) => ipcEvents.get(event)?.forEach((callback) => callback(payload))

const { readQuickModelMock, readDefaultModelMock } = vi.hoisted(() => ({
  readQuickModelMock: vi.fn(),
  readDefaultModelMock: vi.fn()
}))
vi.mock('@renderer/utils/model', () => ({
  readQuickModel: () => readQuickModelMock(),
  readDefaultModel: () => readDefaultModelMock()
}))

beforeEach(async () => {
  mockPreferenceService._resetMockState()
  await i18n.changeLanguage('en-US')
  vi.clearAllMocks()
  generateTextMock.mockResolvedValue({ text: 'A title' })
  ipcRequestMock.mockImplementation((route: string, input: any) => {
    if (route === 'ai.text.generate') return generateTextMock(input)
    if (route === 'ai.text.abort') return Promise.resolve(undefined)
    throw new Error(`Unexpected route: ${route}`)
  })
  readQuickModelMock.mockResolvedValue(TEST_MODEL)
  readDefaultModelMock.mockResolvedValue(TEST_MODEL)
})

describe('aiGeneration reasoning opt-out', () => {
  it('fetchNoteSummary disables reasoning on the naming request', async () => {
    expect(await fetchNoteSummary({ content: 'note body' })).toBe('A title')
  })
})

describe('signed-out CherryAI opt-in', () => {
  it('lets topic and note naming use the built-in free model while signed out', async () => {
    await fetchMessagesSummary({ messages: [] })
    await fetchNoteSummary({ content: 'note body' })
    expect(generateTextMock.mock.calls.map(([input]) => input.utilityTask)).toEqual([true, true])
  })

  it('fetchGenerate opts in only when its caller asks', async () => {
    await fetchGenerate({ prompt: 'p', content: 'c', utilityTask: true })
    await fetchGenerate({ prompt: 'p', content: 'c' })
    expect(generateTextMock.mock.calls.map(([input]) => input.utilityTask)).toEqual([true, undefined])
  })
})

describe('fetchGenerate cancellation', () => {
  it('relays an in-flight abort to ai.text.abort with the same request id', async () => {
    generateTextMock.mockImplementationOnce(() => new Promise(() => undefined))
    const controller = new AbortController()
    void fetchGenerate({
      prompt: 'system prompt',
      content: 'user content',
      signal: controller.signal,
      throwOnError: true
    }).catch(() => undefined)

    await vi.waitFor(() => expect(generateTextMock).toHaveBeenCalledTimes(1))
    const requestId = generateTextMock.mock.calls[0][0].requestId
    expect(requestId).toEqual(expect.any(String))

    controller.abort(new DOMException('cancelled', 'AbortError'))

    expect(ipcRequestMock).toHaveBeenCalledWith('ai.text.abort', { requestId })
  })

  it('never dispatches a generation for an already-aborted signal', async () => {
    const controller = new AbortController()
    const reason = new DOMException('cancelled before dispatch', 'AbortError')
    controller.abort(reason)

    await expect(
      fetchGenerate({
        prompt: 'system prompt',
        content: 'user content',
        signal: controller.signal,
        throwOnError: true
      })
    ).rejects.toBe(reason)

    expect(generateTextMock).not.toHaveBeenCalled()
  })

  it('stops relaying once the generation settles', async () => {
    const controller = new AbortController()
    await fetchGenerate({ prompt: 'system prompt', content: 'user content', signal: controller.signal })

    controller.abort(new DOMException('cancelled after completion', 'AbortError'))

    expect(ipcRequestMock).not.toHaveBeenCalledWith('ai.text.abort', expect.anything())
  })

  it('keeps legacy callers on the existing request shape when no signal is supplied', async () => {
    await fetchGenerate({ prompt: 'system prompt', content: 'user content' })

    expect(generateTextMock.mock.calls[0][0]).not.toHaveProperty('requestId')
    expect(ipcRequestMock).not.toHaveBeenCalledWith('ai.text.abort', expect.anything())
  })
})

describe('fetchGenerate streaming', () => {
  // Catches deltas from another generation leaking in, or a listener left behind after the reply.
  it('reports only its own request deltas while generating, then stops listening', async () => {
    const deltas: string[] = []
    generateTextMock.mockImplementationOnce(async ({ requestId, streamDeltas }) => {
      expect(streamDeltas).toBe(true)
      emit('ai.text.delta', { requestId, delta: 'Hel' })
      emit('ai.text.delta', { requestId: 'someone-else', delta: 'XX' })
      emit('ai.text.delta', { requestId, delta: 'lo' })
      return { text: 'Hello' }
    })

    const text = await fetchGenerate({ prompt: 'p', content: 'c', onTextDelta: (delta) => deltas.push(delta) })

    expect(text).toBe('Hello')
    expect(deltas).toEqual(['Hel', 'lo'])
    expect(ipcEvents.get('ai.text.delta')?.size ?? 0).toBe(0)
  })
})

it.each([
  { prefix: 'a'.repeat(2000), tail: 'omitted text' },
  { prefix: 'a'.repeat(1999), tail: '🎉omitted text' }
])('bounds title input without cutting a Unicode character', async ({ prefix, tail }) => {
  const messageFields = { topicId: 'topic', createdAt: '2026-12-04T00:00:00.000Z', status: 'success' } as const
  await fetchMessagesSummary({
    messages: [
      {
        ...messageFields,
        id: 'user-message',
        role: 'user',
        parts: [{ type: 'text', text: prefix + tail }]
      },
      {
        ...messageFields,
        id: 'assistant-message',
        role: 'assistant',
        parts: [
          { type: 'text', text: 'Short reply' },
          { type: 'file', mediaType: 'text/plain', filename: 'summary.txt', url: 'file:///summary.txt' }
        ]
      }
    ]
  })

  expect(JSON.parse(generateTextMock.mock.calls[0][0].prompt!)).toEqual([
    { role: 'user', mainText: prefix },
    { role: 'assistant', mainText: 'Short reply', files: ['summary.txt'] }
  ])
})

// Catch unbounded/Markdown output and cross-talk from the conversation preference.
describe('note naming boundary', () => {
  it.each([
    ['a'.repeat(3000), 'a'.repeat(37)],
    ['# **Roadmap** [Plan](https://example.test/a/b)\n\nLater paragraph', 'Roadmap Plan'],
    ['| A | B |\n| --- | --- |\n| x | y |', null],
    ['', null]
  ])('normalizes the model response %j', async (text, expected) => {
    generateTextMock.mockResolvedValue({ text })
    expect(await fetchNoteSummary({ content: '# Note\n' + 'body '.repeat(600) })).toBe(expected)
  })

  it('resolves the translated note prompt and substitutes the actual language independently of topic preferences', async () => {
    await preferenceService.set('app.language', 'zh-CN')
    await preferenceService.set('topic.naming_prompt', 'Distinct conversation instruction {{language}}')
    await i18n.changeLanguage('zh-CN')
    const translated = i18n.t('prompts.note_title')
    expect(translated).toContain('{{language}}')
    expect(translated).toContain('37')
    expect(translated).toContain('笔记')

    await fetchNoteSummary({ content: 'note body' })
    expect(generateTextMock.mock.calls[0][0].system).toBe(translated.replace('{{language}}', 'zh-CN'))
    expect(generateTextMock.mock.calls[0][0].system).not.toContain('Distinct conversation')
    expect(generateTextMock.mock.calls[0][0].system).not.toContain('{{language}}')

    await fetchMessagesSummary({ messages: [{ role: 'user', parts: [] } as never] })
    expect(generateTextMock.mock.calls[1][0].system).toBe('Distinct conversation instruction zh-CN')
  })

  it('preserves long conversation names while bounding only note names', async () => {
    generateTextMock.mockResolvedValue({ text: 'a'.repeat(80) })
    expect(await fetchMessagesSummary({ messages: [] })).toEqual({ text: 'a'.repeat(80) })
    expect(await fetchNoteSummary({ content: 'note' })).toBe('a'.repeat(37))
  })

  it('does not invent a title without a model or on generation failure', async () => {
    readQuickModelMock.mockResolvedValue(null)
    readDefaultModelMock.mockResolvedValue(null)
    expect(await fetchNoteSummary({ content: 'note' })).toBeNull()
    expect(generateTextMock).not.toHaveBeenCalled()
    readDefaultModelMock.mockResolvedValue(TEST_MODEL)
    generateTextMock.mockRejectedValue(new Error('offline'))
    expect(await fetchNoteSummary({ content: 'note' })).toBeNull()
  })

  // Callers classify and localize the failure, which a flattened English message cannot support.
  it('returns the thrown conversation-naming failure itself', async () => {
    const failure = Object.assign(new Error('Cherry Cloud model is unavailable'), { name: 'ModelUnavailableError' })
    generateTextMock.mockRejectedValue(failure)
    const result = await fetchMessagesSummary({ messages: [] })
    expect(result.text).toBeNull()
    expect(result.error).toBe(failure)
  })
})
