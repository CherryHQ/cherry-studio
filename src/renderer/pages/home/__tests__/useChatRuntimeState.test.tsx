import { act, render } from '@testing-library/react'
import { Activity, useMemo } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { AutoReadService } from '@renderer/services/voice/AutoReadService'
import type { ExecutionFinishEvent, ExecutionContentUpdate } from '@renderer/types/message'
import type { Topic } from '@renderer/types/topic'
import type { ActiveExecution } from '@shared/ai/transport'
import type { CherryUIMessage } from '@shared/data/types/message'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

const mocks = vi.hoisted(() => ({
  turnControllerConfig: null as any,
  onBranchLiveStateChange: vi.fn(),
  refresh: vi.fn(async () => {}),
  seedMessagesCache: vi.fn(async () => undefined),
  rollbackBranch: vi.fn(),
  activeExecutions: [] as ActiveExecution[],
  overlayExecutions: [] as ActiveExecution[],
  liveAssistants: [] as CherryUIMessage[],
  overlayOnUpdate: null as ((executionId: string, event: ExecutionContentUpdate) => void) | null,
  autoReadUpdate: vi.fn(),
  overlayOnFinish: null as ((executionId: string, event: ExecutionFinishEvent) => void) | null,
  sendTurn: vi.fn(),
  autoReadConsume: vi.fn(async () => ({ status: 'started' })),
  scrollToBottomOnSend: true,
  autoReadEnabled: true,
  toastWarning: vi.fn(),
  openSettingsTab: vi.fn(),
  chatHistoryOnError: null as ((error: Error) => void) | null
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@renderer/services/toast', () => ({
  toast: {
    warning: mocks.toastWarning,
    errorFromException: vi.fn(),
    closeToast: vi.fn()
  }
}))

vi.mock('@renderer/services/mainWindowNavigation', () => ({
  openSettingsTab: mocks.openSettingsTab
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      warn: vi.fn(),
      error: vi.fn()
    })
  }
}))

vi.mock('@data/hooks/useDataApi', () => ({
  useInvalidateCache: () => vi.fn()
}))

vi.mock('@renderer/data/hooks/usePreference', () => ({
  usePreference: (key: string) => {
    const values: Record<string, boolean> = {
      'feature.voice.auto_read.enabled': mocks.autoReadEnabled,
      'chat.message.scroll_to_bottom_on_send': mocks.scrollToBottomOnSend
    }
    return [values[key], vi.fn()]
  }
}))

vi.mock('@renderer/services/voice', () => ({
  autoReadService: {
    update: mocks.autoReadUpdate,
    consume: mocks.autoReadConsume
  }
}))

// The live-state builder is the guard's observable output surface: the test
// asserts on the topic/message ids it forwards to onBranchLiveStateChange.
vi.mock('@renderer/components/chat/flow/topicMessageFlowLiveTree', () => ({
  buildTopicMessageFlowLiveState: ({
    topicId,
    messages,
    activeNodeId
  }: {
    topicId: string
    messages: CherryUIMessage[]
    activeNodeId: string | null
  }) => ({
    topicId,
    activeNodeId,
    messageIds: messages.map((message) => message.id),
    messages
  })
}))

vi.mock('@renderer/components/chat/messages/utils/dispatchLocateMessage', () => ({
  dispatchLocateMessage: vi.fn()
}))

vi.mock('@renderer/components/composer/useToolApprovalComposerOverrides', () => ({
  useToolApprovalComposerOverrides: () => []
}))

vi.mock('@renderer/hooks/useChatWithHistory', () => ({
  useChatWithHistory: (_topicId: string, _refresh: unknown, onError?: (error: Error) => void) => {
    mocks.chatHistoryOnError = onError ?? null
    return {
      regenerate: vi.fn(),
      stop: vi.fn(),
      activeExecutions: mocks.activeExecutions
    }
  }
}))

vi.mock('@renderer/hooks/useConversationTurnController', () => ({
  useConversationTurnController: (config: unknown) => {
    mocks.turnControllerConfig = config
    return { send: mocks.sendTurn, phase: 'idle' }
  }
}))

vi.mock('@renderer/hooks/useHistoryReplies', () => ({
  useHistoryReplies: (_view: unknown, expected: ActiveExecution[]) => {
    mocks.overlayExecutions = expected
    return mocks.liveAssistants
  }
}))
vi.mock('@renderer/hooks/useTopicSpeech', () => ({
  useTopicSpeech: (_topicId: string, _expected: unknown, enabled: boolean, cb: typeof mocks.overlayOnUpdate) => {
    mocks.overlayOnUpdate = enabled ? cb : null
  }
}))
vi.mock('@renderer/hooks/useTopicCompletion', () => ({
  useTopicCompletion: (_topicId: string, _expected: unknown, cb: typeof mocks.overlayOnFinish) => {
    mocks.overlayOnFinish = cb
  }
}))

vi.mock('../hooks/useToolApprovalBridge', () => ({
  useToolApprovalBridge: () => vi.fn()
}))

vi.mock('@renderer/hooks/useTopicStreamStatus', () => ({
  useTopicStreamStatus: () => ({ isPending: false }),
  useTopicAwaitingApproval: () => false
}))

vi.mock('../hooks/useChatWriteActions', () => ({
  useChatWriteActions: () => ({ actions: {} })
}))

vi.mock('../hooks/useTopicMessagesCache', () => ({
  useTopicMessagesCache: () => ({
    seedReservedMessages: mocks.seedMessagesCache,
    rollbackBranch: mocks.rollbackBranch
  })
}))

import { useChatRuntimeState } from '../useChatRuntimeState'

let latestRuntime: ReturnType<typeof useChatRuntimeState> | null = null

function makeTopic(id: string): Topic {
  return {
    id,
    assistantId: 'assistant-1',
    name: 'Topic',
    lastActivityAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messages: [],
    pinned: false,
    isNameManuallyEdited: false
  }
}

const reservedMessage = {
  id: 'reserved-1',
  role: 'assistant',
  parts: [],
  metadata: { status: 'pending', modelId: 'provider::model' }
} as unknown as CherryUIMessage

function RuntimeHost({
  topicId,
  activeNodeId = null,
  messages = []
}: {
  topicId: string
  activeNodeId?: string | null
  messages?: CherryUIMessage[]
}) {
  const topic = useMemo(() => makeTopic(topicId), [topicId])
  latestRuntime = useChatRuntimeState({
    topic,
    isHistoryLoading: false,
    displayIndex: (id) => {
      const index = messages.findIndex((item) => item.id === id)
      return index < 0 ? undefined : index
    },
    uiMessages: messages,
    refresh: mocks.refresh,
    replyHistory: {
      layout: {},
      lookup: () => ({ kind: 'unknown' }),
      refreshRow: async () => 'pending'
    },
    activeNodeId,
    messagesCacheMutate: vi.fn(),
    onBranchLiveStateChange: mocks.onBranchLiveStateChange
  })
  return null
}

// <Activity> harness: tab switches hide/show the chat UI without unmounting
// it, so hooks keep their state but effects are destroyed and re-created.
function ActivityHarness({ topicId, mode }: { topicId: string; mode: 'visible' | 'hidden' }) {
  return (
    <Activity mode={mode}>
      <RuntimeHost topicId={topicId} />
    </Activity>
  )
}

describe('useChatRuntimeState', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.turnControllerConfig = null
    mocks.refresh.mockResolvedValue(undefined)
    mocks.seedMessagesCache.mockResolvedValue(undefined)
    mocks.activeExecutions = []
    mocks.overlayExecutions = []
    mocks.liveAssistants = []
    mocks.overlayOnFinish = null
    mocks.sendTurn.mockReset()
    mocks.sendTurn.mockResolvedValue(true)
    mocks.autoReadUpdate.mockReset()
    mocks.autoReadConsume.mockClear()
    mocks.autoReadEnabled = true
    mocks.scrollToBottomOnSend = true
    latestRuntime = null
  })

  it('reads eligible live text before completion through the incremental coordinator', async () => {
    mocks.autoReadEnabled = true
    const spoken: string[] = []
    const coordinator = new AutoReadService({
      supportsStreaming: async () => true,
      playback: {
        start: async (input) => {
          spoken.push(input.text)
          return { status: 'started' }
        },
        stopAutoRead: async () => true
      }
    })
    mocks.autoReadUpdate.mockImplementation((input) => coordinator.update(input))
    render(<RuntimeHost topicId="topic-1" activeNodeId="active-assistant" />)
    await act(async () => {
      mocks.overlayOnUpdate?.('provider::model', {
        type: 'snapshot',
        attemptId: 7,
        message: {
          id: 'active-assistant',
          role: 'assistant',
          parts: [
            { type: 'reasoning', text: 'Private.' },
            { type: 'text', text: 'Live answer. ' }
          ]
        }
      })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(spoken).toEqual(['Live answer.'])
    coordinator.cancelScope('topic-1')
  })

  it.each([true, false])('gates scrolling after a successful send with preference %s', async (enabled) => {
    mocks.scrollToBottomOnSend = enabled
    mocks.autoReadEnabled = !enabled
    const requestAnimationFrame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0)
      return 1
    })
    let finishSend!: (sent: boolean) => void
    mocks.sendTurn.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        finishSend = resolve
      })
    )
    const scrollToBottom = vi.fn()
    render(<RuntimeHost topicId="topic-1" />)
    latestRuntime?.bindMessageListRuntime({
      copyTopicImage: vi.fn(),
      exportTopicImage: vi.fn(),
      locateMessage: vi.fn(),
      scrollToBottom
    })

    const pending = latestRuntime!.sendMessage('follow this response')
    expect(scrollToBottom).not.toHaveBeenCalled()
    await act(async () => {
      finishSend(true)
      expect(await pending).toBe(true)
    })
    expect(scrollToBottom).toHaveBeenCalledTimes(enabled ? 1 : 0)
    requestAnimationFrame.mockRestore()
  })

  it.each([true, false])('does not scroll for an unsuccessful or throwing send with preference %s', async (enabled) => {
    mocks.scrollToBottomOnSend = enabled
    const requestAnimationFrame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0)
      return 1
    })
    const scrollToBottom = vi.fn()
    render(<RuntimeHost topicId="topic-1" />)
    latestRuntime?.bindMessageListRuntime({
      copyTopicImage: vi.fn(),
      exportTopicImage: vi.fn(),
      locateMessage: vi.fn(),
      scrollToBottom
    })
    mocks.sendTurn.mockResolvedValueOnce(false)
    await act(async () => {
      expect(await latestRuntime!.sendMessage('keep this draft')).toBe(false)
    })
    const error = new Error('send failed')
    mocks.sendTurn.mockRejectedValueOnce(error)
    await act(async () => {
      await expect(latestRuntime!.sendMessage('keep this draft')).rejects.toThrow(error)
    })
    expect(scrollToBottom).not.toHaveBeenCalled()
    requestAnimationFrame.mockRestore()
  })

  it('uses the updated scroll preference on the next send', async () => {
    mocks.scrollToBottomOnSend = false
    const requestAnimationFrame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0)
      return 1
    })
    const scrollToBottom = vi.fn()
    const view = render(<RuntimeHost topicId="topic-1" />)
    latestRuntime?.bindMessageListRuntime({
      copyTopicImage: vi.fn(),
      exportTopicImage: vi.fn(),
      locateMessage: vi.fn(),
      scrollToBottom
    })
    await act(async () => {
      expect(await latestRuntime!.sendMessage('first')).toBe(true)
    })
    expect(scrollToBottom).not.toHaveBeenCalled()
    mocks.scrollToBottomOnSend = true
    view.rerender(<RuntimeHost topicId="topic-1" />)
    await act(async () => {
      expect(await latestRuntime!.sendMessage('second')).toBe(true)
    })
    expect(scrollToBottom).toHaveBeenCalledOnce()
    requestAnimationFrame.mockRestore()
  })

  it('does not infer auto-read from hydrated or rerendered message history', () => {
    const completed = {
      id: 'persisted-assistant',
      role: 'assistant',
      parts: [{ type: 'text', text: 'already completed' }]
    } as CherryUIMessage
    const view = render(<RuntimeHost topicId="topic-1" activeNodeId="persisted-assistant" messages={[completed]} />)

    view.rerender(<RuntimeHost topicId="topic-1" activeNodeId="persisted-assistant" messages={[completed]} />)

    expect(mocks.autoReadConsume).not.toHaveBeenCalled()
  })

  it('keeps branch-live state across an <Activity> hide/show and clears it when the topic changes', async () => {
    const view = render(<ActivityHarness mode="visible" topicId="topic-1" />)

    // Seed a reserved branch message the way a turn does, through the history
    // adapter handed to the turn controller.
    await act(async () => {
      await mocks.turnControllerConfig.onAccepted({ mode: 'started', reservedMessages: [reservedMessage] })
    })
    expect(mocks.onBranchLiveStateChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ topicId: 'topic-1', messageIds: ['reserved-1'] })
    )

    // Same topic hidden→visible: effects re-run with an unchanged topic id, and
    // the branch-live surface must survive instead of collapsing to null.
    view.rerender(<ActivityHarness mode="hidden" topicId="topic-1" />)
    view.rerender(<ActivityHarness mode="visible" topicId="topic-1" />)
    expect(mocks.onBranchLiveStateChange).not.toHaveBeenCalledWith(null)
    expect(mocks.onBranchLiveStateChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ topicId: 'topic-1', messageIds: ['reserved-1'] })
    )

    // Actual topic change: the stale branch-live state must be dropped.
    view.rerender(<ActivityHarness mode="visible" topicId="topic-2" />)
    expect(mocks.onBranchLiveStateChange).toHaveBeenLastCalledWith(null)
  })

  it('preserves the cached active node when Main marks a live-group append as non-activating', async () => {
    render(<RuntimeHost topicId="topic-1" activeNodeId="selected-branch" />)

    await act(async () => {
      await mocks.turnControllerConfig.onAccepted({
        mode: 'started',
        reservedMessages: [reservedMessage],
        preserveActiveNode: true
      })
    })

    expect(mocks.onBranchLiveStateChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ activeNodeId: 'selected-branch' })
    )
  })

  it('optimistically activates an ordinary reserved turn before the topic cache catches up', async () => {
    render(<RuntimeHost topicId="topic-1" activeNodeId="selected-branch" />)

    await act(async () => {
      await mocks.turnControllerConfig.onAccepted({ mode: 'started', reservedMessages: [reservedMessage] })
    })

    expect(mocks.onBranchLiveStateChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ activeNodeId: 'reserved-1' })
    )
  })

  it('projects branch flow with optimistic < persisted < live message authority', async () => {
    const message = (id: string, text: string) =>
      ({ id, role: 'assistant', parts: [{ type: 'text', text }] }) as CherryUIMessage
    mocks.activeExecutions = [{ executionId: 'provider::model', attemptId: 1, anchorMessageId: 'persisted-wins' }]
    mocks.liveAssistants = [message('live-wins', 'live')]

    render(
      <RuntimeHost
        topicId="topic-1"
        messages={[message('persisted-wins', 'persisted'), message('live-wins', 'persisted')]}
      />
    )

    await act(async () => {
      await mocks.turnControllerConfig.onAccepted({
        mode: 'started',
        reservedMessages: [message('persisted-wins', 'optimistic'), message('live-wins', 'optimistic')]
      })
    })

    const projected = mocks.onBranchLiveStateChange.mock.calls.at(-1)?.[0].messages as CherryUIMessage[]
    expect(projected.find((item) => item.id === 'persisted-wins')?.parts).toEqual([{ type: 'text', text: 'persisted' }])
    expect(projected.find((item) => item.id === 'live-wins')?.parts).toEqual([{ type: 'text', text: 'live' }])
  })

  it('lets the newer Main attempt replace a stale optimistic attempt for the same model and anchor', async () => {
    const staleAttempt: ActiveExecution = {
      executionId: 'provider::model',
      anchorMessageId: 'reserved-1',
      attemptId: 1
    }
    mocks.activeExecutions = [staleAttempt]
    const view = render(<RuntimeHost topicId="topic-1" />)

    await act(async () => {
      await mocks.turnControllerConfig.onAccepted({
        mode: 'started',
        reservedMessages: [reservedMessage],
        activeExecutions: [staleAttempt]
      })
    })

    mocks.activeExecutions = [
      {
        executionId: 'provider::model',
        anchorMessageId: 'reserved-1',
        attemptId: 2,
        seedFromEmpty: true
      }
    ]
    view.rerender(<RuntimeHost topicId="topic-1" />)

    expect(mocks.overlayExecutions).toEqual([expect.objectContaining({ attemptId: 2, seedFromEmpty: true })])
  })

  it('does not restore a completed old attempt after its newer replacement settles', async () => {
    const staleAttempt: ActiveExecution = {
      executionId: 'provider::model',
      anchorMessageId: 'reserved-1',
      attemptId: 1
    }
    const view = render(<RuntimeHost topicId="topic-1" />)

    await act(async () => {
      await mocks.turnControllerConfig.onAccepted({
        mode: 'started',
        reservedMessages: [reservedMessage],
        activeExecutions: [staleAttempt]
      })
    })

    mocks.activeExecutions = [
      {
        executionId: 'provider::model',
        anchorMessageId: 'reserved-1',
        attemptId: 2
      }
    ]
    view.rerender(<RuntimeHost topicId="topic-1" />)

    const completedMessage = {
      ...reservedMessage,
      parts: [{ type: 'text', text: 'old attempt completed' }]
    } as CherryUIMessage
    await act(async () => {
      mocks.overlayOnFinish?.('provider::model', {
        attemptId: 1,
        message: completedMessage,
        isAbort: false,
        isError: false
      })
      await Promise.resolve()
      await Promise.resolve()
    })

    mocks.activeExecutions = []
    view.rerender(<RuntimeHost topicId="topic-1" />)

    expect(mocks.overlayExecutions).toEqual([])
  })

  it('forwards only the branch that is active at the real finish event to auto-read', async () => {
    const activeMessage = {
      id: 'active-assistant',
      role: 'assistant',
      parts: [{ type: 'text', text: 'active answer' }]
    } as CherryUIMessage
    const inactiveMessage = {
      id: 'inactive-assistant',
      role: 'assistant',
      parts: [{ type: 'text', text: 'inactive answer' }]
    } as CherryUIMessage
    render(<RuntimeHost topicId="topic-1" activeNodeId="active-assistant" />)

    await act(async () => {
      mocks.overlayOnFinish?.('provider::active', {
        attemptId: 11,
        message: activeMessage,
        isAbort: false,
        isError: false
      })
      mocks.overlayOnFinish?.('provider::inactive', {
        attemptId: 12,
        message: inactiveMessage,
        isAbort: false,
        isError: false
      })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mocks.autoReadConsume).toHaveBeenNthCalledWith(1, {
      enabled: true,
      message: activeMessage,
      attemptId: 11,
      isAbort: false,
      isError: false,
      eligible: true
    })
    expect(mocks.autoReadConsume).toHaveBeenNthCalledWith(2, {
      enabled: true,
      message: inactiveMessage,
      attemptId: 12,
      isAbort: false,
      isError: false,
      eligible: false
    })
  })

  it('shows provider_disabled warning with provider settings action when send is rejected for a disabled provider', () => {
    render(<RuntimeHost topicId="topic-1" />)
    const error = new IpcError(aiErrorCodes.AI_STREAM_ADMISSION_REJECTED, 'PROVIDER_DISABLED', {
      reason: 'PROVIDER_DISABLED'
    })

    mocks.turnControllerConfig.onError(error, {
      text: 'preserved draft',
      options: { mentionedModels: ['cherryin::deepseek/deepseek-v4-flash'] }
    })

    expect(mocks.toastWarning).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'error.provider_disabled',
        description: 'deepseek/deepseek-v4-flash',
        action: expect.objectContaining({ label: 'toast.error.configure' })
      })
    )
    mocks.toastWarning.mock.lastCall![0].action.onClick()
    expect(mocks.openSettingsTab).toHaveBeenCalledWith('/settings/provider?id=cherryin')
  })

  it('links directly to the rejected disabled provider in multi-model submissions', () => {
    render(<RuntimeHost topicId="topic-1" />)
    const error = new IpcError(aiErrorCodes.AI_STREAM_ADMISSION_REJECTED, 'PROVIDER_DISABLED', {
      reason: 'PROVIDER_DISABLED',
      providerId: 'anthropic',
      modelId: 'anthropic::claude-sonnet-4'
    })

    mocks.turnControllerConfig.onError(error, {
      text: 'multi-model draft',
      options: { mentionedModels: ['openai::gpt-4o', 'anthropic::claude-sonnet-4'] }
    })

    expect(mocks.toastWarning).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'error.provider_disabled',
        description: 'claude-sonnet-4',
        action: expect.objectContaining({ label: 'toast.error.configure' })
      })
    )
    mocks.toastWarning.mock.lastCall![0].action.onClick()
    expect(mocks.openSettingsTab).toHaveBeenCalledWith('/settings/provider?id=anthropic')
  })

  it('surfaces provider_disabled warning when user-message regenerate stream dispatch is rejected', () => {
    render(<RuntimeHost topicId="topic-1" />)
    const error = new IpcError(aiErrorCodes.AI_STREAM_ADMISSION_REJECTED, 'PROVIDER_DISABLED', {
      reason: 'PROVIDER_DISABLED',
      providerId: 'cherryin',
      modelId: 'cherryin::deepseek/deepseek-v4-flash'
    })

    expect(mocks.chatHistoryOnError).toBeTypeOf('function')
    mocks.chatHistoryOnError!(error)

    expect(mocks.toastWarning).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'error.provider_disabled',
        description: 'deepseek/deepseek-v4-flash',
        action: expect.objectContaining({ label: 'toast.error.configure' })
      })
    )
    mocks.toastWarning.mock.lastCall![0].action.onClick()
    expect(mocks.openSettingsTab).toHaveBeenCalledWith('/settings/provider?id=cherryin')
  })
})
