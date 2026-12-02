import { mockPreferenceService } from '@test-mocks/renderer/PreferenceService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { preferenceService } from '@data/PreferenceService'
import i18n from '@renderer/i18n/resolver'
import type { MessageExportView } from '@renderer/types/messageExport'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

import { fetchGenerate, fetchMessagesSummary, fetchNoteSummary, generateTopicTitle } from '../aiGeneration'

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

describe('manual topic title generation', () => {
  it('forwards the original template and last five messages, omitting image attachments and normalizing the result', async () => {
    const system = 'Write a title using {{model_name}}'
    await preferenceService.set('topic.naming_prompt', system)
    readQuickModelMock.mockResolvedValue(null)
    readDefaultModelMock.mockResolvedValue(null)
    ipcRequestMock.mockResolvedValueOnce({ text: '"Trip planning"\r\n' })

    const messages: MessageExportView[] = Array.from({ length: 6 }, (_, index) => ({
      id: `message-${index}`,
      role: index % 2 ? 'assistant' : 'user',
      topicId: 'topic',
      createdAt: '2026-01-01T00:00:00Z',
      status: 'success',
      parts: [{ type: 'text', text: `Message ${index}` }]
    }))
    messages[5].parts.push(
      { type: 'text', text: '![Preview](data:image/png;base64,aGk=)' },
      { type: 'file', filename: 'photo.png', mediaType: 'image/png', url: 'https://example.test/photo.png' },
      {
        type: 'file',
        filename: 'itinerary.pdf',
        mediaType: 'application/pdf',
        url: 'https://example.test/itinerary.pdf'
      }
    )

    await expect(generateTopicTitle({ messages })).resolves.toEqual({ text: 'Trip planning' })
    expect(ipcRequestMock).toHaveBeenCalledExactlyOnceWith('ai.topic.generate_title', {
      system,
      prompt: expect.any(String)
    })
    expect(JSON.parse(ipcRequestMock.mock.calls[0][1].prompt)).toEqual([
      { role: 'assistant', mainText: 'Message 1' },
      { role: 'user', mainText: 'Message 2' },
      { role: 'assistant', mainText: 'Message 3' },
      { role: 'user', mainText: 'Message 4' },
      { role: 'assistant', mainText: 'Message 5\n\n![Preview](image_url)', files: ['itinerary.pdf'] }
    ])
  })

  it('returns the existing empty-response text and surfaces the main-process configuration error', async () => {
    ipcRequestMock.mockResolvedValueOnce({ text: '  ' })
    await expect(generateTopicTitle({ messages: [] })).resolves.toEqual({
      text: null,
      error: i18n.t('error.no_response')
    })
    const message = 'DeepSeek is disabled. Open Settings → Model Services.'
    ipcRequestMock.mockRejectedValueOnce(new IpcError(aiErrorCodes.AI_REQUEST_FAILED, message))
    await expect(generateTopicTitle({ messages: [] })).resolves.toEqual({ text: null, error: message })
  })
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
})
