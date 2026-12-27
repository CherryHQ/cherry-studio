import { describe, expect, it } from 'vitest'

import type { CherryUIMessage } from '@shared/data/types/message'

import type { MessageListItem } from '../../types'
import {
  getDirectAssistantModelsByUserId,
  getRecordedModelId,
  hasPartialAssistantOutput,
  isInPlaceRetryableAssistantMessage,
  toMessageListItem
} from '../messageListItem'

describe('toMessageListItem', () => {
  it('keeps an unsent user message paused so the transcript can offer resend', () => {
    const message: CherryUIMessage = {
      id: 'withdrawn',
      role: 'user',
      parts: [{ type: 'text', text: 'Queued before Stop' }],
      metadata: { status: 'paused' }
    }

    expect(toMessageListItem(message, { topicId: 'session' }).status).toBe('paused')
  })

  it('projects the top-level totalTokens mirror into message stats', () => {
    const message = {
      id: 'message-1',
      role: 'assistant',
      parts: [],
      metadata: {
        status: 'pending',
        createdAt: '2026-01-01T00:00:00.000Z',
        totalTokens: 20
      }
    } as CherryUIMessage

    expect(toMessageListItem(message, { topicId: 'topic-1' }).stats).toEqual({ totalTokens: 20 })
  })

  it('lets the top-level totalTokens mirror override persisted stats while streaming', () => {
    const message = {
      id: 'message-1',
      role: 'assistant',
      parts: [],
      metadata: {
        status: 'pending',
        stats: { totalTokens: 100 },
        totalTokens: 150
      }
    } as CherryUIMessage

    expect(toMessageListItem(message, { topicId: 'topic-1' }).stats?.totalTokens).toBe(150)
  })

  it('resolves a snapshot-less row from its own frozen modelId', () => {
    const message = {
      id: 'm1',
      role: 'assistant',
      parts: [],
      metadata: { status: 'success', modelId: 'openai::gpt-4o' }
    } as CherryUIMessage

    const item = toMessageListItem(message, { topicId: 'topic-1' })

    expect(item.model).toEqual({ id: 'gpt-4o', name: 'gpt-4o', provider: 'openai' })
    expect(item.modelId).toBe('openai::gpt-4o')
  })

  it('keeps the persisted row model separate from a snapshot-reconstructed display id', () => {
    const message = {
      id: 'm-deleted-model',
      role: 'assistant',
      parts: [],
      metadata: {
        status: 'error',
        messageSnapshot: {
          id: 'assistant-1',
          name: 'Assistant',
          model: { id: 'gpt-4o', name: 'GPT-4o', provider: 'openai' }
        }
      }
    } as unknown as CherryUIMessage

    const item = toMessageListItem(message, { topicId: 'topic-1' })

    // Display identity is reconstructed from the snapshot, but no persisted row model exists.
    expect(item.modelId).toBe('openai::gpt-4o')
    expect(item.recordedModelId).toBeUndefined()
    expect(getRecordedModelId(item)).toBeUndefined()
    expect(isInPlaceRetryableAssistantMessage(item, message.parts)).toBe(false)
  })

  it('projects the persisted row model from metadata so a production error reply can retry in place', () => {
    const message = {
      id: 'm-projected',
      role: 'assistant',
      parts: [{ type: 'data-error', data: { message: 'failed' } }],
      metadata: {
        status: 'error',
        parentId: 'user-1',
        modelId: 'openai::gpt-4o',
        createdAt: '2026-01-01T00:00:00.000Z'
      }
    } as unknown as CherryUIMessage

    const item = toMessageListItem(message, { topicId: 'topic-1' })

    expect(item.recordedModelId).toBe('openai::gpt-4o')
    expect(getRecordedModelId(item)).toBe('openai::gpt-4o')
    expect(isInPlaceRetryableAssistantMessage(item, message.parts)).toBe(true)
  })

  it('qualifies only error replies with a persisted row model and no partial output for in-place retry', () => {
    const base = {
      id: 'm1',
      role: 'assistant',
      topicId: 'topic-1',
      parentId: 'user-1',
      createdAt: '2026-01-01T00:00:00.000Z'
    } as MessageListItem
    const errorOnly = [{ type: 'data-error', data: { message: 'failed' } }] as any

    expect(
      isInPlaceRetryableAssistantMessage({ ...base, status: 'error', recordedModelId: 'openai::gpt-4o' }, errorOnly)
    ).toBe(true)
    expect(
      isInPlaceRetryableAssistantMessage({ ...base, status: 'error', recordedModelId: 'openai::gpt-4o' }, [])
    ).toBe(true)
    // Partial output before the failure: in-place retry would reset and discard it.
    expect(
      isInPlaceRetryableAssistantMessage({ ...base, status: 'error', recordedModelId: 'openai::gpt-4o' }, [
        { type: 'text', text: 'Partial answer' },
        { type: 'data-error', data: { message: 'failed' } }
      ] as any)
    ).toBe(false)
    expect(
      isInPlaceRetryableAssistantMessage({ ...base, status: 'paused', recordedModelId: 'openai::gpt-4o' }, errorOnly)
    ).toBe(false)
    expect(
      isInPlaceRetryableAssistantMessage({ ...base, status: 'success', recordedModelId: 'openai::gpt-4o' }, errorOnly)
    ).toBe(false)
    expect(isInPlaceRetryableAssistantMessage({ ...base, status: 'error' }, errorOnly)).toBe(false)
    // Unknown parts are unsafe: no evidence the reset would not discard output.
    expect(isInPlaceRetryableAssistantMessage({ ...base, status: 'error', recordedModelId: 'openai::gpt-4o' })).toBe(
      false
    )
    expect(
      isInPlaceRetryableAssistantMessage(
        {
          ...base,
          role: 'user',
          status: 'error',
          recordedModelId: 'openai::gpt-4o'
        },
        errorOnly
      )
    ).toBe(false)
  })

  it('detects partial output beyond the error and empty scaffolding', () => {
    expect(hasPartialAssistantOutput([])).toBe(false)
    expect(hasPartialAssistantOutput([{ type: 'data-error', data: {} }] as any)).toBe(false)
    expect(hasPartialAssistantOutput([{ type: 'step-start' }] as any)).toBe(false)
    expect(hasPartialAssistantOutput([{ type: 'text', text: '   ' }] as any)).toBe(false)
    expect(hasPartialAssistantOutput([{ type: 'text', text: 'Partial' }] as any)).toBe(true)
    expect(hasPartialAssistantOutput([{ type: 'reasoning', text: 'thinking' }] as any)).toBe(true)
    expect(
      hasPartialAssistantOutput([
        { type: 'dynamic-tool', toolCallId: 'tool-1', toolName: 'read', state: 'output-available', output: {} }
      ] as any)
    ).toBe(true)
    expect(hasPartialAssistantOutput([{ type: 'file', mediaType: 'image/png', url: 'file:///x.png' }] as any)).toBe(
      true
    )
  })

  it('leaves the model undefined when the row has neither snapshot nor modelId (no live fallback)', () => {
    const message = { id: 'm2', role: 'assistant', parts: [], metadata: { status: 'success' } } as CherryUIMessage

    const item = toMessageListItem(message, { topicId: 'topic-1' })

    expect(item.model).toBeUndefined()
    expect(item.modelId).toBeUndefined()
  })

  it('projects a clear-context marker for the divider renderer', () => {
    const message = {
      id: 'clear-1',
      role: 'user',
      parts: [{ type: 'data-clear', data: {} }],
      metadata: { status: 'success' }
    } as CherryUIMessage

    expect(toMessageListItem(message, { topicId: 'topic-1' }).isContextBoundary).toBe(true)
  })

  it('extracts validated contextHandoff metadata without marking a context boundary', () => {
    const handoff = {
      mode: 'delta' as const,
      fromAgent: { id: 'agent-a', name: 'Agent A' },
      toAgent: { id: 'agent-b', name: 'Agent B' },
      deltaMessageCount: 4
    }
    const message = {
      id: 'user-handoff',
      role: 'user',
      parts: [
        { type: 'data-handoff', data: handoff },
        { type: 'text', text: 'Continue' }
      ],
      metadata: { status: 'success' }
    } as CherryUIMessage

    const item = toMessageListItem(message, { topicId: 'topic-1' })

    expect(item.contextHandoff).toEqual(handoff)
    expect(item.isContextBoundary).toBeUndefined()
  })

  it('derives scheduledRunReport from a data-scheduled-run-report part', () => {
    const run = { taskId: 'task-1', taskName: 'Digest', runId: 'run-1', firedAt: '2026-12-14T08:00:00.000Z' }
    const message = {
      id: 'report-1',
      role: 'user',
      parts: [{ type: 'data-scheduled-run-report', data: { ...run, report: 'PR #12 needs review.' } }],
      metadata: { status: 'success' }
    } as CherryUIMessage

    const item = toMessageListItem(message, { topicId: 'topic-1' })
    expect(item.scheduledRunReport).toEqual(run)
    expect(item.presentation).toBe('marker')
  })
})

describe('getDirectAssistantModelsByUserId', () => {
  it('keeps Cherry Cloud Auto as the selected model of a reply another model answered', () => {
    const reply = {
      id: 'assistant-auto',
      role: 'assistant',
      topicId: 'topic-1',
      parentId: 'user-1',
      createdAt: '2026-01-01T00:00:01.000Z',
      status: 'success',
      modelId: 'cherryai-subscription::auto',
      model: { id: 'glm-4.6', name: 'GLM 4.6', provider: 'cherryai-subscription' },
      messageSnapshot: {
        id: 'assistant-auto',
        name: 'Assistant',
        model: { id: 'auto', name: 'Default', provider: 'cherryai-subscription' },
        answeredModel: { id: 'glm-4.6', name: 'GLM 4.6', provider: 'cherryai-subscription' }
      }
    } as MessageListItem

    expect(getDirectAssistantModelsByUserId([reply]).get('user-1')).toEqual([
      expect.objectContaining({ id: 'cherryai-subscription::auto', apiModelId: 'auto', name: 'Default' })
    ])
  })

  it('collects only direct assistant child models and falls back to model snapshots', () => {
    const user = {
      id: 'user-1',
      role: 'user',
      topicId: 'topic-1',
      parentId: 'root',
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success'
    } as MessageListItem
    const firstReply = {
      id: 'assistant-a',
      role: 'assistant',
      topicId: 'topic-1',
      parentId: 'user-1',
      createdAt: '2026-01-01T00:00:01.000Z',
      status: 'success',
      modelId: 'provider-a::model-a',
      model: { id: 'model-a', name: 'Model A', provider: 'provider-a' }
    } as MessageListItem
    const duplicateReply = {
      ...firstReply,
      id: 'assistant-a-duplicate',
      createdAt: '2026-01-01T00:00:02.000Z'
    }
    const snapshotOnlyReply = {
      id: 'assistant-b',
      role: 'assistant',
      topicId: 'topic-1',
      parentId: 'user-1',
      createdAt: '2026-01-01T00:00:03.000Z',
      status: 'success',
      modelId: 'legacy-model-b',
      model: { id: 'model-b', name: 'Model B', provider: 'provider-b' }
    } as MessageListItem
    const followUpUser = {
      id: 'follow-up-user',
      role: 'user',
      topicId: 'topic-1',
      parentId: 'assistant-a',
      createdAt: '2026-01-01T00:00:04.000Z',
      status: 'success'
    } as MessageListItem
    const descendantReply = {
      id: 'assistant-c',
      role: 'assistant',
      topicId: 'topic-1',
      parentId: 'follow-up-user',
      createdAt: '2026-01-01T00:00:05.000Z',
      status: 'success',
      modelId: 'provider-c::model-c',
      model: { id: 'model-c', name: 'Model C', provider: 'provider-c' }
    } as MessageListItem

    const modelsByUserId = getDirectAssistantModelsByUserId([
      user,
      firstReply,
      duplicateReply,
      snapshotOnlyReply,
      followUpUser,
      descendantReply
    ])

    expect(modelsByUserId.get('user-1')).toEqual([
      expect.objectContaining({ id: 'provider-a::model-a', name: 'Model A', providerId: 'provider-a' }),
      expect.objectContaining({ id: 'provider-b::model-b', name: 'Model B', providerId: 'provider-b' })
    ])
    expect(modelsByUserId.get('user-1')).toHaveLength(2)
  })
})
