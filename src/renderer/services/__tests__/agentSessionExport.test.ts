import { beforeEach, describe, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import { exportViewToUIMessage } from '@renderer/utils/message/exportView'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { CherryMessagePart } from '@shared/data/types/message'
import { createScheduledRunReportPart } from '@shared/data/types/uiParts'

vi.mock('@data/DataApiService', () => ({
  dataApiService: {
    get: vi.fn()
  }
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      error: vi.fn()
    })
  }
}))

vi.mock('@renderer/services/ExportService', () => ({
  exportMarkdownContentAsFile: vi.fn(),
  messagesToMarkdown: vi.fn()
}))

vi.mock('@renderer/utils/export', () => ({
  messagesToPlainText: vi.fn()
}))

vi.mock('@renderer/utils/markdown', () => ({
  markdownToPlainText: vi.fn((value: string) => value)
}))

const { getAgentSessionMessagesForExport } = await import('../agentSessionExport')

function createSessionMessage(
  overrides: Partial<AgentSessionMessageEntity> & Pick<AgentSessionMessageEntity, 'id' | 'role'>
): AgentSessionMessageEntity {
  const { id, role, ...rest } = overrides

  return {
    id,
    sessionId: 'session-a',
    role,
    data: { parts: [{ type: 'text', text: id }] },
    searchableText: id,
    status: 'success',
    modelId: null,
    messageSnapshot: null,
    stats: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...rest
  }
}

describe('agentSessionExport', () => {
  beforeEach(() => {
    vi.mocked(dataApiService.get).mockReset()
  })

  it('keeps import provenance through image-capture conversion without replacing stored author identity', async () => {
    const row = createSessionMessage({
      id: 'imported-answer',
      role: 'assistant',
      provenance: { source: 'codex', sourceOrder: 3 },
      messageSnapshot: {
        id: 'source-session',
        name: 'Source title',
        model: { id: 'gpt', name: 'GPT', provider: 'openai' }
      }
    })
    vi.mocked(dataApiService.get).mockResolvedValueOnce({ items: [row] })
    const messages = await getAgentSessionMessagesForExport({ id: 'session-a', agentId: 'agent-a', name: 'Session A' })
    const captured = exportViewToUIMessage(messages[0])
    expect(captured.metadata?.provenance).toEqual(row.provenance)
    expect(captured.metadata?.messageSnapshot).toEqual(row.messageSnapshot)
    expect(captured.parts).toEqual(row.data.parts)
  })

  it('resolves the export model from snapshot → row modelId → live agent fallback, in that order', async () => {
    vi.mocked(dataApiService.get).mockResolvedValueOnce({
      items: [
        createSessionMessage({ id: 'assistant-without-snapshot', role: 'assistant' }),
        createSessionMessage({ id: 'assistant-with-modelId', role: 'assistant', modelId: 'openai::gpt-5' }),
        createSessionMessage({ id: 'user-without-snapshot', role: 'user' }),
        createSessionMessage({
          id: 'assistant-with-snapshot',
          role: 'assistant',
          messageSnapshot: {
            id: 'agent-a',
            name: 'Agent A',
            model: { id: 'stored-model', name: 'Stored Model', provider: 'stored-provider' }
          }
        })
      ],
      nextCursor: undefined
    })

    const messages = await getAgentSessionMessagesForExport(
      { id: 'session-a', agentId: 'agent-a', name: 'Session A' },
      {
        modelFallback: {
          id: 'fallback-model',
          name: 'Fallback Model',
          provider: 'fallback-provider'
        }
      }
    )

    const modelByMessageId = new Map(messages.map((message) => [message.id, message.model]))
    // No snapshot and no modelId → live agent fallback.
    expect(modelByMessageId.get('assistant-without-snapshot')).toEqual({
      id: 'fallback-model',
      name: 'Fallback Model',
      provider: 'fallback-provider',
      group: ''
    })
    // No snapshot but a stored modelId → the row's own frozen model, not the live fallback.
    expect(modelByMessageId.get('assistant-with-modelId')).toEqual({
      id: 'gpt-5',
      name: 'gpt-5',
      provider: 'openai',
      group: ''
    })
    expect(modelByMessageId.get('user-without-snapshot')).toBeUndefined()
    expect(modelByMessageId.get('assistant-with-snapshot')).toEqual({
      id: 'stored-model',
      name: 'Stored Model',
      provider: 'stored-provider',
      group: ''
    })
  })

  it('lets a later message cite the tool results of an earlier one in the export', async () => {
    const searchPart = {
      type: 'tool-web_search',
      toolCallId: 'search-1',
      state: 'output-available',
      input: { query: 'q' },
      output: [{ id: '3f2a1b9c-1', title: 'First', url: 'https://a.com/x', content: 'alpha' }]
    } as unknown as CherryMessagePart
    // The API pages newest-first; the export reverses into chronological order.
    vi.mocked(dataApiService.get).mockResolvedValueOnce({
      items: [
        createSessionMessage({
          id: 'follow-up',
          role: 'assistant',
          data: { parts: [{ type: 'text', text: 'still [cite:3f2a1b9c-1]' }] }
        }),
        createSessionMessage({ id: 'searched', role: 'assistant', data: { parts: [searchPart] } })
      ],
      nextCursor: undefined
    })

    const messages = await getAgentSessionMessagesForExport({ id: 'session-a', agentId: 'agent-a', name: 'Session A' })

    expect(messages.map((message) => message.id)).toEqual(['searched', 'follow-up'])
    expect(messages[0].priorCitationParts).toBeUndefined()
    expect(messages[1].priorCitationParts).toEqual([searchPart])
  })

  it('stops paging at maxMessages instead of walking the whole session', async () => {
    vi.mocked(dataApiService.get)
      .mockResolvedValueOnce({
        items: [createSessionMessage({ id: 'newest', role: 'user' })],
        nextCursor: 'older'
      })
      .mockResolvedValueOnce({
        items: [createSessionMessage({ id: 'older', role: 'user' })],
        nextCursor: undefined
      })

    const messages = await getAgentSessionMessagesForExport(
      { id: 'session-a', agentId: 'agent-a', name: 'Session A' },
      { maxMessages: 1 }
    )

    expect(dataApiService.get).toHaveBeenCalledTimes(1)
    expect(messages.map((message) => message.id)).toEqual(['newest'])
  })

  it('excludes scheduled run report messages (live deliveries and forked copies) from export views', async () => {
    const scheduledRun = { taskId: 'task-1', taskName: 'Digest', runId: 'run-1', firedAt: '2026-12-14T08:00:00.000Z' }
    const reportPart = createScheduledRunReportPart({ ...scheduledRun, report: 'Private raw report.' })
    vi.mocked(dataApiService.get).mockResolvedValueOnce({
      items: [
        createSessionMessage({
          id: 'relay-reply',
          role: 'assistant',
          data: { parts: [{ type: 'text', text: 'Here is your digest.' }] }
        }),
        createSessionMessage({
          id: 'clear-boundary',
          role: 'user',
          data: { parts: [{ type: 'data-clear', data: {} }] }
        }),
        createSessionMessage({
          id: 'report-copy',
          role: 'user',
          data: { parts: [reportPart] }
        }),
        createSessionMessage({
          id: 'report-live',
          role: 'user',
          data: { parts: [reportPart] },
          delivery: {
            version: 1,
            scheduledRun,
            sender: { agentId: 'agent-a', sessionId: 'run-session' },
            receiver: { agentId: 'agent-a', sessionId: 'session-a' },
            replyPolicy: 'none',
            sourceMessageId: null,
            outcome: 'success',
            error: null,
            statusAt: '2026-12-14T08:00:01.000Z',
            status: 'consumed',
            inReplyTo: null,
            turnRef: null
          }
        })
      ],
      nextCursor: undefined
    })

    const messages = await getAgentSessionMessagesForExport({ id: 'session-a', agentId: 'agent-a', name: 'Session A' })

    expect(messages.map((message) => message.id)).toEqual(['relay-reply'])
  })
})
