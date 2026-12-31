import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: vi.fn() }
}))

// i18n is only used for display strings (agent name, error text); return
// the defaultValue so assertions stay independent of the translation catalog.
vi.mock('@renderer/i18n/resolver', () => ({
  default: {
    t: vi.fn((_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? _key)
  }
}))

import { importService } from '../ImportService'

/**
 * Minimal ChatGPT export shape — enough to pass `validate()` and exercise the
 * importer's message-tree conversion.
 */
function chatgptExport(secondTitle = 'Solo') {
  const conv = (title: string, turns: Array<[role: 'user' | 'assistant', text: string]>) => {
    const mapping: Record<string, any> = { root: { id: 'root', children: ['n0'] } }
    let prev = 'root'
    turns.forEach(([role, text], i) => {
      const id = `${title}-n${i}`
      mapping[id] = {
        id,
        parent: prev,
        children: i === turns.length - 1 ? [] : [`${title}-n${i + 1}`],
        message: {
          id,
          author: { role },
          content: {
            content_type: 'text',
            parts: [text]
          },
          create_time: 1700000000 + i
        }
      }
      prev = id
    })
    mapping.root.children = [`${title}-n0`]
    return { title, create_time: 1700000000, update_time: 1700000100, mapping, current_node: prev }
  }

  return JSON.stringify([
    conv('Greeting', [
      ['user', 'Hi'],
      ['assistant', 'Hello!']
    ]),
    conv(secondTitle, [['user', 'Just me']])
  ])
}

describe('importService.importConversations', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('sends parsed ChatGPT conversations to ai.agent.import_conversations and reports progress', async () => {
    const onProgress = vi.fn()
    const createdAgent = { id: 'agent-1', name: 'ChatGPT Import', type: 'pi-durable' }
    vi.mocked(ipcApi.request).mockResolvedValue({
      agent: createdAgent,
      sessionIds: ['session-1', 'session-2'],
      messagesCount: 3
    })

    const response = await importService.importConversations(chatgptExport(), undefined, onProgress)

    expect(response.success).toBe(true)
    expect(response.agent).toEqual(createdAgent)
    expect(response.topicsCount).toBe(2)
    expect(response.messagesCount).toBe(3)

    expect(onProgress.mock.calls.map(([progress]) => progress)).toEqual([0, 5, 10, 20, 100])

    expect(vi.mocked(ipcApi.request)).toHaveBeenCalledExactlyOnceWith('ai.agent.import_conversations', {
      agent: { name: 'ChatGPT Import', emoji: '💬' },
      conversations: [
        {
          name: 'Greeting',
          createdAt: '2023-11-14T22:13:20.000Z',
          lastActivityAt: '2023-11-14T22:15:00.000Z',
          activeSourceId: 'Greeting-n1',
          messages: [
            {
              sourceId: 'Greeting-n0',
              role: 'user',
              parts: [{ type: 'text', text: 'Hi' }],
              createdAt: '2023-11-14T22:13:20.000Z',
              updatedAt: undefined
            },
            {
              sourceId: 'Greeting-n1',
              parentSourceId: 'Greeting-n0',
              role: 'assistant',
              parts: [{ type: 'text', text: 'Hello!' }],
              createdAt: '2023-11-14T22:13:21.000Z',
              updatedAt: undefined,
              model: { id: 'gpt-5', name: 'GPT-5', provider: 'openai', group: 'gpt-5' }
            }
          ]
        },
        {
          name: 'Solo',
          createdAt: '2023-11-14T22:13:20.000Z',
          lastActivityAt: '2023-11-14T22:15:00.000Z',
          activeSourceId: 'Solo-n0',
          messages: [
            {
              sourceId: 'Solo-n0',
              role: 'user',
              parts: [{ type: 'text', text: 'Just me' }],
              createdAt: '2023-11-14T22:13:20.000Z',
              updatedAt: undefined
            }
          ]
        }
      ]
    })
  })

  it('forwards Claude thinking and anonymous tool calls as AI SDK message parts', async () => {
    vi.mocked(ipcApi.request).mockResolvedValue({
      agent: { id: 'agent-claude', name: 'Claude Import', type: 'pi-durable' },
      sessionIds: ['session-claude'],
      messagesCount: 2
    })

    const fileContent = JSON.stringify([
      {
        uuid: 'conversation-1',
        name: 'Claude tools',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:10.000Z',
        chat_messages: [
          {
            uuid: 'user-1',
            sender: 'human',
            text: 'Question',
            content: [{ type: 'text', text: 'Question' }],
            created_at: '2026-01-01T00:00:00.000Z',
            updated_at: '2026-01-01T00:00:00.000Z'
          },
          {
            uuid: 'assistant-1',
            sender: 'assistant',
            text: 'Answer',
            content: [
              {
                type: 'thinking',
                thinking: 'Reasoning',
                start_timestamp: '2026-01-01T00:00:01.000Z',
                stop_timestamp: '2026-01-01T00:00:03.000Z'
              },
              { type: 'tool_use', id: null, name: 'search', input: { query: 'Cherry Studio' } },
              { type: 'tool_result', tool_use_id: null, content: [{ type: 'text', text: 'Result' }] },
              { type: 'text', text: 'Answer' }
            ],
            created_at: '2026-01-01T08:00:01.125+08:00',
            updated_at: '2026-01-01T00:00:04.000Z'
          }
        ]
      }
    ])

    const response = await importService.importConversations(fileContent, 'claude')
    const payload = vi.mocked(ipcApi.request).mock.calls[0][1] as {
      conversations: Array<{
        messages: Array<{ role: string; createdAt?: string; updatedAt?: string; parts: unknown[] }>
      }>
    }
    const assistantMsg = payload.conversations[0].messages.find((msg) => msg.role === 'assistant')

    expect(response).toMatchObject({ success: true, topicsCount: 1, messagesCount: 2 })
    expect(assistantMsg).toMatchObject({
      createdAt: '2026-01-01T00:00:01.125Z',
      updatedAt: '2026-01-01T00:00:04.000Z'
    })
    expect(assistantMsg?.parts).toEqual([
      {
        type: 'reasoning',
        text: 'Reasoning',
        state: 'done',
        providerMetadata: { cherry: { thinkingMs: 2000 } }
      },
      {
        type: 'dynamic-tool',
        toolCallId: 'assistant-1-tool-0',
        toolName: 'search',
        input: { query: 'Cherry Studio' },
        state: 'output-available',
        output: 'Result'
      },
      { type: 'text', text: 'Answer' }
    ])
  })

  it('forwards branched parentSourceId links and activeSourceId to main', async () => {
    vi.mocked(ipcApi.request).mockResolvedValue({
      agent: { id: 'agent-branched', name: 'ChatGPT Import', type: 'pi-durable' },
      sessionIds: ['session-1'],
      messagesCount: 6
    })

    const sourceMessage = (role: 'user' | 'assistant', text: string) => ({
      author: { role },
      content: { content_type: 'text', parts: [text] }
    })
    const fileContent = JSON.stringify([
      {
        title: 'Branched chat',
        create_time: null,
        current_node: 'assistant-2b',
        mapping: {
          root: { children: ['user-1'] },
          'user-1': { parent: 'root', message: sourceMessage('user', 'question') },
          'assistant-1': {
            parent: 'user-1',
            message: { ...sourceMessage('assistant', 'answer'), create_time: 1700000000 }
          },
          'user-2a': { parent: 'assistant-1', message: sourceMessage('user', 'first follow-up') },
          'assistant-2a': { parent: 'user-2a', message: sourceMessage('assistant', 'first reply') },
          'user-2b': { parent: 'assistant-1', message: sourceMessage('user', 'edited follow-up') },
          'assistant-2b': { parent: 'user-2b', message: sourceMessage('assistant', 'edited reply') }
        }
      }
    ])

    const response = await importService.importConversations(fileContent, 'chatgpt')
    const payload = vi.mocked(ipcApi.request).mock.calls[0][1] as {
      conversations: Array<{
        activeSourceId?: string
        messages: Array<{ sourceId: string; parentSourceId?: string }>
      }>
    }

    expect(response).toMatchObject({ success: true, topicsCount: 1, messagesCount: 6 })
    expect(payload.conversations[0].activeSourceId).toBe('assistant-2b')
    expect(payload.conversations[0].messages.map((m) => [m.sourceId, m.parentSourceId])).toEqual([
      ['user-1', undefined],
      ['assistant-1', 'user-1'],
      ['user-2a', 'assistant-1'],
      ['assistant-2a', 'user-2a'],
      ['user-2b', 'assistant-1'],
      ['assistant-2b', 'user-2b']
    ])
  })

  it('returns a failure response without calling IPC for invalid, empty, or parse-broken exports', async () => {
    const unsupportedResponse = await importService.importConversations('definitely not json')
    const emptyClaudeResponse = await importService.importConversations('[]', 'claude')
    const emptyChatgptResponse = await importService.importConversations('[]', 'chatgpt')
    const brokenExport = JSON.stringify([{ title: 'broken', create_time: 1, mapping: null }])
    const brokenResponse = await importService.importConversations(brokenExport, 'chatgpt')

    expect(unsupportedResponse.success).toBe(false)
    expect(emptyClaudeResponse.success).toBe(false)
    expect(emptyChatgptResponse.success).toBe(false)
    expect(brokenResponse).toMatchObject({ success: false, topicsCount: 0, messagesCount: 0 })
    expect(vi.mocked(ipcApi.request)).not.toHaveBeenCalled()
  })

  it('rejects an empty export at validate stage in both importers, keeping the entry points symmetric', async () => {
    const { ChatgptImporter } = await import('../importers/ChatgptImporter')
    const { AnthropicImporter } = await import('../importers/AnthropicImporter')

    expect(new ChatgptImporter().validate('[]')).toBe(false)
    expect(new AnthropicImporter().validate('[]')).toBe(false)
    expect(importService.detectImporter('[]')).toBeNull()
  })

  it('returns failure counts and message when atomic main import rejects', async () => {
    vi.mocked(ipcApi.request).mockRejectedValueOnce(new Error('database unavailable'))

    const response = await importService.importConversations(chatgptExport())

    expect(response).toMatchObject({
      success: false,
      topicsCount: 0,
      messagesCount: 0,
      error: 'database unavailable'
    })
    expect(vi.mocked(ipcApi.request)).toHaveBeenCalledTimes(1)
  })

  it('clamps long Unicode conversation titles at surrogate boundaries to satisfy the IPC command schema for both ChatGPT and Claude exports', async () => {
    const { ImportConversationsCommandSchema } = await import('@shared/ipc/schemas/ai')
    const { SESSION_NAME_MAX_LENGTH } = await import('@shared/data/api/schemas/agentSessions')
    // Surrogate pair '😀' starts at index 254 (high surrogate at 254, low at 255) so naive slice(0, 255) splits it.
    const longUnicodeTitle = `${'a'.repeat(SESSION_NAME_MAX_LENGTH - 1)}😀extra-title-tail`

    vi.mocked(ipcApi.request).mockResolvedValue({
      agent: { id: 'agent-1', name: 'Import', type: 'pi-durable' },
      sessionIds: ['session-1', 'session-2'],
      messagesCount: 3
    })

    const chatgptResponse = await importService.importConversations(chatgptExport(longUnicodeTitle), 'chatgpt')
    expect(chatgptResponse.success).toBe(true)
    const chatgptPayload = vi.mocked(ipcApi.request).mock.calls[0][1]
    expect(ImportConversationsCommandSchema.safeParse(chatgptPayload).success).toBe(true)
    const chatgptName = (chatgptPayload as { conversations: Array<{ name: string }> }).conversations[1].name
    expect(chatgptName.length).toBeLessThanOrEqual(SESSION_NAME_MAX_LENGTH)
    expect(chatgptName).toBe('a'.repeat(SESSION_NAME_MAX_LENGTH - 1))

    vi.mocked(ipcApi.request).mockClear()

    const claudeExport = JSON.stringify([
      {
        uuid: 'conv-1',
        name: 'Short title',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:10.000Z',
        chat_messages: [
          {
            uuid: 'm-1',
            sender: 'human',
            text: 'Hi',
            content: [{ type: 'text', text: 'Hi' }],
            created_at: '2026-01-01T00:00:00.000Z',
            updated_at: '2026-01-01T00:00:00.000Z'
          }
        ]
      },
      {
        uuid: 'conv-2',
        name: longUnicodeTitle,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:10.000Z',
        chat_messages: [
          {
            uuid: 'm-2',
            sender: 'human',
            text: 'Long title turn',
            content: [{ type: 'text', text: 'Long title turn' }],
            created_at: '2026-01-01T00:00:00.000Z',
            updated_at: '2026-01-01T00:00:00.000Z'
          }
        ]
      }
    ])
    const claudeResponse = await importService.importConversations(claudeExport, 'claude')
    expect(claudeResponse.success).toBe(true)
    const claudePayload = vi.mocked(ipcApi.request).mock.calls[0][1]
    expect(ImportConversationsCommandSchema.safeParse(claudePayload).success).toBe(true)
    const claudeName = (claudePayload as { conversations: Array<{ name: string }> }).conversations[1].name
    expect(claudeName.length).toBeLessThanOrEqual(SESSION_NAME_MAX_LENGTH)
    expect(claudeName).toBe('a'.repeat(SESSION_NAME_MAX_LENGTH - 1))
  })
})
