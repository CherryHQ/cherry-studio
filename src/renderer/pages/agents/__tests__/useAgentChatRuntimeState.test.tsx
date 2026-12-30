import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { act, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { Activity } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getToastUtilities, ToastViewport } from '@cherrystudio/ui/components/primitives/toast'
import {
  readAskUserQuestionDraftCache,
  writeAskUserQuestionDraftCache
} from '@renderer/components/composer/variants/askUserQuestionDraftCache'
import { cacheService } from '@renderer/data/CacheService'
import type * as AgentSessionPartsModule from '@renderer/hooks/useAgentSessionParts'
import { useConversationErrorToasts } from '@renderer/hooks/useConversationErrorToasts'
import type * as TurnControllerModule from '@renderer/hooks/useConversationTurnController'
import en from '@renderer/i18n/locales/en-us.json'
import zh from '@renderer/i18n/locales/zh-cn.json'
import type * as RendererIpc from '@renderer/ipc'
import { takeAgentDraftHandoffs } from '@renderer/services/agentDraftHandoff'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import type * as ToastServiceModule from '@renderer/services/toast'
import { AutoReadService } from '@renderer/services/voice/AutoReadService'
import { messagePartsAt } from '@renderer/utils/message/messagePartRows'
import { AGENT_SESSION_READINESS_CACHE_KEY } from '@shared/ai/agentSessionReadiness'
import { AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY } from '@shared/ai/agentSessionSlashCommands'
import { AGENT_SESSION_TURN_ORIGIN_CACHE_KEY } from '@shared/ai/agentSessionTurnOrigin'
import type { ActiveExecution, AiStreamOpenResponse } from '@shared/ai/transport'
import type { AgentSessionMessageEntity, AgentType } from '@shared/data/types/agent'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(),
  revalidate: vi.fn(),
  refreshReservedMessages: vi.fn(),
  deleteSessionMessage: vi.fn(),
  useAgentSessionParts: vi.fn(),
  useChatWithHistory: vi.fn(),
  useHistoryReplies: vi.fn(),
  useTopicCompletion: vi.fn(),
  useTopicSpeech: vi.fn(),
  sendTurn: vi.fn(),
  streamOpen: vi.fn(),
  runSlashCommand: vi.fn(),
  streamListeners: new Map<string, Set<(payload: unknown) => void>>(),
  editTarget: vi.fn(),
  editResend: vi.fn(),
  controllerOptions: vi.fn(),
  toastError: vi.fn(),
  translate: vi.fn((key: string) => key),
  chatStop: vi.fn(),
  respondToolApproval: vi.fn(),
  invalidateMessages: vi.fn(),
  toastWarning: vi.fn(),
  autoReadUpdate: vi.fn(),
  autoReadConsume: vi.fn(async () => ({ status: 'started' })),
  autoReadEnabled: true,
  isPending: false
}))

// respondToolApproval now goes through ipcApi.request('ai.tool.respond_approval', …).
vi.mock('@renderer/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof RendererIpc>()),
  ipcApi: {
    request: (route: string, input: unknown) =>
      route === 'ai.tool.respond_approval'
        ? mocks.respondToolApproval(input)
        : route === 'ai.agent.session.edit_target'
          ? mocks.editTarget(input)
          : route === 'ai.agent.session.edit_resend'
            ? mocks.editResend(input)
            : route === 'ai.stream.open'
              ? mocks.streamOpen(input)
              : route === 'ai.agent.session.run_slash_command'
                ? mocks.runSlashCommand(input)
                : Promise.resolve(undefined),
    on: (event: string, listener: (payload: unknown) => void) => {
      const listeners = mocks.streamListeners.get(event) ?? new Set()
      mocks.streamListeners.set(event, listeners)
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  }
}))

vi.mock('@renderer/hooks/useAgentSessionParts', () => ({
  useAgentSessionParts: mocks.useAgentSessionParts
}))
vi.mock('@renderer/services/mainWindowNavigation', () => ({ openSettingsTab: vi.fn() }))

vi.mock('@renderer/hooks/useChatWithHistory', () => ({
  useChatWithHistory: mocks.useChatWithHistory
}))

vi.mock('@renderer/hooks/useHistoryReplies', () => ({ useHistoryReplies: mocks.useHistoryReplies }))
vi.mock('@renderer/hooks/useTopicCompletion', () => ({ useTopicCompletion: mocks.useTopicCompletion }))
vi.mock('@renderer/hooks/useTopicSpeech', () => ({ useTopicSpeech: mocks.useTopicSpeech }))

vi.mock('@renderer/data/hooks/usePreference', () => ({
  usePreference: () => [mocks.autoReadEnabled, vi.fn()]
}))

vi.mock('@renderer/services/voice', () => ({
  autoReadService: {
    update: mocks.autoReadUpdate,
    consume: mocks.autoReadConsume
  }
}))

vi.mock('@renderer/hooks/useConversationTurnController', () => ({
  useConversationTurnController: (options: unknown) => {
    return mocks.controllerOptions(options) ?? { send: mocks.sendTurn }
  }
}))

vi.mock('@renderer/hooks/useTopicStreamStatus', () => ({
  useTopicStreamStatus: () => ({ isPending: mocks.isPending })
}))

vi.mock('@renderer/services/messageUiStateCache', () => ({
  invalidateCachedMessageUiStates: mocks.invalidateMessages
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mocks.translate })
}))

import { useAgentChatRuntimeState } from '../useAgentChatRuntimeState'

vi.mock('@cherrystudio/ui', async () => {
  const { MockCherrystudioUI } = await import('@test-mocks/renderer/CherrystudioUI')
  const { getToastUtilities } = await import('@cherrystudio/ui/components/primitives/toast')
  return { ...MockCherrystudioUI, getToastUtilities }
})

vi.mock('@renderer/services/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof ToastServiceModule>()
  return { toast: { ...actual.toast, error: mocks.toastError, warning: mocks.toastWarning } }
})

// <Activity> harness: tab switches hide/show the session UI without unmounting
// it, so hooks keep their state but effects are destroyed and re-created.
let latestRuntime: ReturnType<typeof useAgentChatRuntimeState> | null = null

function currentRuntime() {
  if (!latestRuntime) throw new Error('RuntimeStateHost has not rendered yet')
  return latestRuntime
}

function RuntimeStateHost({ sessionId }: { sessionId: string }) {
  latestRuntime = useAgentChatRuntimeState({
    sessionId,
    sessionMessagesEnabled: true,
    reservedMessages: []
  })
  return null
}

function ActivityHarness({ sessionId, mode }: { sessionId: string; mode: 'visible' | 'hidden' }) {
  return (
    <Activity mode={mode}>
      <RuntimeStateHost sessionId={sessionId} />
    </Activity>
  )
}

const assistantMessage = {
  id: 'assistant-1',
  role: 'assistant',
  parts: [],
  metadata: { status: 'pending' }
} as CherryUIMessage
const askUserQuestionInput = {
  questions: [
    {
      question: 'Choose logger',
      header: 'Logger',
      options: [{ label: 'Winston' }, { label: 'Pino' }],
      multiSelect: false
    }
  ]
}
const askUserQuestionUpdatedInput = {
  ...askUserQuestionInput,
  answers: { 'Choose logger': 'Winston' }
}

function makeAskUserQuestionPart(overrides: Partial<Record<string, unknown>> = {}): CherryMessagePart {
  return {
    type: 'dynamic-tool',
    toolName: 'AskUserQuestion',
    toolCallId: 'call-ask',
    state: 'approval-requested',
    input: askUserQuestionInput,
    approval: { id: 'approval-ask' },
    ...overrides
  } as unknown as CherryMessagePart
}

function makeAskUserQuestionApproval(part = makeAskUserQuestionPart()) {
  return {
    match: {
      part,
      state: 'approval-requested',
      toolCallId: 'call-ask',
      messageId: 'assistant-1',
      approvalId: 'approval-ask',
      input: askUserQuestionInput
    },
    approved: true,
    updatedInput: askUserQuestionUpdatedInput
  }
}

describe('useAgentChatRuntimeState', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('keeps composer inputs stable while a reply streams and settles it on completion', () => {
    const deliveredUser = {
      id: 'delivered-user',
      role: 'user',
      parts: [{ type: 'text', text: 'Cross-session request' }],
      metadata: {
        delivery: {
          status: 'accepted',
          sender: { agentId: 'worker-1', sessionId: 'sender-session' },
          senderSnapshot: { agentName: 'Worker', sessionName: 'Research' }
        }
      }
    } as unknown as CherryUIMessage
    const liveReply = (id: string, text: string, status = 'pending'): CherryUIMessage => ({
      id,
      role: 'assistant',
      parts: [{ type: 'text', text }],
      metadata: { status: status as 'pending' | 'success' }
    })
    const sessionParts = (messages: CherryUIMessage[]) => ({
      messages,
      persistedPartsByMessageId: Object.fromEntries(messages.map((message) => [message.id, message.parts])),
      isLoading: false,
      hasOlder: false,
      loadOlder: vi.fn(),
      refresh: mocks.refresh,
      displayIndex: (id: string) => {
        const index = messages.findIndex((message) => message.id === id)
        return index < 0 ? undefined : index
      },
      revalidate: mocks.revalidate,
      refreshReservedMessages: mocks.refreshReservedMessages,
      deleteMessage: mocks.deleteSessionMessage
    })

    mocks.isPending = true
    mocks.useAgentSessionParts.mockReturnValue(sessionParts([deliveredUser, liveReply('live-reply', 'placeholder')]))
    mocks.useHistoryReplies.mockReturnValue([liveReply('live-reply', 'First chunk')])
    const { result, rerender } = renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )

    const deliveries = result.current.queuedSessionDeliveries
    expect(deliveries).toEqual([
      {
        id: 'delivered-user',
        senderAgentName: 'Worker',
        senderSessionName: 'Research',
        senderSessionId: 'sender-session',
        previewText: 'Cross-session request'
      }
    ])
    expect(result.current.promptSuggestionMessages).toBeUndefined()
    expect(result.current.suggestSubscriptionModel).toBe(false)

    // A streamed chunk only changes the displayed reply, never the composer inputs.
    mocks.useAgentSessionParts.mockReturnValue(
      sessionParts([deliveredUser, liveReply('live-reply', 'placeholder persisted')])
    )
    mocks.useHistoryReplies.mockReturnValue([liveReply('live-reply', 'First chunk and more')])
    rerender()
    expect(messagePartsAt(result.current.partsByMessageId, 'live-reply')).toEqual([
      { type: 'text', text: 'First chunk and more' }
    ])
    expect(result.current.queuedSessionDeliveries).toBe(deliveries)
    expect(result.current.promptSuggestionMessages).toBeUndefined()
    expect(result.current.suggestSubscriptionModel).toBe(false)

    mocks.isPending = false
    mocks.useHistoryReplies.mockReturnValue([])
    mocks.useAgentSessionParts.mockReturnValue(
      sessionParts([deliveredUser, liveReply('live-reply', 'Done', 'success')])
    )
    rerender()
    expect(result.current.promptSuggestionMessages?.map((message) => message.id)).toEqual([
      'delivered-user',
      'live-reply'
    ])
    expect(result.current.queuedSessionDeliveries).toBe(deliveries)
  })

  it('offers a subscription model when the latest reply failed at another provider', () => {
    const failedReply = {
      id: 'failed-reply',
      role: 'assistant',
      parts: [{ type: 'data-error', data: { message: 'Invalid API key', statusCode: 401 } }],
      metadata: { modelId: 'anthropic::claude-sonnet-4-5', status: 'error' }
    } as unknown as CherryUIMessage
    mocks.useAgentSessionParts.mockReturnValue({
      messages: [failedReply],
      persistedPartsByMessageId: { [failedReply.id]: failedReply.parts },
      isLoading: false,
      hasOlder: false,
      loadOlder: vi.fn(),
      refresh: mocks.refresh,
      displayIndex: (id: string) => (id === failedReply.id ? 0 : undefined),
      revalidate: mocks.revalidate,
      refreshReservedMessages: mocks.refreshReservedMessages,
      deleteMessage: mocks.deleteSessionMessage
    })

    const { result } = renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )

    expect(result.current.suggestSubscriptionModel).toBe(true)
  })

  it('blocks edit entry while the session is closing even after the stream stops', async () => {
    MockUseCacheUtils.setSharedCacheValue(AGENT_SESSION_READINESS_CACHE_KEY('session-1'), {
      busy: true,
      reason: 'closing'
    })
    const { result } = renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )

    expect(result.current.readiness).toEqual({ busy: true, reason: 'closing' })
    expect(result.current.editBusy).toBe(true)
    await act(() => result.current.startEditing('user-1'))
    expect(mocks.editTarget).not.toHaveBeenCalled()
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('blocks edit entry and exposes readiness for other main-owned idle blockers', async () => {
    MockUseCacheUtils.setSharedCacheValue(AGENT_SESSION_READINESS_CACHE_KEY('session-1'), {
      busy: true,
      reason: 'fork_pending'
    })
    const { result } = renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )

    expect(result.current.readiness).toEqual({ busy: true, reason: 'fork_pending' })
    expect(result.current.editBusy).toBe(true)
    await act(() => result.current.startEditing('user-1'))
    expect(mocks.editTarget).not.toHaveBeenCalled()
  })

  it('allows edit entry when the session is ready', async () => {
    MockUseCacheUtils.setSharedCacheValue(AGENT_SESSION_READINESS_CACHE_KEY('session-1'), { busy: false })
    const draft = { messageId: 'user-1', version: 'version-1', parts: [{ type: 'text' as const, text: 'Original' }] }
    mocks.editTarget.mockResolvedValue(draft)
    const { result } = renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )

    expect(result.current.readiness).toEqual({ busy: false })
    expect(result.current.editBusy).toBe(false)
    expect(result.current.turnBusy).toBe(false)
    await act(() => result.current.startEditing('user-1'))
    expect(mocks.editTarget).toHaveBeenCalledWith({ sessionId: 'session-1', messageId: 'user-1' })
    expect(result.current.editing).toMatchObject(draft)
  })

  it('keeps Trim context available when readiness is only blocked by queued_followups', async () => {
    const { useConversationTurnController } = await vi.importActual<typeof TurnControllerModule>(
      '@renderer/hooks/useConversationTurnController'
    )
    mocks.controllerOptions.mockImplementation(useConversationTurnController)
    mocks.streamOpen.mockRejectedValueOnce(new Error('context window exceeded'))
    mocks.runSlashCommand.mockResolvedValueOnce({ accepted: true })
    MockUseCacheUtils.setSharedCacheValue(AGENT_SESSION_READINESS_CACHE_KEY('session-1'), {
      busy: true,
      reason: 'queued_followups'
    })
    const { result } = renderHook(() =>
      useAgentChatRuntimeState({
        sessionId: 'session-1',
        agentType: 'claude-code',
        sessionMessagesEnabled: true,
        reservedMessages: []
      })
    )

    expect(result.current.editBusy).toBe(true)
    expect(result.current.turnBusy).toBe(false)
    await act(async () => {
      expect(await result.current.sendMessage({ text: 'ordinary message' })).toBe(false)
    })
    const original = toast.getToastQueue().toasts[0]
    await act(async () => {
      await original.action!.onClick()
    })
    expect(mocks.runSlashCommand).toHaveBeenCalledWith({ sessionId: 'session-1', text: '/compact' })
  })

  it.each([
    { reason: 'background_work' as const, expectTurnBusy: false },
    { reason: 'closing' as const, expectTurnBusy: true },
    { reason: 'pending_approval' as const, expectTurnBusy: true }
  ])('maps readiness reason $reason to turnBusy=$expectTurnBusy', ({ reason, expectTurnBusy }) => {
    MockUseCacheUtils.setSharedCacheValue(AGENT_SESSION_READINESS_CACHE_KEY('session-1'), {
      busy: true,
      reason
    })
    const { result } = renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )

    expect(result.current.editBusy).toBe(true)
    expect(result.current.turnBusy).toBe(expectTurnBusy)
  })

  it.each([{ reserved: [] }, { reserved: [assistantMessage] }])(
    'revalidates the selected branch once after an accepted edit',
    async ({ reserved }) => {
      const { useConversationTurnController } = await vi.importActual<typeof TurnControllerModule>(
        '@renderer/hooks/useConversationTurnController'
      )
      mocks.controllerOptions.mockImplementation(useConversationTurnController)
      mocks.editTarget.mockResolvedValue({ messageId: 'old-user', version: 'v1', parts: [] })
      mocks.editResend.mockResolvedValue({ mode: 'started', reservedMessages: reserved })
      const { result } = renderHook(() =>
        useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
      )
      await act(() => result.current.startEditing('old-user'))
      await act(async () => expect(await result.current.resendEditedMessage({ text: 'replacement' })).toBe(true))
      expect(mocks.revalidate).toHaveBeenCalledTimes(1)
    }
  )

  it('reads the published branch before showing its streaming reply', async () => {
    MockUseDataApiUtils.resetMocks()
    const { useAgentSessionParts } = await vi.importActual<typeof AgentSessionPartsModule>(
      '@renderer/hooks/useAgentSessionParts'
    )
    mocks.useAgentSessionParts.mockImplementation(useAgentSessionParts)
    const draft = { messageId: 'edited-user', version: 'version-1', parts: [{ type: 'text', text: 'Original' }] }
    const history = ['earlier-user', 'earlier-assistant', draft.messageId, 'old-answer', 'later-user', 'later-answer']
    MockUseDataApiUtils.seedInfiniteQuery(
      '/agent-sessions/:sessionId/messages',
      [
        {
          items: history.toReversed().map(
            (id): AgentSessionMessageEntity => ({
              id,
              sessionId: 'session-1',
              role: id.endsWith('user') ? 'user' : 'assistant',
              data: { parts: [{ type: 'text', text: id }] },
              status: 'success',
              modelId: null,
              messageSnapshot: null,
              stats: null,
              searchableText: id,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z'
            })
          )
        }
      ],
      { params: { sessionId: 'session-1' }, query: { deferToolOutputs: true }, limit: 50 }
    )
    const reserved: CherryUIMessage[] = [
      {
        id: 'replacement-user',
        role: 'user',
        parts: [{ type: 'text', text: 'Replacement' }],
        metadata: { createdAt: '2026-01-02T00:00:00.000Z' }
      },
      {
        id: 'replacement-answer',
        role: 'assistant',
        parts: [],
        metadata: { status: 'pending', createdAt: '2026-01-02T00:00:01.000Z' }
      }
    ]
    mocks.editTarget.mockResolvedValue(draft)
    mocks.editResend.mockImplementation(async () => {
      const items = [...history.slice(0, 2), ...reserved.map((message) => message.id)].toReversed().map((id) => ({
        id,
        sessionId: 'session-1',
        role: id.endsWith('user') ? ('user' as const) : ('assistant' as const),
        data: { parts: [{ type: 'text' as const, text: id }] },
        status: 'success' as const,
        modelId: null,
        messageSnapshot: null,
        stats: null,
        searchableText: id,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      }))
      MockUseDataApiUtils.setInfiniteQueryPages('/agent-sessions/:sessionId/messages', [{ items }], {
        params: { sessionId: 'session-1' },
        query: { deferToolOutputs: true },
        limit: 50
      })
      return { mode: 'started', reservedMessages: reserved }
    })
    mocks.sendTurn.mockImplementation(async (input) => {
      const { openStream, buildStreamRequest, ensureConversation, onAccepted } =
        mocks.controllerOptions.mock.lastCall![0]
      const ack = await openStream(buildStreamRequest(input, ensureConversation()), input)
      await onAccepted(ack, input)
      return true
    })
    const { result, rerender } = renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )
    await act(() => result.current.startEditing(draft.messageId))
    await act(() =>
      result.current.resendEditedMessage(
        { text: 'Replacement' },
        {
          body: {
            agentId: 'agent-1',
            sessionId: 'session-1',
            userMessageParts: [{ type: 'text', text: 'Replacement' }],
            reasoningEffort: 'high',
            serviceTier: 'flex',
            fastMode: true
          }
        }
      )
    )
    expect(mocks.editResend).toHaveBeenCalledWith({
      sessionId: 'session-1',
      target: { messageId: draft.messageId, version: draft.version },
      userMessageParts: [{ type: 'text', text: 'Replacement' }],
      reasoningEffort: 'high',
      serviceTier: 'flex',
      fastMode: true
    })
    expect(result.current.uiMessages.map((message) => message.id)).toEqual([
      'earlier-user',
      'earlier-assistant',
      'replacement-user',
      'replacement-answer'
    ])
    mocks.useHistoryReplies.mockReturnValue([
      { ...reserved[1], parts: [{ type: 'text', text: 'New response in progress' }] }
    ])
    rerender()
    expect(result.current.uiMessages.map((message) => message.id)).toEqual([
      'earlier-user',
      'earlier-assistant',
      'replacement-user',
      'replacement-answer'
    ])
    expect(messagePartsAt(result.current.partsByMessageId, 'replacement-answer')).toEqual([
      { type: 'text', text: 'New response in progress' }
    ])
  })

  it.each([
    { locale: 'en', catalog: en, path: 'start' },
    { locale: 'zh', catalog: zh, path: 'start' },
    { locale: 'en', catalog: en, path: 'controller' },
    { locale: 'en', catalog: en, path: 'resend' }
  ])(
    'keeps complete $locale edit diagnostics readable and copyable after $path failure',
    async ({ locale, catalog, path }) => {
      const i18n = createInstance()
      await i18n.init({ lng: locale, resources: { [locale]: { translation: catalog } }, keySeparator: false })
      mocks.translate.mockImplementation(i18n.t)
      mocks.toastError.mockImplementation(getToastUtilities().error)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const error = new IpcError(aiErrorCodes.AI_AGENT_SESSION_EDIT_FAILED, 'Native checkpoint cannot be restored', {
        reason: 'checkpoint_unsupported'
      })
      const draft = { messageId: 'user-1', version: 'version-1', parts: [{ type: 'text' as const, text: 'Original' }] }
      mocks.editTarget.mockResolvedValue(draft)
      if (path === 'start') mocks.editTarget.mockRejectedValue(error)
      else if (path === 'controller') {
        const { useConversationTurnController } = await vi.importActual<typeof TurnControllerModule>(
          '@renderer/hooks/useConversationTurnController'
        )
        mocks.controllerOptions.mockImplementation(useConversationTurnController)
        mocks.editResend.mockRejectedValue(error)
      } else mocks.sendTurn.mockRejectedValue(error)

      render(<ToastViewport />)
      const { result, rerender } = renderHook(
        ({ sessionId }) => useAgentChatRuntimeState({ sessionId, sessionMessagesEnabled: true, reservedMessages: [] }),
        { initialProps: { sessionId: 'session-1' } }
      )
      await act(() => result.current.startEditing(draft.messageId))
      if (path !== 'start') {
        await act(async () => {
          expect(await result.current.resendEditedMessage({ text: 'Replacement' })).toBe(false)
        })
        expect(result.current.editing).toMatchObject(draft)
      }

      const alert = screen.getByRole('alert')
      expect(within(alert).getByText(catalog['agent.edit_resend.label'])).toBeVisible()
      const description = within(alert).getByText(catalog['agent.edit_resend.error.checkpoint_unsupported'])
      expect(description).toBeVisible()
      // The regression is truncated recovery advice; it must use the wrapping description surface.
      expect(description).toHaveClass('break-words')
      expect(description).not.toHaveClass('truncate')
      await act(() => vi.advanceTimersByTime(60_000))
      expect(description).toBeVisible()
      vi.useRealTimers()
      const user = userEvent.setup()
      const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
      await user.click(within(alert).getByText('View details'))
      const details = within(alert).getByText((_, element) => element?.tagName === 'PRE')
      expect(details).toBeVisible()
      expect(details).toHaveTextContent(catalog['agent.edit_resend.error.checkpoint_unsupported'])
      expect(details).toHaveTextContent(aiErrorCodes.AI_AGENT_SESSION_EDIT_FAILED)
      expect(details).toHaveTextContent('checkpoint_unsupported')
      expect(details).toHaveTextContent('Native checkpoint cannot be restored')
      expect(details).toHaveTextContent('session-1')
      expect(details).toHaveTextContent(draft.messageId)
      const diagnosticText = details.textContent
      rerender({ sessionId: 'session-2' })
      await user.click(within(alert).getByRole('button', { name: catalog['common.copy'] }))
      expect(writeText).toHaveBeenCalledExactlyOnceWith(diagnosticText)
    }
  )

  it('restores edit diagnostics and the copy action when clipboard access fails', async () => {
    const i18n = createInstance()
    await i18n.init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false })
    mocks.translate.mockImplementation(i18n.t)
    mocks.toastError.mockImplementation(getToastUtilities().error)
    const user = userEvent.setup()
    const writeText = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockRejectedValueOnce(new Error('Clipboard denied'))
      .mockResolvedValue(undefined)
    mocks.editTarget.mockRejectedValue(
      new IpcError(aiErrorCodes.AI_AGENT_SESSION_FORK_FAILED, 'Native history missing', {
        reason: 'history_missing'
      })
    )
    render(<ToastViewport />)
    const { result } = renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )
    await act(() => result.current.startEditing('user-1'))
    await user.click(screen.getByRole('button', { name: en['common.copy'] }))
    expect(await screen.findByText(en['common.copy_failed'])).toBeVisible()
    const reason = screen.getByText(en['agent_session_fork.history_missing'])
    expect(reason).toBeVisible()
    const restored = toast
      .getToastQueue()
      .toasts.find((item) => item.description === en['agent_session_fork.history_missing'])
    expect(restored?.details).toContain('Native history missing')
    expect(restored?.details).toContain('history_missing')
    expect(restored?.details).toContain(aiErrorCodes.AI_AGENT_SESSION_FORK_FAILED)
    expect(restored?.timeout).toBe(0)
    // Expand the real toast stack so the restored diagnostic's retry control is reachable.
    await user.hover(screen.getByRole('region', { name: 'notifications' }))
    await user.click(screen.getByRole('button', { name: en['common.copy'] }))
    expect(writeText).toHaveBeenLastCalledWith(restored?.details)
    expect(writeText).toHaveBeenCalledTimes(2)
  })

  it.each([false, true])('waits for confirmation before replacing history (confirmed: %s)', async (confirmed) => {
    const draft = { messageId: 'user-1', version: 'version-1', parts: [{ type: 'text' as const, text: 'Original' }] }
    const history: CherryUIMessage[] = [{ id: draft.messageId, role: 'user', parts: draft.parts }]
    mocks.useAgentSessionParts.mockReturnValue({ ...mocks.useAgentSessionParts(), messages: history })
    mocks.editTarget.mockResolvedValue(draft)
    mocks.editResend.mockResolvedValue({ mode: 'started', reservedMessages: [] })
    mocks.sendTurn.mockImplementation(async (input) => {
      const { openStream, buildStreamRequest, ensureConversation } = mocks.controllerOptions.mock.lastCall![0]
      await openStream(buildStreamRequest(input, ensureConversation()), input)
      return true
    })
    const decision = Promise.withResolvers<boolean>()
    vi.mocked(popup.confirm).mockReturnValueOnce(decision.promise)
    const { result } = renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )
    await act(() => result.current.startEditing(draft.messageId))
    let resend: Promise<boolean>
    act(() => {
      resend = result.current.resendEditedMessage({ text: 'Replacement' })
    })
    expect(mocks.editResend).not.toHaveBeenCalled()
    expect(result.current.uiMessages).toEqual(history)
    await act(async () => {
      decision.resolve(confirmed)
      expect(await resend).toBe(confirmed)
    })
    expect(mocks.editResend).toHaveBeenCalledTimes(confirmed ? 1 : 0)
    if (confirmed) expect(result.current.editing).toBeUndefined()
    else {
      expect(result.current.editing).toMatchObject(draft)
      expect(result.current.uiMessages).toEqual(history)
    }
  })

  it('does not resend into a previous session when its confirmation resolves after navigation', async () => {
    mocks.editTarget.mockResolvedValue({ messageId: 'user-1', version: 'v1', parts: [] })
    const decision = Promise.withResolvers<boolean>()
    vi.mocked(popup.confirm).mockReturnValueOnce(decision.promise)
    const { result, rerender } = renderHook(
      ({ sessionId }) => useAgentChatRuntimeState({ sessionId, sessionMessagesEnabled: true, reservedMessages: [] }),
      { initialProps: { sessionId: 'session-1' } }
    )
    await act(() => result.current.startEditing('user-1'))
    let resend: Promise<boolean>
    act(() => {
      resend = result.current.resendEditedMessage({ text: 'Replacement' })
    })
    rerender({ sessionId: 'session-2' })
    await act(async () => {
      decision.resolve(true)
      expect(await resend).toBe(false)
    })
    expect(mocks.editResend).not.toHaveBeenCalled()
    expect(mocks.sendTurn).not.toHaveBeenCalled()
  })

  it.each(['hidden', 'reactivated', 'closed'] as const)(
    'invalidates confirmation when its originating tab is %s',
    async (state) => {
      mocks.editTarget.mockResolvedValue({ messageId: 'user-1', version: 'v1', parts: [] })
      const decision = Promise.withResolvers<boolean>()
      vi.mocked(popup.confirm).mockReturnValueOnce(decision.promise)
      latestRuntime = null
      const view = render(<ActivityHarness sessionId="session-1" mode="visible" />)
      await act(() => currentRuntime().startEditing('user-1'))
      let resend: Promise<boolean>
      act(() => {
        resend = currentRuntime().resendEditedMessage({ text: 'Replacement' })
      })
      if (state === 'closed') view.unmount()
      else {
        view.rerender(<ActivityHarness sessionId="session-1" mode="hidden" />)
        if (state === 'reactivated') view.rerender(<ActivityHarness sessionId="session-1" mode="visible" />)
      }
      await act(async () => {
        decision.resolve(true)
        expect(await resend).toBe(false)
      })
      expect(mocks.sendTurn).not.toHaveBeenCalled()
      expect(mocks.editResend).not.toHaveBeenCalled()
      if (state === 'reactivated') {
        await act(async () => {
          expect(await currentRuntime().resendEditedMessage({ text: 'Fresh confirmation' })).toBe(true)
        })
        expect(mocks.sendTurn).toHaveBeenCalledTimes(1)
      }
    }
  )

  it('retains the edited draft after a failed resend and clears it only on acceptance or cancel', async () => {
    const draft = {
      messageId: 'edited-user',
      version: 'version-1',
      parts: [{ type: 'text' as const, text: 'Original question' }]
    }
    const history: CherryUIMessage[] = [
      { id: 'earlier-user', role: 'user', parts: [{ type: 'text', text: 'Earlier question' }] },
      { id: 'earlier-assistant', role: 'assistant', parts: [{ type: 'text', text: 'Earlier answer' }] },
      { id: draft.messageId, role: 'user', parts: draft.parts },
      { ...assistantMessage, parts: [{ type: 'text', text: 'Old answer' }] },
      { id: 'later-user', role: 'user', parts: [{ type: 'text', text: 'Later question' }] },
      { id: 'later-assistant', role: 'assistant', parts: [{ type: 'text', text: 'Later answer' }] }
    ]
    mocks.useAgentSessionParts.mockReturnValue({ ...mocks.useAgentSessionParts(), messages: history })
    mocks.editTarget.mockResolvedValue(draft)
    mocks.editResend.mockResolvedValue({ mode: 'started', reservedMessages: [] })
    mocks.sendTurn.mockImplementation(async (input) => {
      const { openStream, buildStreamRequest, ensureConversation } = mocks.controllerOptions.mock.lastCall![0]
      await openStream(buildStreamRequest(input, ensureConversation()), input)
      return true
    })
    const { result } = renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )
    await act(() => result.current.startEditing(draft.messageId))
    expect(result.current.editing).toMatchObject(draft)
    const sending = Promise.withResolvers<unknown>()
    mocks.editResend.mockReturnValueOnce(sending.promise)
    let resend: Promise<boolean>
    await act(async () => {
      resend = result.current.resendEditedMessage({ text: 'Replacement' })
      await Promise.resolve()
    })
    expect(result.current.uiMessages.map((item) => item.id)).toEqual([
      'earlier-user',
      'earlier-assistant',
      draft.messageId
    ])
    expect(messagePartsAt(result.current.partsByMessageId, draft.messageId)).toEqual([
      { type: 'text', text: 'Replacement' }
    ])
    await act(async () => {
      sending.reject(new Error('Rejected'))
      await resend
    })
    expect(result.current.uiMessages).toEqual(history)
    expect(result.current.editing).toMatchObject(draft)
    expect(mocks.toastError).toHaveBeenCalledWith(expect.objectContaining({ description: 'Rejected' }))
    await act(() => result.current.resendEditedMessage({ text: 'Replacement' }))
    expect(mocks.editResend).toHaveBeenLastCalledWith(
      expect.objectContaining({ target: { messageId: draft.messageId, version: draft.version } })
    )
    expect(result.current.editing).toBeUndefined()
    await act(() => result.current.startEditing(draft.messageId))
    act(() => result.current.cancelEditing())
    expect(result.current.editing).toBeUndefined()
  })

  it('blocks retryMessage and startEditing while an edit draft is active without discarding edits', async () => {
    const draft = { messageId: 'user-1', version: 'v1', parts: [{ type: 'text' as const, text: 'Original' }] }
    mocks.editTarget.mockResolvedValue(draft)
    const { result } = renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )

    await act(() => result.current.startEditing('user-1'))
    expect(result.current.editing).toMatchObject({ messageId: 'user-1', version: 'v1' })

    mocks.editTarget.mockClear()
    mocks.editResend.mockClear()
    mocks.sendTurn.mockClear()

    await act(async () => expect(await result.current.retryMessage('user-1')).toBe(false))
    await act(async () => result.current.startEditing('user-1'))

    expect(result.current.editing).toMatchObject({ messageId: 'user-1', version: 'v1', parts: draft.parts })
    expect(mocks.editTarget).not.toHaveBeenCalled()
    expect(mocks.editResend).not.toHaveBeenCalled()
    expect(mocks.sendTurn).not.toHaveBeenCalled()
  })

  it('strips data-handoff before edit_resend and skips confirmation when only the matching failed reply follows', async () => {
    const confirmSpy = vi.spyOn(popup, 'confirm')
    const draftWithHandoff = {
      messageId: 'user-1',
      version: 'v1',
      replacementScope: { kind: 'failed_reply' as const, messageId: 'assistant-failed' },
      parts: [
        {
          type: 'data-handoff' as const,
          data: { mode: 'full' as const, fromAgent: { name: 'Agent A' }, toAgent: { id: 'agent-b', name: 'Agent B' } }
        },
        { type: 'text' as const, text: 'Original prompt' }
      ]
    }
    mocks.sendTurn.mockImplementation(async (input) => {
      const { openStream, buildStreamRequest, ensureConversation } = mocks.controllerOptions.mock.lastCall![0]
      await openStream(buildStreamRequest(input, ensureConversation()), input)
      return true
    })
    const failedReply: CherryUIMessage = {
      id: 'assistant-failed',
      role: 'assistant',
      parts: [],
      metadata: { status: 'error', parentId: 'user-1' }
    }
    const targetUser: CherryUIMessage = {
      id: 'user-1',
      role: 'user',
      parts: draftWithHandoff.parts,
      timeline: { pos: 1, replyId: 'assistant-failed' }
    }
    mocks.useAgentSessionParts.mockReturnValue({
      ...mocks.useAgentSessionParts(),
      messages: [targetUser, failedReply],
      getMessageSiblings: () => null
    })
    mocks.editTarget.mockResolvedValue(draftWithHandoff)
    mocks.editResend.mockResolvedValue({ mode: 'started', reservedMessages: [] })
    confirmSpy.mockClear()

    const { result } = renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )
    await act(async () => expect(await result.current.retryMessage('user-1', 'assistant-failed')).toBe(true))
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(mocks.editResend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        target: { messageId: 'user-1', version: 'v1' },
        userMessageParts: [{ type: 'text', text: 'Original prompt' }]
      })
    )
  })

  it.each([
    {
      name: 'trailing /clear boundary',
      messages: [
        {
          id: 'user-1',
          role: 'user',
          parts: [{ type: 'text', text: 'Original prompt' }],
          timeline: { pos: 1, replyId: 'assistant-failed' }
        },
        { id: 'assistant-failed', role: 'assistant', parts: [], metadata: { status: 'error', parentId: 'user-1' } },
        { id: 'clear-1', role: 'system', parts: [{ type: 'data-clear', data: {} }] as CherryMessagePart[] }
      ] as CherryUIMessage[],
      siblings: {} as Record<string, unknown>
    },
    {
      name: 'trailing completed autonomous assistant reply',
      messages: [
        {
          id: 'user-1',
          role: 'user',
          parts: [{ type: 'text', text: 'Original prompt' }],
          timeline: { pos: 1, replyId: 'assistant-failed' }
        },
        { id: 'assistant-failed', role: 'assistant', parts: [], metadata: { status: 'error', parentId: 'user-1' } },
        {
          id: 'assistant-auto',
          role: 'assistant',
          parts: [{ type: 'text', text: 'Auto' }],
          metadata: { status: 'success' }
        }
      ] as CherryUIMessage[],
      siblings: {} as Record<string, unknown>
    },
    {
      name: 'target missing from loaded window',
      messages: [
        { id: 'assistant-failed', role: 'assistant', parts: [], metadata: { status: 'error', parentId: 'user-1' } }
      ] as CherryUIMessage[],
      siblings: {} as Record<string, unknown>
    },
    {
      name: 'failed assistant reply with sibling branches',
      messages: [
        {
          id: 'user-1',
          role: 'user',
          parts: [{ type: 'text', text: 'Original prompt' }],
          timeline: { pos: 1, replyId: 'assistant-failed' }
        },
        { id: 'assistant-failed', role: 'assistant', parts: [], metadata: { status: 'error', parentId: 'user-1' } }
      ] as CherryUIMessage[],
      siblings: {
        'assistant-failed': { group: [{ id: 'assistant-failed' }, { id: 'assistant-sibling' }], activeIndex: 0 }
      } as Record<string, unknown>
    }
  ])('requires confirmation before retryMessage on $name', async ({ messages, siblings }) => {
    const confirmSpy = vi.spyOn(popup, 'confirm')
    const draft = {
      messageId: 'user-1',
      version: 'v1',
      replacementScope: { kind: 'failed_reply' as const, messageId: 'assistant-failed' },
      parts: [{ type: 'text' as const, text: 'Original prompt' }]
    }
    mocks.sendTurn.mockImplementation(async (input) => {
      const { openStream, buildStreamRequest, ensureConversation } = mocks.controllerOptions.mock.lastCall![0]
      await openStream(buildStreamRequest(input, ensureConversation()), input)
      return true
    })
    mocks.useAgentSessionParts.mockReturnValue({
      ...mocks.useAgentSessionParts(),
      messages,
      getMessageSiblings: (id: string) => siblings[id] ?? null
    })
    mocks.editTarget.mockResolvedValue(draft)
    mocks.editResend.mockResolvedValue({ mode: 'started', reservedMessages: [] })
    confirmSpy.mockReset().mockResolvedValueOnce(false)
    mocks.editResend.mockClear()

    const { result } = renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )
    await act(async () => expect(await result.current.retryMessage('user-1', 'assistant-failed')).toBe(false))
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(mocks.editResend).not.toHaveBeenCalled()

    confirmSpy.mockResolvedValueOnce(true)
    await act(async () => expect(await result.current.retryMessage('user-1', 'assistant-failed')).toBe(true))
    expect(confirmSpy).toHaveBeenCalledTimes(2)
    expect(mocks.editResend).toHaveBeenCalledTimes(1)
  })

  it.each([
    {
      name: 'replacementScope is other (e.g. committed /clear not yet in renderer cache)',
      replacementScope: { kind: 'other' as const }
    },
    {
      name: 'replacementScope is missing (fail-safe)',
      replacementScope: undefined
    },
    {
      name: 'replacementScope points to a different failed reply ID',
      replacementScope: { kind: 'failed_reply' as const, messageId: 'assistant-other' }
    }
  ])('requires confirmation on stale renderer cache when $name', async ({ replacementScope }) => {
    const confirmSpy = vi.spyOn(popup, 'confirm')
    const draft = {
      messageId: 'user-1',
      version: 'v1',
      parts: [{ type: 'text' as const, text: 'Original prompt' }],
      ...(replacementScope === undefined ? {} : { replacementScope })
    }
    mocks.sendTurn.mockImplementation(async (input) => {
      const { openStream, buildStreamRequest, ensureConversation } = mocks.controllerOptions.mock.lastCall![0]
      await openStream(buildStreamRequest(input, ensureConversation()), input)
      return true
    })
    const failedReply: CherryUIMessage = {
      id: 'assistant-failed',
      role: 'assistant',
      parts: [],
      metadata: { status: 'error', parentId: 'user-1' }
    }
    const targetUser: CherryUIMessage = {
      id: 'user-1',
      role: 'user',
      parts: draft.parts,
      timeline: { pos: 1, replyId: 'assistant-failed' }
    }
    mocks.useAgentSessionParts.mockReturnValue({
      ...mocks.useAgentSessionParts(),
      messages: [targetUser, failedReply],
      getMessageSiblings: () => null
    })
    mocks.editTarget.mockResolvedValue(draft)
    mocks.editResend.mockResolvedValue({ mode: 'started', reservedMessages: [] })
    confirmSpy.mockReset().mockResolvedValueOnce(false)
    mocks.editResend.mockClear()

    const { result } = renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )
    await act(async () => expect(await result.current.retryMessage('user-1', 'assistant-failed')).toBe(false))
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(mocks.editResend).not.toHaveBeenCalled()

    confirmSpy.mockResolvedValueOnce(true)
    await act(async () => expect(await result.current.retryMessage('user-1', 'assistant-failed')).toBe(true))
    expect(confirmSpy).toHaveBeenCalledTimes(2)
    expect(mocks.editResend).toHaveBeenCalledTimes(1)
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.toastError.mockReset()
    mocks.translate.mockReset().mockImplementation((key: string) => key)
    vi.spyOn(popup, 'confirm').mockResolvedValue(true)
    toast.closeAll()
    mocks.controllerOptions.mockReset()
    mocks.streamOpen.mockReset()
    mocks.runSlashCommand.mockReset().mockResolvedValue({ accepted: false })
    mocks.streamListeners.clear()
    MockCacheUtils.resetMocks()
    MockUseCacheUtils.resetMocks()
    mocks.respondToolApproval.mockResolvedValue({ ok: true })
    mocks.refresh.mockResolvedValue([assistantMessage])
    mocks.revalidate.mockResolvedValue(undefined)
    mocks.refreshReservedMessages.mockResolvedValue(undefined)
    mocks.deleteSessionMessage.mockResolvedValue(undefined)
    mocks.chatStop.mockResolvedValue(undefined)
    mocks.sendTurn.mockReset()
    mocks.sendTurn.mockResolvedValue(true)
    mocks.autoReadUpdate.mockReset()
    mocks.autoReadConsume.mockClear()
    mocks.autoReadEnabled = true
    mocks.isPending = false
    mocks.useAgentSessionParts.mockReturnValue({
      messages: [assistantMessage],
      persistedPartsByMessageId: { [assistantMessage.id]: assistantMessage.parts },
      isLoading: false,
      hasOlder: false,
      loadOlder: vi.fn(),
      refresh: mocks.refresh,
      displayIndex: (id: string) => (id === assistantMessage.id ? 0 : undefined),
      revalidate: mocks.revalidate,
      refreshReservedMessages: mocks.refreshReservedMessages,
      deleteMessage: mocks.deleteSessionMessage
    })
    mocks.useChatWithHistory.mockReturnValue({
      activeExecutions: [{ executionId: 'provider::model', anchorMessageId: 'assistant-1' }],
      sendMessage: vi.fn(),
      stop: mocks.chatStop,
      status: 'ready',
      error: undefined,
      chat: {}
    })
    mocks.useHistoryReplies.mockReturnValue([])

    Object.defineProperty(window, 'toast', {
      configurable: true,
      value: {
        warning: mocks.toastWarning
      }
    })
  })

  it.each([
    { agentType: 'local', liveCommands: undefined, canCompact: false },
    { agentType: 'claude-code', liveCommands: undefined, canCompact: true },
    { agentType: 'pi-durable', liveCommands: undefined, canCompact: true },
    {
      agentType: 'local',
      liveCommands: [{ name: 'compact', description: 'Compact context', argumentHint: '' }],
      canCompact: true
    },
    {
      agentType: 'claude-code',
      liveCommands: [{ name: 'other', description: 'Other command', argumentHint: '' }],
      canCompact: false
    }
  ])(
    'exposes context compaction only when supported by $agentType ($canCompact)',
    async ({ agentType, liveCommands, canCompact }) => {
      if (liveCommands)
        MockUseCacheUtils.setSharedCacheValue(AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY('session-1'), liveCommands)
      const { result } = renderHook(() =>
        useAgentChatRuntimeState({
          sessionId: 'session-1',
          agentType: agentType as AgentType,
          sessionMessagesEnabled: true,
          reservedMessages: []
        })
      )
      expect(result.current.sessionId).toBe('session-1')
      await act(async () => {
        await mocks.controllerOptions.mock.lastCall![0].onError(new Error('context window exceeded'), { text: 'hello' })
      })
      const notification = toast.getToastQueue().toasts[0]
      expect(notification).toBeDefined()
      expect(Boolean(notification.action)).toBe(canCompact)
    }
  )

  it('observes the selected recovered run while submitting the next turn through the session', () => {
    const topic = 'agent-session:session-1/context/recovered'
    MockUseCacheUtils.setSharedCacheValue('agent.session.stream_topic.session-1', topic)
    renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )

    expect(mocks.useChatWithHistory.mock.lastCall?.[0]).toBe(topic)
    expect(mocks.useTopicCompletion.mock.lastCall?.[0]).toBe(topic)
    expect(mocks.controllerOptions.mock.lastCall?.[0].ensureConversation()).toEqual({
      topicId: 'agent-session:session-1'
    })
  })

  it.each([true, undefined])('carries a composer follow-up intent (%s) to the stream request', async (followUp) => {
    const { useConversationTurnController } = await vi.importActual<typeof TurnControllerModule>(
      '@renderer/hooks/useConversationTurnController'
    )
    mocks.controllerOptions.mockImplementation(useConversationTurnController)
    mocks.streamOpen.mockImplementationOnce(async (request: { followUp?: boolean }) => {
      expect(request.followUp).toBe(followUp)
      return { mode: 'injected', activeExecutions: [], reservedMessages: [] }
    })
    const { result } = renderHook(() =>
      useAgentChatRuntimeState({
        sessionId: 'session-1',
        agentType: 'pi-durable',
        sessionMessagesEnabled: true,
        reservedMessages: []
      })
    )

    await act(async () => {
      expect(
        await result.current.sendMessage(
          { text: 'Next input' },
          {
            body: {
              agentId: 'agent-1',
              sessionId: 'session-1',
              userMessageParts: [{ type: 'text', text: 'Next input' }],
              ...(followUp ? { followUp } : {})
            }
          }
        )
      ).toBe(true)
    })
  })

  it.each([
    ['AGENT_PROVIDER_DISABLED', 'error.provider_disabled'],
    ['AGENT_MODEL_DISABLED', 'settings.doctor.error_category.model']
  ])('keeps a rejected draft unsent and opens its provider settings for %s', async (reason, title) => {
    const { useConversationTurnController } = await vi.importActual<typeof TurnControllerModule>(
      '@renderer/hooks/useConversationTurnController'
    )
    mocks.controllerOptions.mockImplementation(useConversationTurnController)
    mocks.streamOpen.mockRejectedValueOnce(new IpcError(aiErrorCodes.AI_STREAM_ADMISSION_REJECTED, reason, { reason }))
    const { result } = renderHook(() =>
      useAgentChatRuntimeState({
        sessionId: 'session-1',
        modelId: 'ollama::gemma3:27b',
        sessionMessagesEnabled: true,
        reservedMessages: []
      })
    )
    await act(async () => expect(await result.current.sendMessage({ text: 'Hello' })).toBe(false))
    expect(mocks.toastWarning).toHaveBeenCalledWith(expect.objectContaining({ title }))
    mocks.toastWarning.mock.lastCall![0].action.onClick()
    expect(openSettingsTab).toHaveBeenCalledWith('/settings/provider?id=ollama')
  })

  it('reports a blocked stream open as not sent', async () => {
    mocks.sendTurn.mockResolvedValueOnce(false)
    const { result } = renderHook(() =>
      useAgentChatRuntimeState({
        sessionId: 'session-1',
        sessionMessagesEnabled: true,
        reservedMessages: []
      })
    )

    let sent: boolean | undefined
    await act(async () => {
      sent = await result.current.sendMessage({ text: 'keep this draft' })
    })

    expect(sent).toBe(false)
  })

  it.each([
    { beforeAck: false, queued: false },
    { beforeAck: true, queued: false },
    { beforeAck: false, queued: true },
    { beforeAck: true, queued: true }
  ])(
    'reports an accepted send without an overlay finish (error before ack: $beforeAck, queued: $queued)',
    async ({ beforeAck, queued }) => {
      const { useConversationTurnController } = await vi.importActual<typeof TurnControllerModule>(
        '@renderer/hooks/useConversationTurnController'
      )
      mocks.controllerOptions.mockImplementation(useConversationTurnController)
      mocks.useChatWithHistory.mockReturnValue({ ...mocks.useChatWithHistory(), activeExecutions: [] })
      let acknowledge!: (ack: AiStreamOpenResponse) => void
      mocks.streamOpen.mockImplementationOnce(() => new Promise((resolve) => (acknowledge = resolve)))
      const { result } = renderHook(() =>
        useAgentChatRuntimeState({
          sessionId: 'session-1',
          agentType: 'claude-code',
          sessionMessagesEnabled: true,
          reservedMessages: []
        })
      )
      const execution: ActiveExecution = {
        executionId: 'provider::model',
        attemptId: 2,
        anchorMessageId: 'assistant-1'
      }
      const message: CherryUIMessage = { ...assistantMessage, metadata: { parentId: 'user-1' } }
      const error = queued
        ? { name: 'Error', message: 'context window exceeded', stack: null }
        : { name: 'Error', message: 'invalid_api_key', statusCode: 401, stack: null }
      const emitError = (attemptId = execution.attemptId, userMessageId = queued ? 'user-1' : undefined) => {
        mocks.streamListeners
          .get('ai.stream.error')
          ?.forEach((listener) =>
            listener({ topicId: 'agent-session:session-1', ...execution, attemptId, userMessageId, error })
          )
      }
      const emitPassiveErrors = () => {
        for (let attemptId = 100; attemptId < 356; attemptId++) emitError(attemptId, 'other-window-user')
      }
      await act(async () => emitPassiveErrors())
      expect(toast.getToastQueue().toasts).toEqual([])
      let send!: Promise<boolean>
      await act(async () => {
        send = result.current.sendMessage(
          { text: 'ordinary message' },
          queued
            ? {
                body: {
                  agentId: 'agent-1',
                  sessionId: 'session-1',
                  userMessageParts: [{ type: 'file', mediaType: 'text/plain', url: 'file:///fixture.txt' }]
                }
              }
            : undefined
        )
      })
      if (beforeAck) {
        await act(async () => emitError())
        expect(toast.getToastQueue().toasts).toEqual([])
      }
      const ack: AiStreamOpenResponse = queued
        ? {
            mode: 'injected',
            activeExecutions: beforeAck ? [] : [{ ...execution, attemptId: 1, anchorMessageId: 'old-assistant' }],
            reservedMessages: [{ id: 'user-1', role: 'user', parts: [] }]
          }
        : { mode: 'started', activeExecutions: [execution], reservedMessages: [message] }
      await act(async () => {
        acknowledge(ack)
        expect(await send).toBe(true)
      })
      if (!beforeAck)
        await act(async () => {
          emitPassiveErrors()
          emitError()
        })
      await waitFor(() => expect(toast.getToastQueue().toasts).toHaveLength(1))
      const notification = toast.getToastQueue().toasts[0]
      expect(notification).toMatchObject({ key: 'error:agent-session:session-1:assistant-1', type: 'warning' })
      expect(notification.details).toContain(error.message)
      expect(notification.action).toBeDefined()
      if (queued) {
        await act(async () => notification.action!.onClick())
        expect(mocks.runSlashCommand).toHaveBeenCalledWith({ sessionId: 'session-1', text: '/compact' })
        expect(mocks.streamOpen).toHaveBeenCalledTimes(1)
      }
      toast.closeToast(notification.key)
      await act(async () => {
        mocks.controllerOptions.mock.lastCall?.[0]?.onAccepted(ack, { text: '' })
        emitError()
        mocks.useTopicCompletion.mock.lastCall?.[2](execution.executionId, {
          attemptId: execution.attemptId,
          message: { ...message, parts: [{ type: 'data-error', data: error }] },
          isError: true,
          isAbort: false
        })
        if (queued) emitError(3)
      })
      expect(toast.getToastQueue().toasts).toEqual([])
    }
  )

  it.each(['success', 'paused', 'scope-change'] as const)(
    'releases queued-message ownership after %s',
    async (outcome) => {
      const topicId = 'agent-session:session-1'
      const { result, rerender } = renderHook(({ scope }) => useConversationErrorToasts(scope), {
        initialProps: { scope: topicId }
      })
      const identity = {
        topicId,
        executionId: 'provider::model',
        userMessageId: 'queued-user',
        anchorMessageId: 'queued-assistant'
      }
      await act(async () => {
        result.current.track([], [{ id: 'queued-user', role: 'user', parts: [] }])
      })
      if (outcome === 'scope-change') {
        rerender({ scope: 'agent-session:session-2' })
        rerender({ scope: topicId })
      } else {
        await act(async () => {
          mocks.streamListeners
            .get('ai.stream.done')
            ?.forEach((listener) => listener({ ...identity, attemptId: 2, status: outcome }))
        })
      }
      await act(async () => {
        mocks.streamListeners.get('ai.stream.error')?.forEach((listener) =>
          listener({
            ...identity,
            attemptId: 3,
            error: { name: 'Error', message: 'context window exceeded', stack: null }
          })
        )
      })
      expect(toast.getToastQueue().toasts).toEqual([])
    }
  )

  it.each([
    { outcome: 'success', dismiss: false },
    { outcome: 'failure', dismiss: false },
    { outcome: 'declined', dismiss: false },
    { outcome: 'failure', dismiss: true }
  ])(
    'settles compact recovery from the command receipt ($outcome, dismiss: $dismiss)',
    async ({ outcome, dismiss }) => {
      const { useConversationTurnController } = await vi.importActual<typeof TurnControllerModule>(
        '@renderer/hooks/useConversationTurnController'
      )
      mocks.controllerOptions.mockImplementation(useConversationTurnController)
      mocks.streamOpen.mockRejectedValueOnce(new Error('context window exceeded'))
      const { result } = renderHook(() =>
        useAgentChatRuntimeState({
          sessionId: 'session-1',
          agentType: 'claude-code',
          sessionMessagesEnabled: true,
          reservedMessages: []
        })
      )
      await act(async () => {
        expect(await result.current.sendMessage({ text: 'ordinary message' })).toBe(false)
      })
      const original = toast.getToastQueue().toasts[0]
      const receipt = Promise.withResolvers<{ accepted: boolean }>()
      mocks.runSlashCommand.mockReturnValueOnce(receipt.promise)
      let recovery!: Promise<void>
      await act(async () => {
        recovery = Promise.resolve(original.action!.onClick())
      })
      expect(mocks.runSlashCommand).toHaveBeenCalledWith({ sessionId: 'session-1', text: '/compact' })
      expect(mocks.streamOpen).toHaveBeenCalledTimes(1)
      expect(toast.getToastQueue().toasts[0]).toMatchObject({ key: original.key, type: 'loading' })
      if (dismiss) toast.closeToast(original.key)
      await act(async () => {
        if (outcome === 'failure') receipt.reject(new Error('compact execution failed'))
        else receipt.resolve({ accepted: outcome === 'success' })
        await recovery
      })
      if (dismiss || outcome === 'declined') expect(toast.getToastQueue().toasts).toEqual([])
      else {
        expect(toast.getToastQueue().toasts).toEqual([
          expect.objectContaining({ key: original.key, type: outcome === 'success' ? 'success' : 'error' })
        ])
      }
    }
  )

  it('settles concurrent model retries independently through the shared recovery waiter', async () => {
    const executions: ActiveExecution[] = [
      { executionId: 'provider::a', attemptId: 3 },
      { executionId: 'provider::b', attemptId: 4 }
    ]
    const { result } = renderHook(() =>
      useConversationErrorToasts('topic-1', {
        retry: async (_message, modelId) => {
          result.current.track(executions.filter((execution) => execution.executionId === modelId))
        }
      })
    )
    for (const execution of executions) {
      await act(async () => {
        const message: CherryUIMessage = {
          ...assistantMessage,
          id: execution.executionId,
          metadata: { parentId: 'user-1' }
        }
        const failedExecution = { ...execution, attemptId: execution.attemptId - 2, anchorMessageId: message.id }
        mocks.streamListeners.get('ai.stream.error')?.forEach((listener) =>
          listener({
            topicId: 'topic-1',
            ...failedExecution,
            error: { name: 'Error', message: 'fetch failed', stack: null }
          })
        )
        result.current.track([failedExecution], [message])
      })
    }
    const originals = [...toast.getToastQueue().toasts]
    const recoveries: Promise<void>[] = []
    for (const original of originals) {
      await act(async () => {
        recoveries.push(Promise.resolve(original.action!.onClick()))
      })
    }
    expect(toast.getToastQueue().toasts.map(({ type }) => type)).toEqual(['loading', 'loading'])
    await act(async () => {
      mocks.streamListeners
        .get('ai.stream.done')
        ?.forEach((listener) => listener({ topicId: 'topic-1', ...executions[1], status: 'success' }))
      await recoveries[1]
    })
    expect(toast.getToastQueue().toasts.map(({ key, type }) => ({ key, type }))).toEqual([
      { key: originals[0].key, type: 'loading' },
      { key: originals[1].key, type: 'success' }
    ])
    await act(async () => {
      mocks.streamListeners.get('ai.stream.error')?.forEach((listener) =>
        listener({
          topicId: 'topic-1',
          ...executions[0],
          error: { name: 'Error', message: 'retry failed', stack: null }
        })
      )
      await recoveries[0]
    })
    expect(toast.getToastQueue().toasts.map(({ key, type }) => ({ key, type }))).toEqual([
      { key: originals[0].key, type: 'error' },
      { key: originals[1].key, type: 'success' }
    ])
  })

  it('keeps busy retry available when the terminal event precedes acknowledgement', async () => {
    const retry = vi.fn(async () => {})
    // Model-less local agents report `runtime:<agentId>` execution ids (no provider
    // model identity), and the terminal busy event carries only the assistant anchor.
    // Retry must survive both the missing provider identity and the later tracking
    // call that replaces the event payload with the reserved assistant row.
    const { result } = renderHook(() => useConversationErrorToasts('topic-1', { retry }))
    await act(async () => {
      mocks.streamListeners.get('ai.stream.error')?.forEach((listener) =>
        listener({
          topicId: 'topic-1',
          executionId: 'runtime:agent-1',
          attemptId: 7,
          userMessageId: 'user-1',
          anchorMessageId: 'assistant-1',
          error: { name: 'Error', message: 'another turn is already in progress', stack: null }
        })
      )
    })
    await act(async () => {
      result.current.track(
        [{ executionId: 'runtime:agent-1', attemptId: 7, anchorMessageId: 'assistant-1' }],
        [{ id: 'assistant-1', role: 'assistant', parts: [] }]
      )
    })
    await waitFor(() => expect(toast.getToastQueue().toasts.at(-1)?.action).toBeDefined())
  })

  it('retains the exact failed payload across a blocked retry', async () => {
    renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )
    const failed = new Error('another turn is already in progress')
    const input = { text: 'hello' }
    await act(async () => {
      await mocks.controllerOptions.mock.lastCall![0].onError(failed, input)
    })
    // No provider model id is configured, yet the busy toast must still offer Retry.
    const notification = toast.getToastQueue().toasts.at(-1)
    expect(notification?.action).toBeDefined()
    // A blocked retry must surface the controller's actual blocked reason
    // (`throwOnError`), not an invented busy error, and must not evict the
    // cached payload: the next click resubmits the same parts.
    mocks.sendTurn.mockRejectedValueOnce(new Error('Workspace access is required before sending'))
    await act(async () => {
      await notification!.action!.onClick()
    })
    // The blocked retry rebuilds this same toast under its key with the
    // actual blocked reason; the visible replacement must still offer Retry.
    const rebuilt = toast.getToastQueue().toasts.at(-1)
    expect(rebuilt?.key).toBe(notification?.key)
    expect(rebuilt?.title).toBe('Workspace access is required before sending')
    expect(rebuilt?.action).toBeDefined()
    mocks.sendTurn.mockResolvedValueOnce(true)
    await act(async () => {
      await rebuilt!.action!.onClick()
    })
    expect(mocks.sendTurn).toHaveBeenCalledTimes(2)
    expect(mocks.sendTurn.mock.calls[0][0]).toMatchObject({ text: 'hello' })
    expect(mocks.sendTurn.mock.calls[0][1]).toEqual({ throwOnError: true })
    expect(mocks.sendTurn.mock.calls[1][0]).toMatchObject({ text: 'hello' })
    expect(mocks.sendTurn.mock.calls[1][1]).toEqual({ throwOnError: true })
  })

  it('does not resolve a busy retry anchor from an acknowledgement of another session', async () => {
    const { rerender } = renderHook(
      ({ sessionId }) => useAgentChatRuntimeState({ sessionId, sessionMessagesEnabled: true, reservedMessages: [] }),
      { initialProps: { sessionId: 'session-1' } }
    )
    const userAId = '01900000-0000-7000-8000-00000000000a'
    const userRowA = {
      id: userAId,
      role: 'user',
      parts: [{ type: 'text', text: 'continue' }]
    } as unknown as CherryUIMessage
    const assistantA = { id: 'assistant-a', role: 'assistant', parts: [] } as unknown as CherryUIMessage
    const executionA = { executionId: 'runtime:agent-1', attemptId: 1, anchorMessageId: 'assistant-a' }
    // Session A acknowledges "continue" and caches its persisted row skeleton.
    await act(async () => {
      await mocks.controllerOptions.mock.lastCall![0].onAccepted(
        { mode: 'started', activeExecutions: [executionA], reservedMessages: [userRowA, assistantA] },
        { text: 'continue' }
      )
    })
    // The hook stays mounted across the switch to session B, whose history has
    // no such row. A same-text busy rejection there must not borrow A's row id.
    rerender({ sessionId: 'session-2' })
    await act(async () => {
      await mocks.controllerOptions.mock.lastCall![0].onError(new Error('another turn is already in progress'), {
        text: 'continue'
      })
    })
    const notification = toast.getToastQueue().toasts.at(-1)
    expect(notification?.action).toBeDefined()
    await act(async () => {
      await notification!.action!.onClick()
    })
    expect(mocks.sendTurn).toHaveBeenCalledTimes(1)
    const body = (mocks.sendTurn.mock.calls[0][0] as { options?: { body?: Record<string, unknown> } }).options?.body
    expect(body?.resendUnsentMessageId).toBeUndefined()
    expect(body?.userMessageParts).toEqual([{ type: 'text', text: 'continue' }])
  })

  it('inherits frozen turnOptions when retrying a terminal failure from history', async () => {
    renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )
    const onTopicFinish = mocks.useTopicCompletion.mock.lastCall?.[2]
    expect(onTopicFinish).toBeDefined()
    const userAId = '01900000-0000-7000-8000-00000000000a'
    const userRowA = {
      id: userAId,
      role: 'user',
      parts: [{ type: 'text', text: 'hello' }]
    } as unknown as CherryUIMessage
    const assistantA = {
      id: 'assistant-a',
      role: 'assistant',
      parts: [],
      metadata: {
        parentId: userAId,
        turnOptions: { reasoningEffort: 'high', serviceTier: 'flex', fastMode: true }
      }
    } as unknown as CherryUIMessage
    const executionA = { executionId: 'runtime:agent-1', attemptId: 1, anchorMessageId: 'assistant-a' }
    await act(async () => {
      await mocks.controllerOptions.mock.lastCall![0].onAccepted(
        { mode: 'started', activeExecutions: [executionA], reservedMessages: [userRowA, assistantA] },
        { text: 'hello' }
      )
    })
    // A terminal provider failure (no stored submit payload): Retry rebuilds
    // from the persisted row, which must carry the frozen turn controls
    // instead of falling back to the agent defaults in Main.
    await act(async () => {
      onTopicFinish(executionA.executionId, {
        attemptId: 1,
        userMessageId: userAId,
        message: {
          ...assistantA,
          parts: [{ type: 'data-error', data: { name: 'Error', message: 'fetch failed: connection reset' } }]
        },
        isError: true,
        isAbort: false
      })
    })
    const notification = toast.getToastQueue().toasts.at(-1)
    expect(notification?.action).toBeDefined()
    await act(async () => {
      await notification!.action!.onClick()
    })
    expect(mocks.sendTurn).toHaveBeenCalledTimes(1)
    expect(mocks.sendTurn.mock.calls[0][0]).toMatchObject({
      text: 'hello',
      options: {
        body: {
          reasoningEffort: 'high',
          serviceTier: 'flex',
          fastMode: true,
          userMessageParts: [{ type: 'text', text: 'hello' }],
          resendUnsentMessageId: userAId
        }
      }
    })
  })

  it('recovers a busy retry from the admission acknowledgement when history has not loaded the row', async () => {
    renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )
    const userRow = {
      id: 'user-9',
      role: 'user',
      parts: [
        { type: 'text', text: 'hello ack' },
        { type: 'file', mediaType: 'text/plain', url: 'file:///fixture.txt' }
      ]
    } as unknown as CherryUIMessage
    const execution = { executionId: 'runtime:agent-1', attemptId: 7, anchorMessageId: 'assistant-9' }
    // Admission caches the authoritative persisted skeletons even though the
    // follow-up history refresh never lands the user row (history still holds
    // only the default assistant message below).
    await act(async () => {
      await mocks.controllerOptions.mock.lastCall![0].onAccepted(
        {
          mode: 'started',
          activeExecutions: [execution],
          reservedMessages: [userRow, { id: 'assistant-9', role: 'assistant', parts: [] }]
        },
        { text: 'hello ack' }
      )
    })
    // The native runtime rejects the admitted turn as busy. The terminal event
    // carries the persisted user row id while history still lacks the row.
    await act(async () => {
      mocks.streamListeners.get('ai.stream.error')?.forEach((listener) =>
        listener({
          topicId: 'agent-session:session-1',
          ...execution,
          userMessageId: 'user-9',
          error: {
            name: 'RequestError',
            message: 'RequestError -32600: another turn is already in progress',
            stack: null,
            code: -32600,
            data: { code: 'turn.agent_busy' }
          }
        })
      )
    })
    const notification = toast.getToastQueue().toasts.at(-1)
    expect(notification?.action).toBeDefined()
    await act(async () => {
      await notification!.action!.onClick()
    })
    expect(mocks.sendTurn).toHaveBeenCalledTimes(1)
    expect(mocks.sendTurn.mock.calls[0][0]).toMatchObject({
      text: 'hello ack',
      options: { body: { userMessageParts: userRow.parts } }
    })
  })

  it('names the persisted row on busy retry so Main reuses it instead of duplicating it', async () => {
    renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )
    const userId = '01900000-0000-7000-8000-000000000009'
    const userRow = {
      id: userId,
      role: 'user',
      parts: [
        { type: 'text', text: 'hello ack' },
        { type: 'file', mediaType: 'text/plain', url: 'file:///fixture.txt' }
      ]
    } as unknown as CherryUIMessage
    const execution = { executionId: 'runtime:agent-1', attemptId: 7, anchorMessageId: 'assistant-9' }
    await act(async () => {
      await mocks.controllerOptions.mock.lastCall![0].onAccepted(
        {
          mode: 'started',
          activeExecutions: [execution],
          reservedMessages: [userRow, { id: 'assistant-9', role: 'assistant', parts: [] }]
        },
        { text: 'hello ack' }
      )
    })
    await act(async () => {
      mocks.streamListeners.get('ai.stream.error')?.forEach((listener) =>
        listener({
          topicId: 'agent-session:session-1',
          ...execution,
          userMessageId: userId,
          error: {
            name: 'RequestError',
            message: 'RequestError -32600: another turn is already in progress',
            stack: null,
            code: -32600,
            data: { code: 'turn.agent_busy' }
          }
        })
      )
    })
    const notification = toast.getToastQueue().toasts.at(-1)
    expect(notification?.action).toBeDefined()
    await act(async () => {
      await notification!.action!.onClick()
    })
    expect(mocks.sendTurn).toHaveBeenCalledTimes(1)
    expect(mocks.sendTurn.mock.calls[0][0]).toMatchObject({
      text: 'hello ack',
      options: { body: { userMessageParts: userRow.parts, resendUnsentMessageId: userId } }
    })
  })

  it('reuses the busy-rejected retry row when a rebuilt toast retries again (A → B chain)', async () => {
    renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )
    const onTopicFinish = mocks.useTopicCompletion.mock.lastCall?.[2]
    expect(onTopicFinish).toBeDefined()
    const userAId = '01900000-0000-7000-8000-00000000000a'
    const userBId = '01900000-0000-7000-8000-00000000000b'
    const userRowA = {
      id: userAId,
      role: 'user',
      parts: [{ type: 'text', text: 'hello' }]
    } as unknown as CherryUIMessage
    const assistantA = { id: 'assistant-a', role: 'assistant', parts: [] } as unknown as CherryUIMessage
    const userRowB = {
      id: userBId,
      role: 'user',
      parts: [{ type: 'text', text: 'hello' }]
    } as unknown as CherryUIMessage
    const assistantB = { id: 'assistant-b', role: 'assistant', parts: [] } as unknown as CherryUIMessage
    const executionA = { executionId: 'runtime:agent-1', attemptId: 1, anchorMessageId: 'assistant-a' }
    const executionB = { executionId: 'runtime:agent-1', attemptId: 2, anchorMessageId: 'assistant-b' }

    // A was admitted, then failed with a network interruption: its toast
    // offers Retry anchored to A's persisted user row.
    await act(async () => {
      await mocks.controllerOptions.mock.lastCall![0].onAccepted(
        { mode: 'started', activeExecutions: [executionA], reservedMessages: [userRowA, assistantA] },
        { text: 'hello' }
      )
    })
    await act(async () => {
      onTopicFinish(executionA.executionId, {
        attemptId: 1,
        userMessageId: userAId,
        message: {
          ...assistantA,
          parts: [{ type: 'data-error', data: { name: 'Error', message: 'fetch failed: connection reset' } }]
        },
        isError: true,
        isAbort: false
      })
    })
    const firstToast = toast.getToastQueue().toasts.at(-1)
    expect(firstToast?.action).toBeDefined()

    // First Retry fresh-sends B (A was admitted); Main persists B, then the
    // native runtime busy-rejects it. The rebuilt toast reuses the original
    // Retry callback/message, so it must still learn B's row.
    mocks.sendTurn.mockImplementation(async (input) => {
      await mocks.controllerOptions.mock.lastCall![0].onAccepted(
        { mode: 'started', activeExecutions: [executionB], reservedMessages: [userRowB, assistantB] },
        input
      )
      return true
    })
    let firstRetry: Promise<void> | undefined
    await act(async () => {
      firstRetry = Promise.resolve(firstToast!.action!.onClick())
    })
    await waitFor(() => expect(mocks.sendTurn).toHaveBeenCalledTimes(1))
    await act(async () => {
      onTopicFinish(executionB.executionId, {
        attemptId: 2,
        userMessageId: userBId,
        message: {
          ...assistantB,
          parts: [
            {
              type: 'data-error',
              data: {
                name: 'RequestError',
                message: 'RequestError -32600: another turn is already in progress',
                code: -32600,
                data: { code: 'turn.agent_busy' }
              }
            }
          ]
        },
        isError: true,
        isAbort: false
      })
    })
    await act(async () => {
      await firstRetry
    })

    // Second Retry (from the rebuilt toast) names B's persisted row so Main
    // reuses it in place instead of appending a third user row.
    mocks.sendTurn.mockResolvedValue(true)
    const rebuiltToast = toast.getToastQueue().toasts.at(-1)
    expect(rebuiltToast?.action).toBeDefined()
    await act(async () => {
      await rebuiltToast!.action!.onClick()
    })
    expect(mocks.sendTurn).toHaveBeenCalledTimes(2)
    expect(mocks.sendTurn.mock.calls[0][0]).toMatchObject({
      text: 'hello',
      options: { body: { resendUnsentMessageId: userAId } }
    })
    expect(mocks.sendTurn.mock.calls[1][0]).toMatchObject({
      text: 'hello',
      options: {
        body: { userMessageParts: [{ type: 'text', text: 'hello' }], resendUnsentMessageId: userBId }
      }
    })
  })

  it('does not let an unrelated completion consume a queued retry identity', async () => {
    renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )
    const onTopicFinish = mocks.useTopicCompletion.mock.lastCall?.[2]
    expect(onTopicFinish).toBeDefined()
    const userAId = '01900000-0000-7000-8000-00000000000a'
    const userBId = '01900000-0000-7000-8000-00000000000b'
    const userRowA = {
      id: userAId,
      role: 'user',
      parts: [{ type: 'text', text: 'hello' }]
    } as unknown as CherryUIMessage
    const assistantA = { id: 'assistant-a', role: 'assistant', parts: [] } as unknown as CherryUIMessage
    const userRowB = {
      id: userBId,
      role: 'user',
      parts: [{ type: 'text', text: 'hello' }]
    } as unknown as CherryUIMessage
    const assistantB = { id: 'assistant-b', role: 'assistant', parts: [] } as unknown as CherryUIMessage
    const executionA = { executionId: 'runtime:agent-1', attemptId: 1, anchorMessageId: 'assistant-a' }
    const executionX = { executionId: 'runtime:agent-1', attemptId: 9, anchorMessageId: 'assistant-x' }

    // A was admitted, then failed with a network interruption: its toast
    // offers Retry anchored to A's persisted user row.
    await act(async () => {
      await mocks.controllerOptions.mock.lastCall![0].onAccepted(
        { mode: 'started', activeExecutions: [executionA], reservedMessages: [userRowA, assistantA] },
        { text: 'hello' }
      )
    })
    await act(async () => {
      onTopicFinish(executionA.executionId, {
        attemptId: 1,
        userMessageId: userAId,
        message: {
          ...assistantA,
          parts: [{ type: 'data-error', data: { name: 'Error', message: 'fetch failed: connection reset' } }]
        },
        isError: true,
        isAbort: false
      })
    })
    const firstToast = toast.getToastQueue().toasts.at(-1)
    expect(firstToast?.action).toBeDefined()

    // First Retry is queued behind the still-running X: Main persists only
    // the user row B (no assistant row or attempt yet) and admits it later.
    mocks.sendTurn.mockImplementation(async (input) => {
      await mocks.controllerOptions.mock.lastCall![0].onAccepted(
        { mode: 'started', activeExecutions: [executionX], reservedMessages: [userRowB] },
        input
      )
      return true
    })
    let firstRetry: Promise<void> | undefined
    await act(async () => {
      firstRetry = Promise.resolve(firstToast!.action!.onClick())
    })
    await waitFor(() => expect(mocks.sendTurn).toHaveBeenCalledTimes(1))

    // X completes first. Its completion must not consume the queued retry's
    // identity, or B's later busy rejection cannot be recorded for the
    // rebuilt toast (which reuses A's callback).
    await act(async () => {
      onTopicFinish(executionX.executionId, {
        attemptId: 9,
        userMessageId: 'user-x',
        message: { id: 'assistant-x', role: 'assistant', parts: [] } as unknown as CherryUIMessage,
        isError: false,
        isAbort: false
      })
    })
    await act(async () => {
      onTopicFinish('runtime:agent-1', {
        attemptId: 3,
        userMessageId: userBId,
        message: {
          ...assistantB,
          parts: [
            {
              type: 'data-error',
              data: {
                name: 'RequestError',
                message: 'RequestError -32600: another turn is already in progress',
                code: -32600,
                data: { code: 'turn.agent_busy' }
              }
            }
          ]
        },
        isError: true,
        isAbort: false
      })
    })
    await act(async () => {
      await firstRetry
    })

    // Second Retry (from the rebuilt toast) names B's persisted row so Main
    // reuses it in place instead of appending a duplicate user row.
    mocks.sendTurn.mockResolvedValue(true)
    const rebuiltToast = toast.getToastQueue().toasts.at(-1)
    expect(rebuiltToast?.action).toBeDefined()
    await act(async () => {
      await rebuiltToast!.action!.onClick()
    })
    expect(mocks.sendTurn).toHaveBeenCalledTimes(2)
    expect(mocks.sendTurn.mock.calls[0][0]).toMatchObject({
      text: 'hello',
      options: { body: { resendUnsentMessageId: userAId } }
    })
    expect(mocks.sendTurn.mock.calls[1][0]).toMatchObject({
      text: 'hello',
      options: {
        body: { userMessageParts: [{ type: 'text', text: 'hello' }], resendUnsentMessageId: userBId }
      }
    })
  })

  it('keeps the retry row when the busy terminal event precedes the send acknowledgement', async () => {
    renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )
    const onTopicFinish = mocks.useTopicCompletion.mock.lastCall?.[2]
    expect(onTopicFinish).toBeDefined()
    const userAId = '01900000-0000-7000-8000-00000000000a'
    const userBId = '01900000-0000-7000-8000-00000000000b'
    const userRowA = {
      id: userAId,
      role: 'user',
      parts: [{ type: 'text', text: 'hello' }]
    } as unknown as CherryUIMessage
    const userRowB = {
      id: userBId,
      role: 'user',
      parts: [{ type: 'text', text: 'hello' }]
    } as unknown as CherryUIMessage
    const assistantB = { id: 'assistant-b', role: 'assistant', parts: [] } as unknown as CherryUIMessage
    const executionB = { executionId: 'runtime:agent-1', attemptId: 2, anchorMessageId: 'assistant-b' }

    // Admission caches A's persisted row, then a submit failure caches the exact
    // payload under a busy-retry recovery anchor (the stored-entry Retry path).
    await act(async () => {
      await mocks.controllerOptions.mock.lastCall![0].onAccepted(
        {
          mode: 'started',
          activeExecutions: [{ executionId: 'runtime:agent-1', attemptId: 1, anchorMessageId: 'assistant-a' }],
          reservedMessages: [userRowA, { id: 'assistant-a', role: 'assistant', parts: [] }]
        },
        { text: 'hello' }
      )
    })
    await act(async () => {
      await mocks.controllerOptions.mock.lastCall![0].onError(new Error('another turn is already in progress'), {
        text: 'hello'
      })
    })
    const firstToast = toast.getToastQueue().toasts.at(-1)
    expect(firstToast?.action).toBeDefined()

    // The terminal busy event for B arrives before the send acknowledgement
    // resolves: it replaces the cached entry under the original toast anchor
    // with B's persisted row, and the acknowledgement must not delete it.
    mocks.sendTurn.mockImplementation(async (input) => {
      await mocks.controllerOptions.mock.lastCall![0].onAccepted(
        { mode: 'started', activeExecutions: [executionB], reservedMessages: [userRowB, assistantB] },
        input
      )
      onTopicFinish(executionB.executionId, {
        attemptId: 2,
        userMessageId: userBId,
        message: {
          ...assistantB,
          parts: [
            {
              type: 'data-error',
              data: {
                name: 'RequestError',
                message: 'RequestError -32600: another turn is already in progress',
                code: -32600,
                data: { code: 'turn.agent_busy' }
              }
            }
          ]
        },
        isError: true,
        isAbort: false
      })
      return true
    })
    let firstRetry: Promise<void> | undefined
    await act(async () => {
      firstRetry = Promise.resolve(firstToast!.action!.onClick())
    })
    await act(async () => {
      await firstRetry
    })

    mocks.sendTurn.mockResolvedValue(true)
    const rebuiltToast = toast.getToastQueue().toasts.at(-1)
    expect(rebuiltToast?.action).toBeDefined()
    await act(async () => {
      await rebuiltToast!.action!.onClick()
    })
    expect(mocks.sendTurn).toHaveBeenCalledTimes(2)
    expect(mocks.sendTurn.mock.calls[0][0]).toMatchObject({
      text: 'hello',
      options: { body: { resendUnsentMessageId: userAId } }
    })
    expect(mocks.sendTurn.mock.calls[1][0]).toMatchObject({
      text: 'hello',
      options: {
        body: { userMessageParts: [{ type: 'text', text: 'hello' }], resendUnsentMessageId: userBId }
      }
    })
  })

  it('does not let an unrelated busy finish before the ack redirect a retry to another input', async () => {
    renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )
    const onTopicFinish = mocks.useTopicCompletion.mock.lastCall?.[2]
    expect(onTopicFinish).toBeDefined()
    const userAId = '01900000-0000-7000-8000-00000000000a'
    const userBId = '01900000-0000-7000-8000-00000000000b'
    const userXId = '01900000-0000-7000-8000-00000000000c'
    const busyParts = [
      {
        type: 'data-error',
        data: {
          name: 'RequestError',
          message: 'RequestError -32600: another turn is already in progress',
          code: -32600,
          data: { code: 'turn.agent_busy' }
        }
      }
    ]
    const userRowA = {
      id: userAId,
      role: 'user',
      parts: [{ type: 'text', text: 'hello' }]
    } as unknown as CherryUIMessage
    const userRowB = {
      id: userBId,
      role: 'user',
      parts: [{ type: 'text', text: 'hello' }]
    } as unknown as CherryUIMessage
    const assistantB = { id: 'assistant-b', role: 'assistant', parts: [] } as unknown as CherryUIMessage
    const executionB = { executionId: 'runtime:agent-1', attemptId: 2, anchorMessageId: 'assistant-b' }

    await act(async () => {
      await mocks.controllerOptions.mock.lastCall![0].onAccepted(
        {
          mode: 'started',
          activeExecutions: [{ executionId: 'runtime:agent-1', attemptId: 1, anchorMessageId: 'assistant-a' }],
          reservedMessages: [userRowA, { id: 'assistant-a', role: 'assistant', parts: [] }]
        },
        { text: 'hello' }
      )
    })
    await act(async () => {
      await mocks.controllerOptions.mock.lastCall![0].onError(new Error('another turn is already in progress'), {
        text: 'hello'
      })
    })
    const firstToast = toast.getToastQueue().toasts.at(-1)
    expect(firstToast?.action).toBeDefined()

    // Retry A while X is still active: X finishes busy before A's retry ack
    // binds B. That early completion must not associate A's payload with X;
    // the ack then binds B and B's own later busy rejection is the one the
    // rebuilt toast must name.
    mocks.sendTurn.mockImplementation(async (input) => {
      onTopicFinish('runtime:agent-1', {
        attemptId: 9,
        userMessageId: userXId,
        message: {
          id: 'assistant-x',
          role: 'assistant',
          parts: busyParts
        } as unknown as CherryUIMessage,
        isError: true,
        isAbort: false
      })
      await mocks.controllerOptions.mock.lastCall![0].onAccepted(
        { mode: 'started', activeExecutions: [executionB], reservedMessages: [userRowB, assistantB] },
        input
      )
      return true
    })
    let firstRetry: Promise<void> | undefined
    await act(async () => {
      firstRetry = Promise.resolve(firstToast!.action!.onClick())
    })
    await act(async () => {
      onTopicFinish(executionB.executionId, {
        attemptId: 2,
        userMessageId: userBId,
        message: { ...assistantB, parts: busyParts },
        isError: true,
        isAbort: false
      })
    })
    await act(async () => {
      await firstRetry
    })

    mocks.sendTurn.mockResolvedValue(true)
    const rebuiltToast = toast.getToastQueue().toasts.at(-1)
    expect(rebuiltToast?.action).toBeDefined()
    await act(async () => {
      await rebuiltToast!.action!.onClick()
    })
    expect(mocks.sendTurn).toHaveBeenCalledTimes(2)
    expect(mocks.sendTurn.mock.calls[0][0]).toMatchObject({
      text: 'hello',
      options: { body: { resendUnsentMessageId: userAId } }
    })
    expect(mocks.sendTurn.mock.calls[1][0]).toMatchObject({
      text: 'hello',
      options: {
        body: { userMessageParts: [{ type: 'text', text: 'hello' }], resendUnsentMessageId: userBId }
      }
    })
  })

  it('reconciles a busy terminal that precedes the ack against the admitted identity', async () => {
    renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )
    const onTopicFinish = mocks.useTopicCompletion.mock.lastCall?.[2]
    expect(onTopicFinish).toBeDefined()
    const userBId = '01900000-0000-7000-8000-00000000000b'
    const userRowB = {
      id: userBId,
      role: 'user',
      parts: [{ type: 'text', text: 'hello stash' }]
    } as unknown as CherryUIMessage
    const assistantB = { id: 'assistant-b', role: 'assistant', parts: [] } as unknown as CherryUIMessage
    const executionB = { executionId: 'runtime:agent-1', attemptId: 2, anchorMessageId: 'assistant-b' }

    // No persisted row is known for this input, so the Retry starts unbound:
    // only the ack can prove which busy terminal was its own.
    await act(async () => {
      await mocks.controllerOptions.mock.lastCall![0].onError(new Error('another turn is already in progress'), {
        text: 'hello stash'
      })
    })
    const firstToast = toast.getToastQueue().toasts.at(-1)
    expect(firstToast?.action).toBeDefined()

    mocks.sendTurn.mockImplementation(async (input) => {
      onTopicFinish(executionB.executionId, {
        attemptId: 2,
        userMessageId: userBId,
        message: {
          ...assistantB,
          parts: [
            {
              type: 'data-error',
              data: {
                name: 'RequestError',
                message: 'RequestError -32600: another turn is already in progress',
                code: -32600,
                data: { code: 'turn.agent_busy' }
              }
            }
          ]
        },
        isError: true,
        isAbort: false
      })
      await mocks.controllerOptions.mock.lastCall![0].onAccepted(
        { mode: 'started', activeExecutions: [executionB], reservedMessages: [userRowB, assistantB] },
        input
      )
      return true
    })
    let firstRetry: Promise<void> | undefined
    await act(async () => {
      firstRetry = Promise.resolve(firstToast!.action!.onClick())
    })
    await act(async () => {
      await firstRetry
    })

    mocks.sendTurn.mockResolvedValue(true)
    const rebuiltToast = toast.getToastQueue().toasts.at(-1)
    expect(rebuiltToast?.action).toBeDefined()
    await act(async () => {
      await rebuiltToast!.action!.onClick()
    })
    expect(mocks.sendTurn).toHaveBeenCalledTimes(2)
    expect(mocks.sendTurn.mock.calls[0][0].options?.body?.resendUnsentMessageId).toBeUndefined()
    expect(mocks.sendTurn.mock.calls[1][0]).toMatchObject({
      text: 'hello stash',
      options: {
        body: { userMessageParts: [{ type: 'text', text: 'hello stash' }], resendUnsentMessageId: userBId }
      }
    })
  })

  it('does not route a post-admission refresh failure through submit recovery', async () => {
    renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )
    const options = mocks.controllerOptions.mock.lastCall![0]
    mocks.refreshReservedMessages.mockRejectedValueOnce(new Error('history refresh failed'))
    const before = toast.getToastQueue().toasts.length
    await act(async () => {
      await options.onAccepted(
        { mode: 'started', activeExecutions: [], reservedMessages: [assistantMessage] },
        { text: 'hello' }
      )
    })
    expect(toast.getToastQueue().toasts.length).toBe(before)
  })

  it('reads a live manual Agent answer while excluding autonomous turns', async () => {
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
    renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )
    const onUpdate = mocks.useTopicSpeech.mock.calls[0]?.[3]
    await act(async () => {
      onUpdate?.('provider::model', {
        type: 'snapshot',
        attemptId: 8,
        message: {
          ...assistantMessage,
          id: 'background',
          parts: [{ type: 'text', text: 'Background.' }],
          metadata: { turnOrigin: { kind: 'background-work' } }
        }
      })
      onUpdate?.('provider::model', {
        type: 'snapshot',
        attemptId: 9,
        message: {
          ...assistantMessage,
          id: 'manual',
          partIds: ['hidden', 'text'],
          parts: [
            { type: 'reasoning', text: 'Secret.' },
            { type: 'text', text: 'Manual' }
          ]
        }
      })
      onUpdate?.('provider::model', {
        type: 'text-append',
        messageId: 'manual',
        attemptId: 9,
        partId: 'text',
        offset: 6,
        text: ' answer. '
      })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(spoken).toEqual(['Manual answer.'])
    await coordinator.setEnabled(true)
    await coordinator.setEnabled(false)
  })

  it('wires auto-read to overlay finish without taking over the terminal refresh handoff', () => {
    renderHook(() =>
      useAgentChatRuntimeState({
        sessionId: 'session-1',
        sessionMessagesEnabled: true,
        reservedMessages: []
      })
    )

    const onFinish = mocks.useTopicCompletion.mock.calls[0]?.[2]
    expect(onFinish).toEqual(expect.any(Function))
    const completed = {
      ...assistantMessage,
      parts: [{ type: 'text', text: 'final answer' }]
    } as CherryUIMessage
    act(() => {
      onFinish?.('provider::model', {
        attemptId: 4,
        message: completed,
        isAbort: false,
        isError: false
      })
    })

    expect(mocks.autoReadConsume).toHaveBeenCalledWith({
      enabled: true,
      message: completed,
      attemptId: 4,
      isAbort: false,
      isError: false,
      eligible: true
    })
    expect(mocks.refresh).not.toHaveBeenCalled()
  })

  it.each(['goal-round', 'background-work'] as const)('skips %s autonomous turns for auto-read', (kind) => {
    const autonomous = {
      ...assistantMessage,
      parts: [{ type: 'text', text: 'background result' }],
      metadata: {
        ...assistantMessage.metadata,
        turnOrigin: kind === 'goal-round' ? { kind, round: 2 } : { kind }
      }
    } as CherryUIMessage
    mocks.useAgentSessionParts.mockReturnValue({
      messages: [autonomous],
      persistedPartsByMessageId: { [autonomous.id]: autonomous.parts },
      isLoading: false,
      hasOlder: false,
      loadOlder: vi.fn(),
      refresh: mocks.refresh,
      displayIndex: (id: string) => (id === assistantMessage.id ? 0 : undefined),
      revalidate: mocks.revalidate,
      deleteMessage: mocks.deleteSessionMessage
    })
    renderHook(() =>
      useAgentChatRuntimeState({
        sessionId: 'session-1',
        sessionMessagesEnabled: true,
        reservedMessages: []
      })
    )
    const onFinish = mocks.useTopicCompletion.mock.calls[0]?.[2]

    act(() => {
      onFinish?.('provider::model', {
        attemptId: 9,
        message: { ...autonomous, metadata: undefined } as CherryUIMessage,
        isAbort: false,
        isError: false
      })
    })

    expect(mocks.autoReadConsume).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.objectContaining({ id: autonomous.id }), eligible: false })
    )
  })

  it.each(['goal-round', 'background-work', 'manual'] as const)(
    'uses live turn origin for %s before history loads',
    (kind) => {
      mocks.useAgentSessionParts.mockReturnValue({
        ...mocks.useAgentSessionParts.getMockImplementation()!(),
        messages: [],
        isLoading: true
      })
      renderHook(() =>
        useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
      )
      MockCacheUtils.setInitialState({
        shared: [
          [
            AGENT_SESSION_TURN_ORIGIN_CACHE_KEY('session-1', assistantMessage.id),
            kind === 'manual' ? null : kind === 'goal-round' ? { kind, round: 2 } : { kind }
          ],
          [AGENT_SESSION_TURN_ORIGIN_CACHE_KEY('another-session', assistantMessage.id), { kind: 'background-work' }]
        ]
      })
      const onFinish = mocks.useTopicCompletion.mock.calls[0]?.[2]
      act(() => {
        onFinish?.('provider::model', {
          attemptId: 9,
          message: { ...assistantMessage, metadata: undefined },
          isAbort: false,
          isError: false
        })
      })

      expect(mocks.autoReadConsume).toHaveBeenCalledWith(expect.objectContaining({ eligible: kind === 'manual' }))
    }
  )

  it('invalidates disclosure state after deleting a session message', async () => {
    const { result } = renderHook(() =>
      useAgentChatRuntimeState({
        sessionId: 'session-1',
        sessionMessagesEnabled: true,
        reservedMessages: []
      })
    )

    await act(async () => {
      await result.current.deleteMessage('assistant-1')
    })

    expect(mocks.deleteSessionMessage).toHaveBeenCalledWith('assistant-1')
    expect(mocks.invalidateMessages).toHaveBeenCalledWith(['assistant-1'])
  })

  it('merges live assistant metadata into displayed session messages', () => {
    mocks.useHistoryReplies.mockReturnValue([
      {
        ...assistantMessage,
        metadata: {
          ...assistantMessage.metadata,
          totalTokens: 256
        }
      } as CherryUIMessage
    ])

    const { result } = renderHook(() =>
      useAgentChatRuntimeState({
        sessionId: 'session-1',
        sessionMessagesEnabled: true,
        reservedMessages: []
      })
    )

    expect(result.current.uiMessages[0]?.metadata?.totalTokens).toBe(256)
  })

  it('stores AskUserQuestion submitted input as a temporary tool input', async () => {
    const part = makeAskUserQuestionPart()
    const { result } = renderHook(() =>
      useAgentChatRuntimeState({
        sessionId: 'session-1',
        sessionMessagesEnabled: true,
        reservedMessages: []
      })
    )

    await act(async () => {
      await result.current.respondToolApproval(makeAskUserQuestionApproval(part))
    })

    expect(result.current.optimisticAskUserQuestionInputsByToolCallId).toEqual({
      'call-ask': askUserQuestionUpdatedInput
    })
  })

  it('removes the temporary AskUserQuestion input when approval delivery fails', async () => {
    mocks.respondToolApproval.mockRejectedValueOnce(new Error('ipc boom'))
    const part = makeAskUserQuestionPart()
    const { result } = renderHook(() =>
      useAgentChatRuntimeState({
        sessionId: 'session-1',
        sessionMessagesEnabled: true,
        reservedMessages: []
      })
    )

    await act(async () => {
      await expect(result.current.respondToolApproval(makeAskUserQuestionApproval(part))).rejects.toThrow('ipc boom')
    })

    expect(result.current.optimisticAskUserQuestionInputsByToolCallId).toEqual({})
  })

  it('recovers undelivered form answers by field id while keeping notes with the displayed question', async () => {
    mocks.respondToolApproval.mockResolvedValueOnce({ ok: false, reason: 'undelivered' })
    const questions = [
      { ...askUserQuestionInput.questions[0], id: 'logger' },
      { id: 'level', question: 'Log level?', header: 'Level', options: [], multiSelect: false }
    ]
    const part = makeAskUserQuestionPart({ input: { questions } })
    const { result } = renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )

    await act(async () => {
      await result.current.respondToolApproval({
        ...makeAskUserQuestionApproval(part),
        updatedInput: {
          questions,
          answers: { logger: 'Winston', level: 'Warn' },
          annotations: { 'Choose logger': { notes: 'Keep the wrapper' } }
        }
      })
    })

    expect(mocks.sendTurn).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Choose logger\nWinston\nKeep the wrapper\n\nLog level?\nWarn' })
    )
  })

  it('re-sends an answer the dead card cannot deliver as the session message', async () => {
    mocks.respondToolApproval.mockResolvedValueOnce({ ok: false, reason: 'undelivered' })
    const part = makeAskUserQuestionPart()
    const { result } = renderHook(() =>
      useAgentChatRuntimeState({
        sessionId: 'session-1',
        sessionMessagesEnabled: true,
        reservedMessages: []
      })
    )

    await act(async () => {
      await result.current.respondToolApproval({
        ...makeAskUserQuestionApproval(part),
        updatedInput: {
          ...askUserQuestionUpdatedInput,
          annotations: { 'Choose logger': { notes: 'or a thin wrapper' } }
        }
      })
    })

    expect(mocks.sendTurn).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Choose logger\nWinston\nor a thin wrapper' })
    )
    expect(result.current.optimisticAskUserQuestionInputsByToolCallId).toEqual({})
  })

  it.each(['steer', 'followUp'] as const)('sends one %s after an accepted denial', async (denialDelivery) => {
    mocks.respondToolApproval.mockResolvedValueOnce({ ok: true })
    const { result } = renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )
    const key = 'topic.stream.statuses.agent-session:session-1'
    const turn = { turnId: 'turn-1', activeExecutions: [], awaitingApprovalAnchors: [] }
    cacheService.setShared(key, { ...turn, status: 'awaiting-approval' })
    await act(async () => {
      const response = result.current.respondToolApproval({
        match: makeAskUserQuestionApproval().match,
        approved: false,
        reason: 'Only inspect',
        denialDelivery
      })
      await Promise.resolve()
      if (denialDelivery === 'followUp') {
        expect(mocks.sendTurn).not.toHaveBeenCalled()
        cacheService.setShared(key, { ...turn, status: 'aborted' })
      }
      await response
    })
    expect(mocks.sendTurn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: 'Only inspect' }))
  })

  it('keeps the instruction in the draft if a different turn replaces the cancelled one', async () => {
    takeAgentDraftHandoffs('session-1')
    const { result } = renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )
    const key = 'topic.stream.statuses.agent-session:session-1'
    const turn = { activeExecutions: [], awaitingApprovalAnchors: [] }
    cacheService.setShared(key, { ...turn, turnId: 'first', status: 'awaiting-approval' })
    mocks.respondToolApproval.mockImplementationOnce(async () => {
      cacheService.setShared(key, { ...turn, turnId: 'second', status: 'done' })
      return { ok: true }
    })
    await act(async () => {
      await expect(
        result.current.respondToolApproval({
          match: makeAskUserQuestionApproval().match,
          approved: false,
          reason: 'Only inspect',
          denialDelivery: 'followUp'
        })
      ).rejects.toThrow()
    })
    expect(mocks.sendTurn).not.toHaveBeenCalled()
    expect(takeAgentDraftHandoffs('session-1')).toEqual([expect.objectContaining({ text: 'Only inspect' })])
  })

  it('does not replay an approval already answered in another window', async () => {
    mocks.respondToolApproval.mockResolvedValueOnce({ ok: false, reason: 'rejected' })
    const { result } = renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )

    await act(async () => {
      await expect(
        result.current.respondToolApproval(makeAskUserQuestionApproval(makeAskUserQuestionPart()))
      ).rejects.toThrow('Tool approval response was not accepted')
    })

    expect(mocks.sendTurn).not.toHaveBeenCalled()
  })

  it.each(['blocked', 'error'])('keeps an undelivered answer as a composer draft after %s', async (failure) => {
    takeAgentDraftHandoffs('session-1')
    mocks.respondToolApproval.mockResolvedValueOnce({ ok: false, reason: 'undelivered' })
    if (failure === 'blocked') mocks.sendTurn.mockResolvedValueOnce(false)
    else mocks.sendTurn.mockRejectedValueOnce(new Error('stream unavailable'))
    const { result } = renderHook(() =>
      useAgentChatRuntimeState({ sessionId: 'session-1', sessionMessagesEnabled: true, reservedMessages: [] })
    )

    await act(async () => {
      await expect(
        result.current.respondToolApproval(makeAskUserQuestionApproval(makeAskUserQuestionPart()))
      ).rejects.toThrow()
    })

    expect(takeAgentDraftHandoffs('session-1')).toEqual([
      { text: 'Choose logger\nWinston', tokens: [], files: [], knowledgeBaseIds: [] }
    ])
  })

  it('sends nothing when a dead card was dismissed rather than answered', async () => {
    mocks.respondToolApproval.mockResolvedValueOnce({ ok: false, reason: 'undelivered' })
    const part = makeAskUserQuestionPart()
    const { result } = renderHook(() =>
      useAgentChatRuntimeState({
        sessionId: 'session-1',
        sessionMessagesEnabled: true,
        reservedMessages: []
      })
    )

    await act(async () => {
      await result.current.respondToolApproval({
        match: makeAskUserQuestionApproval(part).match,
        approved: false
      })
    })

    expect(mocks.sendTurn).not.toHaveBeenCalled()
  })

  it('preserves optimistic AskUserQuestion inputs across an <Activity> hide/show and clears them on session change', async () => {
    latestRuntime = null
    const part = makeAskUserQuestionPart()
    const view = render(<ActivityHarness mode="visible" sessionId="session-1" />)

    await act(async () => {
      await currentRuntime().respondToolApproval(makeAskUserQuestionApproval(part))
    })
    expect(currentRuntime().optimisticAskUserQuestionInputsByToolCallId).toEqual({
      'call-ask': askUserQuestionUpdatedInput
    })

    // Same session hidden→visible: effects re-run with an unchanged topic id,
    // and the submitted input must survive the tab switch.
    view.rerender(<ActivityHarness mode="hidden" sessionId="session-1" />)
    view.rerender(<ActivityHarness mode="visible" sessionId="session-1" />)
    expect(currentRuntime().optimisticAskUserQuestionInputsByToolCallId).toEqual({
      'call-ask': askUserQuestionUpdatedInput
    })

    // Actual session change: the stale input must be dropped.
    view.rerender(<ActivityHarness mode="visible" sessionId="session-2" />)
    expect(currentRuntime().optimisticAskUserQuestionInputsByToolCallId).toEqual({})
  })

  it.each(['input', 'pi-output'] as const)('retires temporary %s answers', async (source) => {
    MockCacheUtils.resetMocks()
    writeAskUserQuestionDraftCache('approval-ask', {
      selectedAnswers: { 0: ['Winston'] },
      customAnswers: {},
      currentIndex: 0
    })
    const { result, rerender } = renderHook(() =>
      useAgentChatRuntimeState({
        sessionId: 'session-1',
        sessionMessagesEnabled: true,
        reservedMessages: []
      })
    )

    await act(async () => {
      await result.current.respondToolApproval(makeAskUserQuestionApproval())
    })

    // The dispatch ack lands before the assistant row is durably persisted, so
    // the draft must still be readable for a remount in that window.
    expect(result.current.optimisticAskUserQuestionInputsByToolCallId).toEqual({
      'call-ask': askUserQuestionUpdatedInput
    })
    expect(readAskUserQuestionDraftCache('approval-ask').selectedAnswers[0]).toEqual(['Winston'])

    const liveAnswer = makeAskUserQuestionPart(
      source === 'input'
        ? { state: 'output-available', input: askUserQuestionUpdatedInput }
        : {
            state: 'output-available',
            output: {
              content: [{ type: 'text', text: 'The user answered your questions.' }],
              isError: false,
              details: { ...askUserQuestionUpdatedInput, outcome: 'answered' }
            }
          }
    )
    mocks.useAgentSessionParts.mockReturnValue({
      ...mocks.useAgentSessionParts(),
      messages: [{ ...assistantMessage, parts: [liveAnswer] }],
      persistedPartsByMessageId: { 'assistant-1': [makeAskUserQuestionPart()] }
    })
    mocks.useHistoryReplies.mockReturnValue([{ ...assistantMessage, parts: [liveAnswer] }])
    rerender()
    expect(result.current.optimisticAskUserQuestionInputsByToolCallId).toEqual({})
    expect(readAskUserQuestionDraftCache('approval-ask').selectedAnswers[0]).toEqual(['Winston'])

    // Only the database update allows the draft to be retired.
    mocks.useAgentSessionParts.mockReturnValue({
      messages: [
        {
          ...assistantMessage,
          parts: [makeAskUserQuestionPart({ state: 'approval-responded', input: askUserQuestionUpdatedInput })]
        }
      ],
      persistedPartsByMessageId: {
        'assistant-1': [makeAskUserQuestionPart({ state: 'approval-responded', input: askUserQuestionUpdatedInput })]
      },
      isLoading: false,
      hasOlder: false,
      loadOlder: vi.fn(),
      refresh: mocks.refresh,
      displayIndex: (id: string) => (id === assistantMessage.id ? 0 : undefined),
      revalidate: mocks.revalidate,
      deleteMessage: mocks.deleteSessionMessage
    })
    mocks.useHistoryReplies.mockReturnValue([])
    await act(async () => {
      rerender()
    })

    expect(result.current.optimisticAskUserQuestionInputsByToolCallId).toEqual({})
    expect(readAskUserQuestionDraftCache('approval-ask')).toEqual({
      selectedAnswers: {},
      customAnswers: {},
      currentIndex: 0
    })
  })

  it('evicts the AskUserQuestion draft cache from persisted parts after a remount or session change', async () => {
    // The settlement happened in a previous mount/session, so this mount never
    // dispatched the approval and holds no optimistic ids to sweep from.
    mocks.useHistoryReplies.mockReturnValue([])
    mocks.useAgentSessionParts.mockReturnValue({
      messages: [
        {
          ...assistantMessage,
          parts: [makeAskUserQuestionPart({ state: 'approval-responded', input: askUserQuestionUpdatedInput })]
        }
      ],
      persistedPartsByMessageId: {
        'assistant-1': [makeAskUserQuestionPart({ state: 'approval-responded', input: askUserQuestionUpdatedInput })]
      },
      isLoading: false,
      hasOlder: false,
      loadOlder: vi.fn(),
      refresh: mocks.refresh,
      displayIndex: (id: string) => (id === assistantMessage.id ? 0 : undefined),
      revalidate: mocks.revalidate,
      deleteMessage: mocks.deleteSessionMessage
    })
    writeAskUserQuestionDraftCache('approval-ask', {
      selectedAnswers: { 0: ['Winston'] },
      customAnswers: {},
      currentIndex: 0
    })

    const { result } = renderHook(() =>
      useAgentChatRuntimeState({
        sessionId: 'session-1',
        sessionMessagesEnabled: true,
        reservedMessages: []
      })
    )

    expect(result.current.optimisticAskUserQuestionInputsByToolCallId).toEqual({})
    expect(readAskUserQuestionDraftCache('approval-ask')).toEqual({
      selectedAnswers: {},
      customAnswers: {},
      currentIndex: 0
    })
  })

  it('strips data-handoff parts when loading an edit target', async () => {
    mocks.editTarget.mockResolvedValue({
      messageId: 'user-1',
      version: 'v1',
      parts: [
        {
          type: 'data-handoff',
          data: { mode: 'full', fromAgent: { name: 'Agent A' }, toAgent: { id: 'agent-b', name: 'Agent B' } }
        },
        { type: 'text', text: 'Original user message' }
      ]
    })

    const { result } = renderHook(() =>
      useAgentChatRuntimeState({
        sessionId: 'session-1',
        sessionMessagesEnabled: true,
        reservedMessages: []
      })
    )

    await act(() => result.current.startEditing('user-1'))

    expect(result.current.editing?.parts).toEqual([{ type: 'text', text: 'Original user message' }])
  })
})
