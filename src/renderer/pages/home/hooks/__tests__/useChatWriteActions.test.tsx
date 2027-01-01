import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { invalidateMessages, loggerError, streamOpen } = vi.hoisted(() => ({
  invalidateMessages: vi.fn(),
  loggerError: vi.fn(),
  streamOpen: vi.fn()
}))

vi.mock('@data/DataApiService', () => ({ dataApiService: { get: vi.fn(), patch: vi.fn() } }))
vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: loggerError }) }
}))
vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: (_route: string, input: unknown) => streamOpen(input) }
}))
vi.mock('@renderer/hooks/useAssistant', () => ({
  useAssistant: () => ({ assistant: { settings: {} } })
}))
vi.mock('@renderer/services/messageUiStateCache', () => ({
  invalidateCachedMessageUiStates: invalidateMessages
}))

import type { Topic } from '@renderer/types/topic'
import { aiStreamAdmissionReasons } from '@shared/ai/transport'
import { SetActiveNodeSchema } from '@shared/data/api/schemas/topics'
import type { AssistantTurnOptions, Message } from '@shared/data/types/message'
import type { UniqueModelId } from '@shared/data/types/model'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

import { useChatWriteActions } from '../useChatWriteActions'

function makeCache() {
  return {
    branchWithoutIds: vi.fn((prev: unknown) => prev),
    seedOptimisticBranch: vi.fn(async () => {}),
    seedReservedMessages: vi.fn(async () => {}),
    patchMessageInBranch: vi.fn(),
    rollbackBranch: vi.fn(async () => {}),
    deleteMessageTrigger: vi.fn(async () => ({ deletedIds: [] })),
    deleteMessageGroupTrigger: vi.fn(async () => ({ deletedIds: [] })),
    patchMessageTrigger: vi.fn(async () => {}),
    createSiblingTrigger: vi.fn(async () => ({})),
    createMessageTrigger: vi.fn(async () => ({})),
    setActiveNodeTrigger: vi.fn(async () => ({}))
  } as unknown as Parameters<typeof useChatWriteActions>[0]['cache']
}

const uiMsg = (
  id: string,
  role: string,
  parentId: string | null,
  isContextBoundary = false,
  status = 'success'
): any => ({
  id,
  role,
  parts: isContextBoundary ? [{ type: 'data-clear', data: {} }] : [],
  metadata: { parentId, status }
})

function renderActions(
  uiMessages: ReturnType<typeof uiMsg>[],
  cache = makeCache(),
  activeNodeId = uiMessages.at(-1)?.id ?? null,
  startNewContextBlocked = false,
  stop: () => Promise<void> = vi.fn(async () => {}),
  topic = { id: 't1' } as Topic
) {
  const scrollToBottom = vi.fn()
  const regenerate = vi.fn<Parameters<typeof useChatWriteActions>[0]['regenerate']>(async () => {})
  const seedReservedMessages = vi.fn(async () => {})
  const { result, rerender } = renderHook(
    ({ composerModelId, composerTurnOptions, messages = uiMessages, activeId = activeNodeId }) =>
      useChatWriteActions({
        topic,
        uiMessages: messages,
        activeNodeId: activeId,
        regenerate,
        stop,
        refresh: vi.fn(async () => {}),
        cache,
        seedReservedMessages,
        scrollToBottom,
        startNewContextBlocked,
        composerModelId,
        composerTurnOptions
      }),
    {
      initialProps: {
        composerModelId: undefined as UniqueModelId | undefined,
        composerTurnOptions: undefined as AssistantTurnOptions | undefined,
        messages: undefined as ReturnType<typeof uiMsg>[] | undefined,
        activeId: undefined as string | null | undefined
      }
    }
  )
  return {
    actions: result.current.actions,
    result,
    rerender: rerender as (props: {
      composerModelId: UniqueModelId | undefined
      composerTurnOptions?: AssistantTurnOptions
      messages?: ReturnType<typeof uiMsg>[]
      activeId?: string | null
    }) => void,
    cache,
    scrollToBottom,
    regenerate,
    seedReservedMessages
  }
}

describe('useChatWriteActions — pause', () => {
  beforeEach(() => vi.clearAllMocks())

  it('logs a failed stream stop instead of exposing a rejected pause callback', async () => {
    const stopError = new Error('abort failed')
    const stop = vi.fn<() => Promise<void>>().mockRejectedValueOnce(stopError)
    const { actions } = renderActions([uiMsg('u1', 'user', 'vroot')], makeCache(), 'u1', false, stop)

    const pauseResult = actions.pause() as unknown
    if (pauseResult instanceof Promise) await expect(pauseResult).rejects.toBe(stopError)

    expect(pauseResult).toBeUndefined()
    await vi.waitFor(() =>
      expect(loggerError).toHaveBeenCalledWith('Failed to pause chat stream', { topicId: 't1', error: stopError })
    )
  })
})

function clearMessage() {
  return {
    id: 'clear-1',
    topicId: 't1',
    parentId: 'u1',
    role: 'user',
    data: { parts: [{ type: 'data-clear', data: {} }] },
    searchableText: '',
    status: 'success',
    siblingsGroupId: 0,
    modelId: null,
    messageSnapshot: null,
    stats: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }
}

describe('useChatWriteActions — clear context', () => {
  beforeEach(() => vi.clearAllMocks())

  it('does nothing when the topic has no active message', async () => {
    const { actions, cache, scrollToBottom } = renderActions([], makeCache(), null)

    expect(actions.canStartNewContext).toBe(false)
    await actions.startNewContext()

    expect(cache.createMessageTrigger).not.toHaveBeenCalled()
    expect(cache.deleteMessageTrigger).not.toHaveBeenCalled()
    expect(scrollToBottom).not.toHaveBeenCalled()
  })

  it('creates a clear marker under the active message without publishing it as a streaming live node', async () => {
    const cache = makeCache()
    vi.mocked(cache.createMessageTrigger).mockResolvedValueOnce(clearMessage() as never)
    const seedReservedMessages = vi.fn(async () => {})
    const scrollToBottom = vi.fn()
    const { result } = renderHook(() =>
      useChatWriteActions({
        topic: { id: 't1' } as Topic,
        uiMessages: [uiMsg('u1', 'user', 'vroot')],
        activeNodeId: 'u1',
        regenerate: vi.fn(async () => {}),
        stop: vi.fn(async () => {}),
        refresh: vi.fn(async () => {}),
        cache,
        seedReservedMessages,
        scrollToBottom,
        startNewContextBlocked: false
      })
    )

    await act(async () => {
      await result.current.actions.startNewContext()
    })

    expect(cache.createMessageTrigger).toHaveBeenCalledWith({
      params: { topicId: 't1' },
      body: {
        parentId: 'u1',
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'data-clear', data: {} }] }
      }
    })
    expect(cache.seedReservedMessages).toHaveBeenCalledWith([
      expect.objectContaining({
        id: 'clear-1',
        role: 'user',
        parts: [{ type: 'data-clear', data: {} }],
        metadata: expect.objectContaining({ parentId: 'u1', status: 'success' })
      })
    ])
    expect(seedReservedMessages).not.toHaveBeenCalled()
    expect(scrollToBottom).toHaveBeenCalledOnce()
  })

  it('does not start while the shared write gate is blocked', async () => {
    const { actions, cache } = renderActions([uiMsg('u1', 'user', 'vroot')], makeCache(), 'u1', true)

    expect(actions.canStartNewContext).toBe(false)
    await act(async () => {
      await actions.startNewContext()
    })

    expect(cache.createMessageTrigger).not.toHaveBeenCalled()
    expect(cache.deleteMessageTrigger).not.toHaveBeenCalled()
  })

  it('removes the active clear marker without cascading and rolls the cache forward immediately', async () => {
    const { actions, cache, scrollToBottom } = renderActions([
      uiMsg('u1', 'user', 'vroot'),
      uiMsg('clear-1', 'user', 'u1', true)
    ])

    await act(async () => {
      await actions.startNewContext()
    })

    expect(cache.seedOptimisticBranch).toHaveBeenCalledOnce()
    expect(cache.deleteMessageTrigger).toHaveBeenCalledWith({
      params: { id: 'clear-1' },
      query: { cascade: false }
    })
    expect(scrollToBottom).toHaveBeenCalledOnce()
  })

  it('rolls back a failed create and leaves the viewport unchanged', async () => {
    const cache = makeCache()
    const error = new Error('create failed')
    vi.mocked(cache.createMessageTrigger).mockRejectedValueOnce(error)
    const { actions, scrollToBottom } = renderActions([uiMsg('u1', 'user', 'vroot')], cache)

    await act(async () => {
      await expect(actions.startNewContext()).rejects.toBe(error)
    })

    expect(cache.rollbackBranch).toHaveBeenCalledOnce()
    expect(scrollToBottom).not.toHaveBeenCalled()
  })

  it('rolls back a failed undo', async () => {
    const cache = makeCache()
    const error = new Error('delete failed')
    vi.mocked(cache.deleteMessageTrigger).mockRejectedValueOnce(error)
    const { actions } = renderActions([uiMsg('u1', 'user', 'vroot'), uiMsg('clear-1', 'user', 'u1', true)], cache)

    await act(async () => {
      await expect(actions.startNewContext()).rejects.toBe(error)
    })

    expect(cache.rollbackBranch).toHaveBeenCalledOnce()
  })

  it('shares one in-flight operation across repeated clicks', async () => {
    const cache = makeCache()
    let resolveCreate!: (value: ReturnType<typeof clearMessage>) => void
    vi.mocked(cache.createMessageTrigger).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve
        }) as never
    )
    const { actions, result } = renderActions([uiMsg('u1', 'user', 'vroot')], cache)

    expect(result.current.actions.canStartNewContext).toBe(true)
    let first!: Promise<void>
    act(() => {
      first = actions.startNewContext()
    })
    void actions.startNewContext()

    expect(cache.createMessageTrigger).toHaveBeenCalledOnce()
    expect(result.current.actions.canStartNewContext).toBe(false)

    await act(async () => {
      resolveCreate(clearMessage())
      await first
    })
    expect(result.current.actions.canStartNewContext).toBe(true)
  })
})

describe('useChatWriteActions — first-turn delete', () => {
  beforeEach(() => vi.clearAllMocks())

  // vroot → u1(user) → a1(assistant). rootId = 'vroot'.
  const tree = () => [uiMsg('u1', 'user', 'vroot'), uiMsg('a1', 'assistant', 'u1')]

  it('treats the first turn like any other loaded message', () => {
    const { actions } = renderActions(tree())

    expect(actions.getMessageDeleteAvailability('u1')).toEqual({ enabled: true })
    expect(actions.getMessageDeleteAvailability('a1')).toEqual({ enabled: true })
  })

  it('splices a first-turn message onto the virtual root without cascading', async () => {
    const cache = makeCache()
    const { actions } = renderActions(tree(), cache)

    await actions.deleteMessage('u1')

    expect(cache.deleteMessageTrigger).toHaveBeenCalledWith({ params: { id: 'u1' }, query: { cascade: false } })
    expect(invalidateMessages).toHaveBeenCalledWith(['u1'])
  })

  it('accepts a multi-select plan containing the first turn', async () => {
    const cache = makeCache()
    const { actions } = renderActions(tree(), cache)

    await actions.deleteMessage('a1', { selectedMessageIds: ['u1', 'a1'] })

    expect(cache.deleteMessageTrigger).toHaveBeenCalledWith({ params: { id: 'a1' }, query: { cascade: false } })
  })

  it('rejects a multi-select plan containing a generating message before any write', async () => {
    const cache = makeCache()
    const messages = [uiMsg('u1', 'user', 'vroot'), uiMsg('a1', 'assistant', 'u1', false, 'pending')]
    const { actions } = renderActions(messages, cache)

    await expect(actions.deleteMessage('u1', { selectedMessageIds: ['u1', 'a1'] })).rejects.toThrow()
    expect(cache.seedOptimisticBranch).not.toHaveBeenCalled()
    expect(cache.deleteMessageTrigger).not.toHaveBeenCalled()
  })

  it('splices a deeper (non-first-turn) message', async () => {
    const { actions, cache } = renderActions(tree())
    await actions.deleteMessage('a1', { selectedMessageIds: ['a1'] })
    expect(cache.deleteMessageTrigger).toHaveBeenCalledWith({ params: { id: 'a1' }, query: { cascade: false } })
    expect(invalidateMessages).toHaveBeenCalledWith(['a1'])
  })

  it('rejects a single-message deletion through shared availability while it is generating', async () => {
    const cache = makeCache()
    const { actions } = renderActions([uiMsg('a1', 'assistant', 'u1', false, 'pending')], cache)

    expect(actions.getMessageDeleteAvailability('a1')).toEqual({ enabled: false, reason: 'generating' })
    await expect(actions.deleteMessage('a1')).rejects.toThrow()
    expect(cache.seedOptimisticBranch).not.toHaveBeenCalled()
    expect(cache.deleteMessageTrigger).not.toHaveBeenCalled()
  })

  it('does not couple deletion availability to root metadata loading', async () => {
    const { actions, cache } = renderActions(tree())

    expect(actions.getMessageDeleteAvailability('u1')).toEqual({ enabled: true })
    await actions.deleteMessage('u1')
    expect(cache.deleteMessageTrigger).toHaveBeenCalledWith({ params: { id: 'u1' }, query: { cascade: false } })
  })

  it('rejects group deletion when any reply is outside the loaded page', async () => {
    const cache = makeCache()
    const { actions } = renderActions([uiMsg('a1', 'assistant', 'u1')], cache)

    expect(actions.getMessageDeleteAvailability('missing')).toEqual({
      enabled: false,
      reason: 'not-loaded'
    })
    await expect(actions.deleteMessageGroup(['a1', 'missing'])).rejects.toThrow()
    expect(cache.seedOptimisticBranch).not.toHaveBeenCalled()
    expect(cache.deleteMessageGroupTrigger).not.toHaveBeenCalled()
  })

  it('splices multi-model replies without deleting their user-message parent', async () => {
    const cache = makeCache()
    vi.mocked(cache.deleteMessageGroupTrigger).mockResolvedValueOnce({ deletedIds: ['a1', 'a2'] })
    const messages = [...tree(), uiMsg('a2', 'assistant', 'u1')]
    const { actions } = renderActions(messages, cache)

    await actions.deleteMessageGroup(['a1', 'a2'])

    expect(cache.deleteMessageGroupTrigger).toHaveBeenCalledWith({ params: { id: 'a1' } })

    expect(cache.deleteMessageTrigger).not.toHaveBeenCalled()
    expect(invalidateMessages).toHaveBeenCalledWith(['a1', 'a2'])
  })

  it('reconciles optimistic state with the authoritative deleted ids', async () => {
    const cache = makeCache()
    vi.mocked(cache.deleteMessageGroupTrigger).mockResolvedValueOnce({ deletedIds: ['a1-old', 'a1', 'a2'] })
    const messages = [...tree(), uiMsg('a2', 'assistant', 'u1')]
    const { actions } = renderActions(messages, cache)

    await actions.deleteMessageGroup(['a1', 'a2'])

    expect(cache.deleteMessageGroupTrigger).toHaveBeenCalledWith({ params: { id: 'a1' } })

    const reconcile = vi.mocked(cache.seedOptimisticBranch).mock.calls[1][0]
    reconcile([])
    expect(cache.branchWithoutIds).toHaveBeenLastCalledWith([], new Set(['a1-old', 'a1', 'a2']))
    expect(invalidateMessages).toHaveBeenCalledWith(['a1-old', 'a1', 'a2'])
  })

  it('rejects group deletion through shared availability while a reply is generating', async () => {
    const cache = makeCache()
    const messages = [uiMsg('a1', 'assistant', 'u1', false, 'pending')]
    const { actions } = renderActions(messages, cache)

    expect(actions.getMessageDeleteAvailability('a1')).toEqual({ enabled: false, reason: 'generating' })
    await expect(actions.deleteMessageGroup(['a1'])).rejects.toThrow()
    expect(cache.seedOptimisticBranch).not.toHaveBeenCalled()
    expect(cache.deleteMessageGroupTrigger).not.toHaveBeenCalled()
  })
})

describe('useChatWriteActions — edit message', () => {
  beforeEach(() => vi.clearAllMocks())

  it('applies streamed translations to the latest cached reply without sending its source back', async () => {
    const { actions, cache } = renderActions([uiMsg('m1', 'assistant', 'u1')])
    const translation = { content: 'Translated', targetLanguage: 'en-us' }
    await actions.editMessage('m1', { translation })

    const edited = { type: 'text', text: 'Saved edit' }
    const message = { id: 'm1', data: { parts: [edited] } } as Message
    const patch = vi.mocked(cache.seedOptimisticBranch).mock.calls[0][0]
    expect(patch([{ message }])[0].message.data.parts).toEqual([
      edited,
      { type: 'data-translation', data: translation }
    ])
    expect(cache.patchMessageTrigger).toHaveBeenCalledWith({ params: { id: 'm1' }, body: { translation } })
  })

  it('optimistically patches branch messages and persists edited parts', async () => {
    const editedParts = [{ type: 'text', text: 'edited' }]
    const { actions, cache } = renderActions([uiMsg('m1', 'user', 'vroot')])

    await actions.editMessage('m1', editedParts as any)

    expect(cache.seedOptimisticBranch).toHaveBeenCalledOnce()
    expect(cache.patchMessageTrigger).toHaveBeenCalledWith({
      params: { id: 'm1' },
      body: { data: { parts: editedParts } }
    })
    expect(cache.rollbackBranch).not.toHaveBeenCalled()

    const updateBranch = vi.mocked(cache.seedOptimisticBranch).mock.calls[0][0] as (items: any[]) => any[]
    expect(
      updateBranch([
        {
          message: { id: 'm1', data: { parts: [{ type: 'text', text: 'old' }], role: 'user' } },
          siblingsGroup: [{ id: 'm2', data: { parts: [{ type: 'text', text: 'sibling' }] } }]
        },
        {
          message: { id: 'm3', data: { parts: [{ type: 'text', text: 'other' }] } }
        }
      ])
    ).toEqual([
      {
        message: { id: 'm1', data: { parts: editedParts, role: 'user' } },
        siblingsGroup: [{ id: 'm2', data: { parts: [{ type: 'text', text: 'sibling' }] } }]
      },
      {
        message: { id: 'm3', data: { parts: [{ type: 'text', text: 'other' }] } }
      }
    ])
  })

  it('rolls back the optimistic branch when persisting edited parts fails', async () => {
    const editedParts = [{ type: 'text', text: 'edited' }]
    const error = new Error('patch failed')
    const { actions, cache } = renderActions([uiMsg('m1', 'user', 'vroot')])
    vi.mocked(cache.patchMessageTrigger).mockRejectedValueOnce(error)

    await expect(actions.editMessage('m1', editedParts as any)).rejects.toBe(error)

    expect(cache.seedOptimisticBranch).toHaveBeenCalledOnce()
    expect(cache.patchMessageTrigger).toHaveBeenCalledWith({
      params: { id: 'm1' },
      body: { data: { parts: editedParts } }
    })
    expect(cache.rollbackBranch).toHaveBeenCalledOnce()
  })
})

describe('useChatWriteActions — regenerate', () => {
  beforeEach(() => vi.clearAllMocks())

  it('keeps regeneration pending until the request finishes', async () => {
    const assistantMessage = uiMsg('a1', 'assistant', 'u1')
    assistantMessage.parts = [{ type: 'text', text: 'answer' }]
    const { actions, regenerate } = renderActions([uiMsg('u1', 'user', 'vroot'), assistantMessage])
    let finishRegenerate: (() => void) | undefined
    regenerate.mockImplementationOnce(() => new Promise<void>((resolve) => (finishRegenerate = resolve)))

    let finished = false
    const request = actions.regenerate('a1').then(() => {
      finished = true
    })

    await Promise.resolve()
    expect(finished).toBe(false)

    finishRegenerate?.()
    await request
    expect(finished).toBe(true)
  })

  it('inherits the persisted turn options when retrying an assistant message', async () => {
    const assistantMessage = uiMsg('a1', 'assistant', 'u1')
    assistantMessage.parts = [{ type: 'text', text: 'answer' }]
    assistantMessage.metadata.turnOptions = {
      modelPrompts: [{ modelId: 'provider::model-a' as any, systemPrompt: 'Frozen prompt' }],
      reasoningEffort: 'high',
      serviceTier: 'flex',
      fastMode: true
    }
    const { actions, regenerate } = renderActions([uiMsg('u1', 'user', 'vroot'), assistantMessage])

    await actions.regenerate('a1')

    expect(regenerate).toHaveBeenCalledWith({
      body: expect.objectContaining({
        parentAnchorId: 'u1',
        modelPrompts: [{ modelId: 'provider::model-a', systemPrompt: 'Frozen prompt' }],
        reasoningEffort: 'high',
        serviceTier: 'flex',
        fastMode: true
      })
    })
  })

  it.each(['provider::model-a', 'provider::model-b'] as const)(
    'uses composer turn options instead of the persisted snapshot when regenerating with %s',
    async (composerModelId) => {
      const assistantMessage = uiMsg('a1', 'assistant', 'u1')
      assistantMessage.metadata.modelId = 'provider::model-a'
      assistantMessage.metadata.turnOptions = { reasoningEffort: 'low', serviceTier: 'flex', fastMode: true }
      assistantMessage.parts = [{ type: 'text', text: 'answer' }]
      streamOpen.mockResolvedValueOnce({ mode: 'started', reservedMessages: [] })
      const { result, rerender, regenerate } = renderActions([uiMsg('u1', 'user', 'vroot'), assistantMessage])
      rerender({
        composerModelId,
        composerTurnOptions: { reasoningEffort: 'high', serviceTier: 'standard', fastMode: false }
      })

      await result.current.actions.regenerate('a1')

      expect(regenerate).not.toHaveBeenCalled()
      expect(streamOpen).toHaveBeenCalledWith({
        trigger: 'regenerate-message',
        topicId: 't1',
        parentAnchorId: 'u1',
        appendToLiveGroupMessageId: 'a1',
        mentionedModelIds: [composerModelId],
        reasoningEffort: 'high',
        serviceTier: 'standard',
        fastMode: false
      })
    }
  )

  it('uses composer turn options including explicit fastMode false when retrying a failed assistant in place', async () => {
    const failedAssistant = uiMsg('a1', 'assistant', 'u1', false, 'error')
    failedAssistant.metadata.modelId = 'provider::model-a'
    failedAssistant.metadata.turnOptions = { reasoningEffort: 'low', serviceTier: 'flex', fastMode: true }
    failedAssistant.parts = [{ type: 'data-error', data: { message: 'failed' } }]
    streamOpen.mockResolvedValueOnce({ mode: 'started', reservedMessages: [] })
    const { result, rerender, regenerate } = renderActions([uiMsg('u1', 'user', 'vroot'), failedAssistant])
    rerender({
      composerModelId: 'provider::model-a',
      composerTurnOptions: { reasoningEffort: 'high', serviceTier: 'standard', fastMode: false }
    })

    await result.current.actions.regenerate('a1')

    expect(regenerate).not.toHaveBeenCalled()
    expect(streamOpen).toHaveBeenCalledWith({
      trigger: 'regenerate-message',
      topicId: 't1',
      parentAnchorId: 'u1',
      retryMessageId: 'a1',
      mentionedModelIds: ['provider::model-a'],
      reasoningEffort: 'high',
      serviceTier: 'standard',
      fastMode: false
    })
  })

  it('uses composer turn options on the fallback regenerate branch for a user message', async () => {
    const assistantMessage = uiMsg('a1', 'assistant', 'u1')
    assistantMessage.metadata.isActiveBranch = true
    assistantMessage.metadata.turnOptions = { reasoningEffort: 'low', serviceTier: 'flex', fastMode: true }
    const { result, rerender, regenerate } = renderActions([uiMsg('u1', 'user', 'vroot'), assistantMessage])
    rerender({
      composerModelId: undefined,
      composerTurnOptions: { reasoningEffort: 'high', serviceTier: 'standard', fastMode: false }
    })

    await result.current.actions.regenerate('u1')

    expect(streamOpen).not.toHaveBeenCalled()
    expect(regenerate).toHaveBeenCalledWith({
      body: expect.objectContaining({
        parentAnchorId: 'u1',
        reasoningEffort: 'high',
        serviceTier: 'standard',
        fastMode: false
      })
    })
  })

  it('prefers explicit options.turnOptions over composer turn options when regenerating', async () => {
    const assistantMessage = uiMsg('a1', 'assistant', 'u1')
    assistantMessage.metadata.modelId = 'provider::model-a'
    assistantMessage.parts = [{ type: 'text', text: 'answer' }]
    streamOpen.mockResolvedValueOnce({ mode: 'started', reservedMessages: [] })
    const { result, rerender, regenerate } = renderActions([uiMsg('u1', 'user', 'vroot'), assistantMessage])
    rerender({
      composerModelId: 'provider::model-a',
      composerTurnOptions: { reasoningEffort: 'high', serviceTier: 'standard', fastMode: false }
    })

    await result.current.actions.regenerate('a1', {
      turnOptions: { reasoningEffort: 'low', serviceTier: 'flex', fastMode: true }
    })

    expect(regenerate).not.toHaveBeenCalled()
    expect(streamOpen).toHaveBeenCalledWith({
      trigger: 'regenerate-message',
      topicId: 't1',
      parentAnchorId: 'u1',
      appendToLiveGroupMessageId: 'a1',
      mentionedModelIds: ['provider::model-a'],
      reasoningEffort: 'low',
      serviceTier: 'flex',
      fastMode: true
    })
  })

  it('uses the selected composer model when regenerating from a user message', async () => {
    const { result, rerender, regenerate } = renderActions([uiMsg('u1', 'user', 'vroot')])
    rerender({ composerModelId: 'provider::model-b' })

    await result.current.actions.regenerate('u1')

    expect(regenerate).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({
          parentAnchorId: 'u1',
          mentionedModels: ['provider::model-b']
        })
      })
    )
  })

  it('ignores a second click during a paused reply retry and allows another attempt after failure', async () => {
    const paused = uiMsg('a1', 'assistant', 'u1', false, 'paused')
    paused.metadata.modelId = 'provider::model-a'
    const { actions } = renderActions([uiMsg('u1', 'user', 'vroot'), paused])
    const pending = Promise.withResolvers<void>()
    streamOpen.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ reservedMessages: [] })

    const first = actions.regenerate('a1')
    const duplicate = actions.regenerate('a1')
    expect(streamOpen).toHaveBeenCalledTimes(1)
    pending.reject(new Error('offline'))
    await expect(first).rejects.toThrow('offline')
    await duplicate
    await actions.regenerate('a1')
    expect(streamOpen).toHaveBeenCalledTimes(2)
  })

  it('retries a failed assistant in place through Main and seeds the fresh attempt identity', async () => {
    const failedAssistant = uiMsg('a1', 'assistant', 'u1', false, 'error')
    failedAssistant.metadata.modelId = 'provider::model-a'
    failedAssistant.metadata.turnOptions = { serviceTier: 'fast' }
    failedAssistant.parts = [{ type: 'data-error', data: { message: 'failed' } }]
    const activeExecution = {
      executionId: 'provider::model-a',
      attemptId: 2,
      anchorMessageId: 'a1'
    }
    const reservedMessage = {
      ...failedAssistant,
      parts: [],
      metadata: { ...failedAssistant.metadata, status: 'pending' }
    }
    streamOpen.mockResolvedValueOnce({
      mode: 'started',
      reservedMessages: [reservedMessage],
      activeExecutions: [activeExecution]
    })
    const { actions, regenerate, seedReservedMessages } = renderActions([uiMsg('u1', 'user', 'vroot'), failedAssistant])

    await actions.regenerate('a1')

    expect(regenerate).not.toHaveBeenCalled()
    expect(streamOpen).toHaveBeenCalledWith({
      trigger: 'regenerate-message',
      topicId: 't1',
      parentAnchorId: 'u1',
      retryMessageId: 'a1',
      mentionedModelIds: ['provider::model-a'],
      serviceTier: 'fast'
    })
    expect(seedReservedMessages).toHaveBeenCalledWith([reservedMessage], {
      activeExecutions: [activeExecution],
      preserveActiveNode: undefined
    })
  })

  it('uses an explicit model override when retrying a failed assistant with a different provider', async () => {
    const failedAssistant = uiMsg('a1', 'assistant', 'u1', false, 'error')
    failedAssistant.metadata.modelId = 'provider::model-a'
    failedAssistant.parts = [{ type: 'data-error', data: { message: 'failed' } }]
    streamOpen.mockResolvedValueOnce({ mode: 'started', reservedMessages: [] })
    const { result, rerender, regenerate } = renderActions([uiMsg('u1', 'user', 'vroot'), failedAssistant])
    rerender({ composerModelId: 'provider::model-c' })

    await result.current.actions.regenerate('a1', { modelId: 'provider::model-b' })

    expect(regenerate).not.toHaveBeenCalled()
    expect(streamOpen).toHaveBeenCalledWith({
      trigger: 'regenerate-message',
      topicId: 't1',
      parentAnchorId: 'u1',
      appendToLiveGroupMessageId: 'a1',
      mentionedModelIds: ['provider::model-b']
    })
    expect(streamOpen.mock.calls[0][0]).not.toHaveProperty('retryMessageId')
  })

  it.each([
    ['error', 'provider-a::model-x', 'default'],
    ['error', 'provider-a::model-x', 'explicit'],
    ['error', 'provider-a::model-x', undefined],
    ['paused', 'provider-a::model-x', 'explicit'],
    ['success', 'provider-a::model-x', undefined],
    ['error', undefined, undefined]
  ])(
    'uses the latest composer selection for a %s reply with model %s and source %s',
    async (status, modelId, modelSelection) => {
      const assistantMessage = uiMsg('a1', 'assistant', 'u1', false, status)
      assistantMessage.metadata.modelId = modelId
      assistantMessage.metadata.modelSelection = modelSelection
      if (status !== 'success') assistantMessage.parts = [{ type: 'text', text: 'partial answer' }]
      streamOpen.mockResolvedValueOnce({ mode: 'started', reservedMessages: [] })
      const { result, rerender } = renderActions([uiMsg('u1', 'user', 'vroot'), assistantMessage])
      rerender({ composerModelId: 'provider-a::model-x' })
      rerender({ composerModelId: 'provider-b::model-x' })

      await result.current.actions.regenerate('a1')

      expect(streamOpen).toHaveBeenCalledWith({
        trigger: 'regenerate-message',
        topicId: 't1',
        parentAnchorId: 'u1',
        appendToLiveGroupMessageId: 'a1',
        mentionedModelIds: ['provider-b::model-x']
      })
    }
  )

  it('retries in place when the composer still selects the failed model', async () => {
    const assistantMessage = uiMsg('a1', 'assistant', 'u1', false, 'error')
    assistantMessage.metadata.modelId = 'provider-a::model-x'
    streamOpen.mockResolvedValueOnce({ mode: 'started', reservedMessages: [] })
    const { result, rerender } = renderActions([uiMsg('u1', 'user', 'vroot'), assistantMessage])
    rerender({ composerModelId: 'provider-a::model-x' })

    await result.current.actions.regenerate('a1')

    expect(streamOpen).toHaveBeenCalledWith({
      trigger: 'regenerate-message',
      topicId: 't1',
      parentAnchorId: 'u1',
      retryMessageId: 'a1',
      mentionedModelIds: ['provider-a::model-x']
    })
  })

  it.each(['success', 'pending'])('regenerates a non-text %s reply with the appropriate model', async (status) => {
    if (status === 'success') streamOpen.mockResolvedValueOnce({ mode: 'started', reservedMessages: [] })
    const nonTextAssistant = uiMsg('a1', 'assistant', 'u1', false, status)
    nonTextAssistant.metadata.modelId = 'provider::model-a'
    nonTextAssistant.parts =
      status === 'pending' ? [] : [{ type: 'data-code', data: { content: 'const ok = true', language: 'ts' } }]
    const { result, rerender, regenerate } = renderActions([uiMsg('u1', 'user', 'vroot'), nonTextAssistant])
    rerender({ composerModelId: 'provider::model-b' })

    await result.current.actions.regenerate('a1')

    if (status === 'pending') {
      expect(streamOpen).not.toHaveBeenCalled()
      expect(regenerate).toHaveBeenCalledWith({
        body: expect.objectContaining({ parentAnchorId: 'u1' })
      })
      expect(regenerate.mock.calls[0][0]?.body).not.toHaveProperty('mentionedModels')
    } else {
      expect(regenerate).not.toHaveBeenCalled()
      expect(streamOpen).toHaveBeenCalledWith({
        trigger: 'regenerate-message',
        topicId: 't1',
        parentAnchorId: 'u1',
        appendToLiveGroupMessageId: 'a1',
        mentionedModelIds: ['provider::model-b']
      })
    }
  })

  it('routes an explicit @ model through Main so a live reply group can append without moving the branch', async () => {
    const assistantMessage = uiMsg('a1', 'assistant', 'u1')
    assistantMessage.metadata.modelId = 'provider::model-a'
    assistantMessage.metadata.modelSelection = 'explicit'
    assistantMessage.parts = [{ type: 'text', text: 'answer in progress' }]
    const reservedMessage = {
      ...uiMsg('a2', 'assistant', 'u1', false, 'pending'),
      metadata: {
        ...uiMsg('a2', 'assistant', 'u1', false, 'pending').metadata,
        modelId: 'provider::model-b'
      }
    }
    const activeExecution = {
      executionId: 'provider::model-b',
      attemptId: 2,
      anchorMessageId: 'a2'
    }
    streamOpen.mockResolvedValueOnce({
      mode: 'started',
      reservedMessages: [reservedMessage],
      activeExecutions: [activeExecution],
      preserveActiveNode: true
    })
    const { actions, regenerate, seedReservedMessages } = renderActions([
      uiMsg('u1', 'user', 'vroot'),
      assistantMessage
    ])

    await actions.regenerate('a1', { modelId: 'provider::model-b' })

    expect(regenerate).not.toHaveBeenCalled()
    expect(streamOpen).toHaveBeenCalledWith({
      trigger: 'regenerate-message',
      topicId: 't1',
      parentAnchorId: 'u1',
      appendToLiveGroupMessageId: 'a1',
      mentionedModelIds: ['provider::model-b']
    })
    expect(seedReservedMessages).toHaveBeenCalledWith([reservedMessage], {
      activeExecutions: [activeExecution],
      preserveActiveNode: true
    })
  })

  it.each(['default', undefined] as const)(
    'uses the current model for %s replies with different-model siblings',
    async (modelSelection) => {
      const replyA = uiMsg('a1', 'assistant', 'u1', false, 'success')
      replyA.metadata.modelId = 'provider::model-a'
      replyA.metadata.modelSelection = modelSelection
      replyA.parts = [{ type: 'text', text: 'original answer' }]
      const replyB = uiMsg('a2', 'assistant', 'u1', false, 'success')
      replyB.metadata.modelId = 'provider::model-b'
      replyB.metadata.modelSelection = modelSelection
      replyB.parts = [{ type: 'text', text: 'regenerated after switching models' }]
      const { actions, regenerate } = renderActions([uiMsg('u1', 'user', 'vroot'), replyA, replyB])

      await actions.regenerate('a2')

      expect(streamOpen).not.toHaveBeenCalled()
      expect(regenerate).toHaveBeenCalledWith({
        body: expect.objectContaining({ parentAnchorId: 'u1' })
      })
      expect(regenerate.mock.calls[0][0]?.body).not.toHaveProperty('mentionedModels')
    }
  )

  it.each([true, false])('uses the current model for explicit replies: %s', async (hasSibling) => {
    const replyA = uiMsg('a1', 'assistant', 'u1', false, 'success')
    replyA.metadata.modelId = 'provider::model-a'
    replyA.metadata.modelSelection = 'explicit'
    replyA.parts = [{ type: 'text', text: 'answer a' }]
    const replyB = uiMsg('a2', 'assistant', 'u1', false, 'success')
    replyB.metadata.modelId = 'provider::model-b'
    replyB.parts = [{ type: 'text', text: 'answer b' }]
    streamOpen.mockResolvedValueOnce({ mode: 'started', reservedMessages: [] })
    const { result, rerender, regenerate } = renderActions([
      uiMsg('u1', 'user', 'vroot'),
      replyA,
      ...(hasSibling ? [replyB] : [])
    ])
    rerender({ composerModelId: 'provider::model-c' })

    await result.current.actions.regenerate('a1')

    expect(regenerate).not.toHaveBeenCalled()
    expect(streamOpen).toHaveBeenCalledWith({
      trigger: 'regenerate-message',
      topicId: 't1',
      parentAnchorId: 'u1',
      appendToLiveGroupMessageId: 'a1',
      mentionedModelIds: ['provider::model-c']
    })
  })

  it('still retries a failed multi-model group reply in place with its original model', async () => {
    const failedReplyA = uiMsg('a1', 'assistant', 'u1', false, 'error')
    failedReplyA.metadata.modelId = 'provider::model-a'
    failedReplyA.metadata.modelSelection = 'explicit'
    failedReplyA.parts = [{ type: 'data-error', data: { message: 'failed' } }]
    const replyB = uiMsg('a2', 'assistant', 'u1', false, 'success')
    replyB.metadata.modelId = 'provider::model-b'
    replyB.parts = [{ type: 'text', text: 'answer b' }]
    streamOpen.mockResolvedValueOnce({ mode: 'started', reservedMessages: [] })
    const { actions, regenerate } = renderActions([uiMsg('u1', 'user', 'vroot'), failedReplyA, replyB])

    await actions.regenerate('a1')

    expect(regenerate).not.toHaveBeenCalled()
    expect(streamOpen).toHaveBeenCalledWith({
      trigger: 'regenerate-message',
      topicId: 't1',
      parentAnchorId: 'u1',
      retryMessageId: 'a1',
      mentionedModelIds: ['provider::model-a']
    })
  })

  it('inherits the active assistant turn options when resending its user message', async () => {
    streamOpen.mockReset()
    streamOpen.mockResolvedValueOnce({ mode: 'started', reservedMessages: [] })
    const assistantMessage = uiMsg('a1', 'assistant', 'u1')
    assistantMessage.metadata.isActiveBranch = true
    assistantMessage.metadata.turnOptions = { reasoningEffort: 'minimal', serviceTier: 'standard', fastMode: false }
    const { actions } = renderActions([uiMsg('u1', 'user', 'vroot'), assistantMessage])

    await actions.resend('u1')

    expect(streamOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        parentAnchorId: 'u1',
        reasoningEffort: 'minimal',
        serviceTier: 'standard',
        fastMode: false
      })
    )
    expect(streamOpen.mock.calls[0][0]).not.toHaveProperty('mentionedModelIds')
  })
})

describe('useChatWriteActions — fork and resend', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    streamOpen.mockReset()
  })

  it('exposes the live direct-reply model ids for a user message', () => {
    const user = uiMsg('u1', 'user', 'vroot')
    const firstAssistant = uiMsg('a1', 'assistant', 'u1')
    firstAssistant.metadata.modelId = 'provider::model-a'
    const secondAssistant = uiMsg('a2', 'assistant', 'u1')
    secondAssistant.metadata.modelId = 'provider::model-b'
    const { result, rerender } = renderActions([user, firstAssistant, secondAssistant])

    expect(new Set(result.current.actions.getDirectAssistantModelIds!('u1'))).toEqual(
      new Set(['provider::model-a', 'provider::model-b'])
    )
    expect(result.current.actions.getDirectAssistantModelIds!('no-replies')).toEqual([])

    rerender({ composerModelId: undefined, messages: [user, firstAssistant], activeId: 'a1' })
    expect(result.current.actions.getDirectAssistantModelIds!('u1')).toEqual(['provider::model-a'])

    rerender({ composerModelId: undefined, messages: [user, firstAssistant, secondAssistant], activeId: 'a2' })
    expect(new Set(result.current.actions.getDirectAssistantModelIds!('u1'))).toEqual(
      new Set(['provider::model-a', 'provider::model-b'])
    )
  })

  function createForkedUser() {
    return {
      id: 'forked-user',
      parentId: 'vroot',
      siblingsGroupId: 1,
      status: 'success',
      createdAt: '2026-01-01T00:00:00.000Z'
    }
  }

  it('opens a stream after a successful edit-and-resend', async () => {
    const cache = makeCache()
    vi.mocked(cache.createSiblingTrigger).mockResolvedValueOnce(createForkedUser() as never)
    streamOpen.mockResolvedValueOnce({ mode: 'started', reservedMessages: [] })
    const { actions } = renderActions([uiMsg('u1', 'user', 'vroot')], cache)

    await actions.forkAndResend('u1', [{ type: 'text', text: 'edited' }] as any, {
      reasoningEffort: 'high',
      serviceTier: 'flex',
      fastMode: true
    })

    expect(streamOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: 'regenerate-message',
        topicId: 't1',
        parentAnchorId: 'forked-user',
        reasoningEffort: 'high',
        serviceTier: 'flex',
        fastMode: true
      })
    )
  })

  it('inherits the source turn options when a historical multi-model user message is edited', async () => {
    const cache = makeCache()
    vi.mocked(cache.createSiblingTrigger).mockResolvedValueOnce(createForkedUser() as never)
    streamOpen.mockResolvedValueOnce({ mode: 'started', reservedMessages: [] })
    const firstAssistant = uiMsg('a1', 'assistant', 'u1')
    firstAssistant.metadata.modelId = 'provider::model-a'
    firstAssistant.metadata.turnOptions = {
      modelPrompts: [
        { modelId: 'provider::model-a' as any, systemPrompt: 'Prompt A' },
        { modelId: 'provider::model-b' as any, systemPrompt: 'Prompt B' }
      ],
      reasoningEffort: 'high',
      serviceTier: 'flex',
      fastMode: true
    }
    const secondAssistant = uiMsg('a2', 'assistant', 'u1')
    secondAssistant.metadata.modelId = 'provider::model-b'
    secondAssistant.metadata.turnOptions = {
      modelPrompts: [
        { modelId: 'provider::model-a' as any, systemPrompt: 'Prompt A' },
        { modelId: 'provider::model-b' as any, systemPrompt: 'Prompt B' }
      ],
      reasoningEffort: 'high',
      serviceTier: 'flex',
      fastMode: true
    }
    const { actions } = renderActions([uiMsg('u1', 'user', 'vroot'), firstAssistant, secondAssistant], cache)

    await actions.forkAndResend('u1', [{ type: 'text', text: 'edited' }] as any)

    expect(streamOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        mentionedModelIds: ['provider::model-a', 'provider::model-b'],
        modelPrompts: [
          { modelId: 'provider::model-a', systemPrompt: 'Prompt A' },
          { modelId: 'provider::model-b', systemPrompt: 'Prompt B' }
        ],
        reasoningEffort: 'high',
        serviceTier: 'flex',
        fastMode: true
      })
    )
  })

  it('recovers the full comparison map when the active reply was regenerated for one model', async () => {
    const cache = makeCache()
    vi.mocked(cache.createSiblingTrigger).mockResolvedValueOnce(createForkedUser() as never)
    streamOpen.mockResolvedValueOnce({ mode: 'started', reservedMessages: [] })
    // Regenerating only A narrowed the active reply's stored map to A alone.
    const regeneratedA = uiMsg('a1', 'assistant', 'u1')
    regeneratedA.metadata.modelId = 'provider::model-a'
    regeneratedA.metadata.isActiveBranch = true
    regeneratedA.metadata.turnOptions = {
      modelPrompts: [{ modelId: 'provider::model-a' as any, systemPrompt: 'Prompt A edited' }]
    }
    const originalB = uiMsg('a2', 'assistant', 'u1')
    originalB.metadata.modelId = 'provider::model-b'
    originalB.metadata.turnOptions = {
      modelPrompts: [
        { modelId: 'provider::model-a' as any, systemPrompt: 'Prompt A' },
        { modelId: 'provider::model-b' as any, systemPrompt: 'Prompt B' }
      ]
    }
    const { actions } = renderActions([uiMsg('u1', 'user', 'vroot'), regeneratedA, originalB], cache)

    await actions.forkAndResend('u1', [{ type: 'text', text: 'edited' }] as any)

    expect(streamOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        mentionedModelIds: ['provider::model-a', 'provider::model-b'],
        modelPrompts: [
          { modelId: 'provider::model-a', systemPrompt: 'Prompt A edited' },
          { modelId: 'provider::model-b', systemPrompt: 'Prompt B' }
        ]
      })
    )
  })

  // Catches a single inherited model overriding the linked assistant default.
  it('omits the single direct model when the topic has an assistant', async () => {
    const cache = makeCache()
    vi.mocked(cache.createSiblingTrigger).mockResolvedValueOnce(createForkedUser() as never)
    streamOpen.mockResolvedValueOnce({ mode: 'started', reservedMessages: [] })
    const assistantMessage = uiMsg('a1', 'assistant', 'u1')
    assistantMessage.metadata.modelId = 'provider::model-a'
    const { actions } = renderActions(
      [uiMsg('u1', 'user', 'vroot'), assistantMessage],
      cache,
      undefined,
      false,
      undefined,
      { id: 't1', assistantId: 'assistant-1' } as Topic
    )

    await actions.forkAndResend('u1', [{ type: 'text', text: 'edited' }] as any)

    expect(streamOpen).toHaveBeenCalledOnce()
    expect(streamOpen.mock.calls[0][0]).not.toHaveProperty('mentionedModelIds')
  })

  // Catches losing the single direct model when no assistant can provide a default.
  it('includes the single direct model when the topic has no assistant', async () => {
    const cache = makeCache()
    vi.mocked(cache.createSiblingTrigger).mockResolvedValueOnce(createForkedUser() as never)
    streamOpen.mockResolvedValueOnce({ mode: 'started', reservedMessages: [] })
    const assistantMessage = uiMsg('a1', 'assistant', 'u1')
    assistantMessage.metadata.modelId = 'provider::model-a'
    const { actions } = renderActions([uiMsg('u1', 'user', 'vroot'), assistantMessage], cache)

    await actions.forkAndResend('u1', [{ type: 'text', text: 'edited' }] as any)

    expect(streamOpen).toHaveBeenCalledWith(expect.objectContaining({ mentionedModelIds: ['provider::model-a'] }))
  })

  it('rejects edit-and-resend when stream open is blocked', async () => {
    const cache = makeCache()
    vi.mocked(cache.createSiblingTrigger).mockResolvedValueOnce(createForkedUser() as never)
    streamOpen.mockResolvedValueOnce({ mode: 'blocked', message: 'blocked' })
    const { actions } = renderActions([uiMsg('u1', 'user', 'vroot')], cache)

    await expect(actions.forkAndResend('u1', [{ type: 'text', text: 'edited' }] as any)).rejects.toThrow('blocked')
  })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

describe.each([
  { handler: 'resend', firstSeeds: 0 },
  { handler: 'forkAndResend', firstSeeds: 1 }
] as const)('useChatWriteActions — $handler bottom-follow acceptance', ({ handler, firstSeeds }) => {
  beforeEach(() => {
    vi.clearAllMocks()
    streamOpen.mockReset()
  })

  function setup() {
    const cache = makeCache()
    vi.mocked(cache.createSiblingTrigger).mockResolvedValueOnce({
      id: 'forked-user',
      parentId: 'vroot',
      siblingsGroupId: 1,
      status: 'success',
      createdAt: '2026-01-01T00:00:00.000Z'
    } as never)
    const harness = renderActions([uiMsg('u1', 'user', 'vroot')], cache)
    const invoke = () =>
      handler === 'resend'
        ? harness.actions.resend('u1')
        : harness.actions.forkAndResend('u1', [{ type: 'text', text: 'edited' }])
    return { ...harness, invoke }
  }

  it.each([
    { mode: 'started', reservations: 'nonempty' },
    { mode: 'started', reservations: 'empty' },
    { mode: 'started', reservations: 'absent' },
    { mode: 'injected', reservations: 'nonempty' },
    { mode: 'injected', reservations: 'empty' },
    { mode: 'injected', reservations: 'absent' }
  ] as const)(
    'hands off once after $mode open and final seed resolve with $reservations reservations',
    async ({ mode, reservations }) => {
      const { invoke, seedReservedMessages, scrollToBottom } = setup()
      const reservedMessages = reservations === 'nonempty' ? [uiMsg('a2', 'assistant', 'u1', false, 'pending')] : []
      const ack = {
        mode,
        ...(reservations !== 'absent' && { reservedMessages }),
        activeExecutions: [{ executionId: 'provider::model-a', attemptId: 2, anchorMessageId: 'a2' }],
        preserveActiveNode: true
      }
      const open = deferred<typeof ack>()
      const finalSeed = deferred<void>()
      streamOpen.mockImplementationOnce(() => open.promise)
      if (firstSeeds) seedReservedMessages.mockResolvedValueOnce()
      seedReservedMessages.mockImplementationOnce(() => finalSeed.promise)

      const request = invoke()
      await vi.waitFor(() => expect(streamOpen).toHaveBeenCalledOnce())
      expect(seedReservedMessages).toHaveBeenCalledTimes(firstSeeds)
      expect(scrollToBottom).not.toHaveBeenCalled()

      open.resolve(ack)
      await vi.waitFor(() => expect(seedReservedMessages).toHaveBeenCalledTimes(firstSeeds + 1))
      expect(seedReservedMessages).toHaveBeenLastCalledWith(reservedMessages, {
        activeExecutions: ack.activeExecutions,
        preserveActiveNode: true
      })
      expect(scrollToBottom).not.toHaveBeenCalled()

      finalSeed.resolve()
      await request
      expect(scrollToBottom).toHaveBeenCalledExactlyOnceWith()
    }
  )

  it('rejects a blocked open without final seeding or handing off', async () => {
    const { invoke, seedReservedMessages, scrollToBottom } = setup()
    const open = deferred<{ mode: 'blocked'; message: string }>()
    streamOpen.mockImplementationOnce(() => open.promise)
    const request = invoke()
    const rejection = expect(request).rejects.toThrow('blocked')
    await vi.waitFor(() => expect(streamOpen).toHaveBeenCalledOnce())
    expect(scrollToBottom).not.toHaveBeenCalled()

    open.resolve({ mode: 'blocked', message: 'blocked' })
    await rejection
    expect(seedReservedMessages).toHaveBeenCalledTimes(firstSeeds)
    expect(scrollToBottom).not.toHaveBeenCalled()
  })

  it('propagates an open rejection without handing off', async () => {
    const { invoke, seedReservedMessages, scrollToBottom } = setup()
    const error = new Error('open failed')
    const open = deferred<never>()
    streamOpen.mockImplementationOnce(() => open.promise)
    const request = invoke()
    const rejection = expect(request).rejects.toBe(error)
    await vi.waitFor(() => expect(streamOpen).toHaveBeenCalledOnce())
    expect(scrollToBottom).not.toHaveBeenCalled()

    open.reject(error)
    await rejection
    expect(seedReservedMessages).toHaveBeenCalledTimes(firstSeeds)
    expect(scrollToBottom).not.toHaveBeenCalled()
  })

  it('propagates a final seed rejection without handing off after acceptance', async () => {
    const { invoke, seedReservedMessages, scrollToBottom } = setup()
    const error = new Error('seed failed')
    const finalSeed = deferred<void>()
    streamOpen.mockResolvedValueOnce({ mode: 'started', reservedMessages: [] })
    if (firstSeeds) seedReservedMessages.mockResolvedValueOnce()
    seedReservedMessages.mockImplementationOnce(() => finalSeed.promise)
    const request = invoke()
    const rejection = expect(request).rejects.toBe(error)
    await vi.waitFor(() => expect(seedReservedMessages).toHaveBeenCalledTimes(firstSeeds + 1))
    expect(scrollToBottom).not.toHaveBeenCalled()

    finalSeed.reject(error)
    await rejection
    expect(scrollToBottom).not.toHaveBeenCalled()
  })
})

describe('useChatWriteActions — forkAndResend disabled-provider rollback', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('rolls back the orphaned sibling and restores activeNodeId when ai.stream.open rejects with PROVIDER_DISABLED', async () => {
    const cache = makeCache()
    vi.mocked(cache.createSiblingTrigger).mockResolvedValueOnce({
      id: 'forked-user',
      parentId: 'vroot',
      siblingsGroupId: 1,
      status: 'success',
      createdAt: '2026-01-01T00:00:00.000Z'
    } as never)
    const harness = renderActions([uiMsg('u1', 'user', 'vroot'), uiMsg('a1', 'assistant', 'u1')], cache, 'a1')
    const error = new IpcError(aiErrorCodes.AI_STREAM_ADMISSION_REJECTED, 'Provider disabled', {
      reason: aiStreamAdmissionReasons.PROVIDER_DISABLED
    })
    streamOpen.mockRejectedValueOnce(error)

    await expect(harness.actions.forkAndResend('u1', [{ type: 'text', text: 'edited' }])).rejects.toBe(error)

    expect(cache.deleteMessageTrigger).toHaveBeenCalledWith({ params: { id: 'forked-user' } })
    expect(cache.setActiveNodeTrigger).toHaveBeenCalledWith({ params: { id: 't1' }, body: { nodeId: 'a1' } })
    const setActiveNodeBody = vi.mocked(cache.setActiveNodeTrigger).mock.calls[0]?.[0]?.body
    expect(SetActiveNodeSchema.parse(setActiveNodeBody)).toEqual({ nodeId: 'a1' })
  })
})
