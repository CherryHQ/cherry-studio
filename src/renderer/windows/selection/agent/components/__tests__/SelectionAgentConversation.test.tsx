import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import type { ComposerSerializedDraft } from '@renderer/components/composer/tokens'
import { getAgentDraftCacheKey } from '@renderer/components/composer/variants/agent/agentDraftCache'
import { createQuoteToken } from '@renderer/components/composer/variants/shared/composerQuote'
import { takeAgentDraftHandoffs } from '@renderer/services/agentDraftHandoff'
import { composerDraftService } from '@renderer/services/ComposerDraftService'
import type { TopicStreamStatus } from '@shared/ai/transport'

const mocks = vi.hoisted(() => ({
  status: undefined as TopicStreamStatus | undefined,
  approvalAnchors: [] as { executionId: string }[],
  ipcHandlers: new Map<string, (payload: never) => void>(),
  editing: undefined as { messageId: string } | undefined,
  stop: vi.fn(async () => undefined),
  ipcRequest: vi.fn(),
  toastError: vi.fn(),
  openInMainWindow: undefined as (() => void) | undefined,
  agent: undefined as
    | { id: string; name: string; type: string; model: string | null; modelName: string | null }
    | undefined,
  sessionModel: undefined as string | undefined,
  model: undefined as { id: string } | undefined,
  sendMessage: vi.fn(async () => true),
  messageListSend: undefined as ((text: string) => Promise<boolean>) | undefined
}))

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@renderer/hooks/agent/useSession', () => ({
  useSession: (sessionId: string) => ({
    session: { id: sessionId, agentId: 'agent-1', name: '', model: mocks.sessionModel }
  })
}))
vi.mock('@renderer/hooks/agent/useAgent', () => ({ useAgent: () => ({ agent: mocks.agent, isLoading: false }) }))
vi.mock('@renderer/hooks/useModel', () => ({
  useModelById: (id: string) => ({ model: mocks.model?.id === id ? mocks.model : undefined })
}))
vi.mock('@renderer/hooks/agent/useAgentWorkspaceWarning', () => ({
  useAgentWorkspaceStatus: () => ({ available: true, warning: undefined })
}))
vi.mock('@renderer/pages/agents/useAgentChatRuntimeState', () => ({
  useAgentChatRuntimeState: ({ sessionId }: { sessionId: string }) => ({
    sessionId,
    sendMessage: mocks.sendMessage,
    uiMessages: [],
    partsByMessageId: {},
    isPending: false,
    stop: mocks.stop,
    editing: mocks.editing
  })
}))
vi.mock('@renderer/hooks/useTopicStreamStatus', () => ({
  useTopicStreamStatus: () => ({ status: mocks.status, awaitingApprovalAnchors: mocks.approvalAnchors })
}))
vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.ipcRequest },
  useIpcOn: (event: string, handler: (payload: never) => void) => mocks.ipcHandlers.set(event, handler)
}))
vi.mock('@renderer/pages/agents/components/AgentSessionMessages', () => ({
  default: (props: { sendMessage?: (text: string) => Promise<boolean> }) => {
    mocks.messageListSend = props.sendMessage
    return null
  }
}))
vi.mock('@renderer/pages/agents/AgentComposerSlot', () => ({ default: () => null }))
vi.mock('../SelectionAgentHeader', () => ({
  SelectionAgentHeader: (props: { onOpenInMainWindow?: () => void }) => {
    mocks.openInMainWindow = props.onOpenInMainWindow
    return null
  }
}))
vi.mock('@renderer/services/toast', () => ({ toast: { error: mocks.toastError } }))

const { SelectionAgentConversation } = await import('../SelectionAgentConversation')

const quote = createQuoteToken('x is undefined', 'Quote')
const QUOTE_DRAFT: ComposerSerializedDraft = {
  text: `${quote.promptText}\nWhy?`,
  tokens: [{ ...quote, index: 0, textOffset: 0 }]
}

function renderConversation(firstMessage: ComposerSerializedDraft = QUOTE_DRAFT) {
  return render(
    <SelectionAgentConversation
      sessionId="session-1"
      firstMessage={firstMessage}
      isPinned={false}
      onTogglePin={() => undefined}
      opacity={100}
      onOpacityChange={() => undefined}
    />
  )
}

describe('SelectionAgentConversation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.agent = { id: 'agent-1', name: 'Dev', type: 'claude-code', model: 'openai::gpt-5', modelName: 'GPT-5' }
    mocks.sessionModel = undefined
    mocks.model = { id: 'openai::gpt-5' }
    mocks.status = undefined
    mocks.approvalAnchors = []
    mocks.editing = undefined
    mocks.ipcRequest.mockReset()
    MockCacheUtils.resetMocks()
    MockUsePreferenceUtils.resetMocks()
    takeAgentDraftHandoffs('session-1')
  })

  it('lets the message list send text, so inline UI Buttons can submit', async () => {
    renderConversation()
    await act(async () => {})
    mocks.sendMessage.mockClear()

    await act(async () => {
      await mocks.messageListSend?.('Book the 9:00 train')
    })
    expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith({ text: 'Book the 9:00 train' })
  })

  it('sends the first message once, keeping its quote token, and keeps nothing back once accepted', async () => {
    const { rerender } = renderConversation()
    rerender(
      <SelectionAgentConversation
        sessionId="session-1"
        firstMessage={QUOTE_DRAFT}
        isPinned
        onTogglePin={() => undefined}
        opacity={80}
        onOpacityChange={() => undefined}
      />
    )
    await act(async () => {})

    expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith(
      { text: QUOTE_DRAFT.text },
      {
        body: expect.objectContaining({
          agentId: 'agent-1',
          sessionId: 'session-1',
          userMessageParts: [
            expect.objectContaining({
              text: QUOTE_DRAFT.text,
              providerMetadata: {
                cherry: { composer: expect.objectContaining({ tokens: [expect.objectContaining({ kind: 'quote' })] }) }
              }
            })
          ]
        })
      }
    )
    expect(takeAgentDraftHandoffs('session-1')).toEqual([])
  })

  it('hands a rejected first message back to the session composer, quote and all', async () => {
    mocks.sendMessage.mockResolvedValueOnce(false)
    renderConversation()
    await act(async () => {})

    expect(takeAgentDraftHandoffs('session-1')).toEqual([{ ...QUOTE_DRAFT, files: [], knowledgeBaseIds: [] }])
  })

  it('holds the first message while the agent has no model, then sends it once one is set', () => {
    mocks.agent = { id: 'agent-1', name: 'Cherry Assistant', type: 'claude-code', model: null, modelName: null }
    mocks.model = undefined
    const { rerender } = renderConversation({ text: 'Summarize this', tokens: [] })

    expect(mocks.sendMessage).not.toHaveBeenCalled()
    expect(screen.getByText('selection.agent.no_model_notice')).toBeInTheDocument()

    mocks.agent = { ...mocks.agent, model: 'openai::gpt-5', modelName: 'GPT-5' }
    mocks.model = { id: 'openai::gpt-5' }
    rerender(
      <SelectionAgentConversation
        sessionId="session-1"
        firstMessage={{ text: 'Summarize this', tokens: [] }}
        isPinned={false}
        onTogglePin={() => undefined}
        opacity={100}
        onOpacityChange={() => undefined}
      />
    )

    expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith(
      { text: 'Summarize this' },
      {
        body: {
          agentId: 'agent-1',
          sessionId: 'session-1',
          userMessageParts: [{ type: 'text', text: 'Summarize this' }]
        }
      }
    )
  })

  it('sends with a pinned session model even when the Agent default has been cleared', async () => {
    mocks.agent = { ...mocks.agent!, model: null, modelName: null }
    mocks.sessionModel = 'test::session-model'
    mocks.model = { id: mocks.sessionModel }
    renderConversation()
    await act(async () => {})

    expect(screen.queryByText('selection.agent.no_model_notice')).not.toBeInTheDocument()
    expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith(
      { text: QUOTE_DRAFT.text },
      { body: expect.objectContaining({ agentId: 'agent-1', sessionId: 'session-1' }) }
    )
  })

  it('does not silently use the Agent default when the pinned session model is unavailable', () => {
    mocks.sessionModel = 'test::missing-model'
    renderConversation()

    expect(mocks.sendMessage).not.toHaveBeenCalled()
    expect(screen.getByText('selection.agent.no_model_notice')).toBeInTheDocument()
  })

  describe('state rules', () => {
    const requests = (route: string, input?: string) =>
      mocks.ipcRequest.mock.calls.filter(([name, value]) => name === route && (input === undefined || value === input))
        .length
    const closeRequests = () => requests('window.close') + requests('selection.dismiss_blurred_agent_window', 'close')
    const collapseRequests = () =>
      requests('selection.collapse_agent_window') + requests('selection.dismiss_blurred_agent_window', 'collapse')
    const lastReplaceable = () =>
      mocks.ipcRequest.mock.calls.filter(([route]) => route === 'selection.set_agent_window_replaceable').at(-1)?.[1]
    const pressEscape = () => act(() => void fireEvent.keyDown(window, { key: 'Escape' }))
    const setDraft = (draft: { text?: string; files?: unknown[] }) =>
      composerDraftService.write(getAgentDraftCacheKey('session-1'), {
        text: draft.text ?? '',
        tokens: [],
        files: (draft.files ?? []) as never[],
        knowledgeBaseIds: [],
        workspaceKey: '',
        agentId: ''
      })
    const renderAt = (status: TopicStreamStatus | undefined) => {
      mocks.status = status
      return renderConversation()
    }

    beforeEach(() => {
      MockUsePreferenceUtils.setPreferenceValue('feature.selection.auto_close', true)
    })

    it('collapses on blur until the first turn shows up', () => {
      renderAt(undefined)

      fireEvent.blur(window)
      pressEscape()

      expect(closeRequests()).toBe(0)
      expect(collapseRequests()).toBe(1)
      expect(lastReplaceable()).toBe(false)
    })

    it('stops a running turn on Esc and collapses it on blur', () => {
      renderAt('streaming')

      pressEscape()
      fireEvent.blur(window)

      expect(mocks.stop).toHaveBeenCalledOnce()
      expect(closeRequests()).toBe(0)
      expect(collapseRequests()).toBe(1)
    })

    it('leaves Esc to the approval prompt while a tool waits for approval', () => {
      renderAt('awaiting-approval')

      pressEscape()
      fireEvent.blur(window)

      expect(mocks.stop).not.toHaveBeenCalled()
      expect(closeRequests()).toBe(0)
      expect(collapseRequests()).toBe(1)
      expect(lastReplaceable()).toBe(false)
    })

    it('collapses rather than closes an MCP approval that outlived its stream', () => {
      mocks.approvalAnchors = [{ executionId: 'exec-1' }]
      renderAt('done')

      fireEvent.blur(window)

      expect(closeRequests()).toBe(0)
      expect(collapseRequests()).toBe(1)
      expect(lastReplaceable()).toBe(false)
    })

    it('ignores blur while pinned', () => {
      mocks.status = 'streaming'
      render(
        <SelectionAgentConversation
          sessionId="session-1"
          firstMessage={QUOTE_DRAFT}
          isPinned
          onTogglePin={() => undefined}
          opacity={100}
          onOpacityChange={() => undefined}
        />
      )

      fireEvent.blur(window)

      expect(collapseRequests()).toBe(0)
    })

    it('closes a settled turn on blur once the stream entry is gone', () => {
      const { rerender } = renderAt('streaming')
      mocks.status = undefined
      rerender(
        <SelectionAgentConversation
          sessionId="session-1"
          firstMessage={QUOTE_DRAFT}
          isPinned={false}
          onTogglePin={() => undefined}
          opacity={100}
          onOpacityChange={() => undefined}
        />
      )

      expect(lastReplaceable()).toBe(true)
      fireEvent.blur(window)
      expect(closeRequests()).toBe(1)
    })

    it('keeps a settled turn whose composer holds text or an attachment', () => {
      setDraft({ text: 'And the second one?' })
      const { unmount } = renderAt('done')
      fireEvent.blur(window)
      pressEscape()
      expect(lastReplaceable()).toBe(false)
      unmount()

      setDraft({
        files: [
          { fileTokenSourceId: 'f1', name: 'log.txt', origin_name: 'log.txt', ext: '.txt', size: 3, type: 'text' }
        ]
      })
      renderAt('error')
      fireEvent.blur(window)

      expect(closeRequests()).toBe(0)
      expect(collapseRequests()).toBe(0)
      expect(lastReplaceable()).toBe(false)
    })

    it('keeps a settled turn while a sent message is being edited', () => {
      mocks.editing = { messageId: 'user-1' }
      renderAt('done')

      fireEvent.blur(window)
      pressEscape()

      expect(closeRequests()).toBe(0)
      expect(lastReplaceable()).toBe(false)
    })

    it('closes a settled turn on Esc', () => {
      renderAt('aborted')

      pressEscape()

      expect(closeRequests()).toBe(1)
    })
  })

  describe('capsule summary', () => {
    const lastSummary = () =>
      mocks.ipcRequest.mock.calls.filter(([route]) => route === 'selection.update_agent_summary').at(-1)?.[1]
    const emit = (event: string, payload: unknown) => act(() => mocks.ipcHandlers.get(event)?.(payload as never))
    const interaction = (requestId: string, topicId: string) => ({
      serverId: 'mcp-1',
      serverName: 'Docs',
      requestId,
      topicId,
      kind: 'elicitation',
      payload: {}
    })

    it('reports the agent and the turn status for the capsule', () => {
      mocks.status = 'error'
      renderConversation()

      expect(lastSummary()).toEqual({
        agentName: 'Dev',
        agentAvatar: expect.any(String),
        sessionTitle: undefined,
        status: 'failed',
        steps: 0
      })
    })

    it('asks for input while an MCP server waits on this session, and only this one', () => {
      mocks.status = 'streaming'
      renderConversation()

      emit('mcp.interaction.requested', interaction('other', 'agent-session:session-2'))
      expect(lastSummary()?.status).toBe('running')

      emit('mcp.interaction.requested', interaction('mine', 'agent-session:session-1'))
      expect(lastSummary()?.status).toBe('needs-input')

      emit('mcp.interaction.ended', { requestId: 'mine' })
      expect(lastSummary()?.status).toBe('running')
    })
  })

  describe('open in main window', () => {
    const focusRequests = () =>
      mocks.ipcRequest.mock.calls.filter(([route]) => route === 'navigation.focus_or_open_conversation')
    const closeRequests = () => mocks.ipcRequest.mock.calls.filter(([route]) => route === 'window.close')
    const pasted = {
      fileTokenSourceId: 'pasted-1',
      // jsdom's Blob has no arrayBuffer(); this stands in for the in-memory attachment.
      blob: { type: 'image/png', arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer } as Blob,
      name: 'shot.png',
      origin_name: 'shot.png',
      ext: '.png',
      size: 3,
      type: 'image' as const
    }

    it.each(['message', 'queued reply'])('keeps a %s edit until discard is confirmed', async (kind) => {
      MockUsePreferenceUtils.setPreferenceValue('feature.selection.auto_close', true)
      mocks.status = 'done'
      if (kind === 'message') mocks.editing = { messageId: 'user-1' }
      else onTestFinished(composerDraftService.protectEdit(getAgentDraftCacheKey('session-1')))
      renderConversation()

      await act(async () => mocks.openInMainWindow?.())
      fireEvent.blur(window)
      expect(mocks.ipcRequest).not.toHaveBeenCalledWith('selection.dismiss_blurred_agent_window', 'close')
      expect(closeRequests()).toHaveLength(0)
      fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
      expect(focusRequests()).toHaveLength(0)

      await act(async () => mocks.openInMainWindow?.())
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'common.discard_changes' }))
      })
      expect(focusRequests()).toHaveLength(1)
      expect(closeRequests()).toHaveLength(1)
    })

    it('hands the unsent draft to the main window, then closes', async () => {
      composerDraftService.write(getAgentDraftCacheKey('session-1'), {
        text: 'And the tests?',
        tokens: [],
        files: [pasted],
        knowledgeBaseIds: ['kb-1'],
        workspaceKey: 'ws',
        agentId: 'agent-1'
      })
      renderConversation()

      await act(async () => mocks.openInMainWindow?.())

      expect(focusRequests()).toEqual([
        [
          'navigation.focus_or_open_conversation',
          {
            target: { conversationType: 'agent', conversationId: 'session-1' },
            title: 'Dev',
            draft: {
              text: 'And the tests?',
              tokens: [],
              files: [
                {
                  fileTokenSourceId: 'pasted-1',
                  bytes: new Uint8Array([1, 2, 3]),
                  mimeType: 'image/png',
                  name: 'shot.png',
                  origin_name: 'shot.png',
                  ext: '.png',
                  size: 3,
                  type: 'image'
                }
              ],
              knowledgeBaseIds: ['kb-1']
            }
          }
        ]
      ])
      expect(closeRequests()).toHaveLength(1)
    })

    it('transfers the latest text even if draft presence has not changed', async () => {
      const key = getAgentDraftCacheKey('session-1')
      const draft = {
        text: 'first',
        tokens: [],
        files: [],
        knowledgeBaseIds: [],
        agentId: 'agent-1',
        workspaceKey: 'ws'
      }
      composerDraftService.write(key, draft)
      renderConversation()
      const transfer = mocks.openInMainWindow
      act(() => {
        composerDraftService.write(key, { ...draft, text: 'latest' })
      })
      await act(async () => transfer?.())

      expect(focusRequests()[0][1]).toMatchObject({ draft: { text: 'latest' } })
    })

    it('sends no draft when the composer is empty', async () => {
      renderConversation()

      await act(async () => mocks.openInMainWindow?.())

      expect(focusRequests()[0][1]).not.toHaveProperty('draft')
    })

    it('stays open with its draft when the main window could not take the session', async () => {
      mocks.ipcRequest.mockImplementation(async (route: string) => {
        if (route === 'navigation.focus_or_open_conversation')
          throw new Error('Conversation navigation was not completed')
      })
      renderConversation()

      await act(async () => mocks.openInMainWindow?.())

      expect(closeRequests()).toHaveLength(0)
      expect(mocks.toastError).toHaveBeenCalledWith('selection.agent.open_in_main_window_failed')
    })

    describe('with auto-close on', () => {
      const dismissRequests = () =>
        mocks.ipcRequest.mock.calls.filter(([route]) => route === 'selection.dismiss_blurred_agent_window')

      beforeEach(() => {
        MockUsePreferenceUtils.setPreferenceValue('feature.selection.auto_close', true)
        mocks.status = 'streaming'
      })

      it('ignores the blur from the main window taking focus, so the hand-off closes the window', async () => {
        let acknowledge = () => {}
        mocks.ipcRequest.mockImplementation(async (route: string) => {
          if (route === 'navigation.focus_or_open_conversation') await new Promise<void>((done) => (acknowledge = done))
        })
        renderConversation()

        act(() => mocks.openInMainWindow?.())
        fireEvent.blur(window)
        await act(async () => acknowledge())

        expect(dismissRequests()).toHaveLength(0)
        expect(closeRequests()).toHaveLength(1)
      })

      it('collapses on blur again once a failed hand-off leaves it open', async () => {
        mocks.ipcRequest.mockImplementation(async (route: string) => {
          if (route === 'navigation.focus_or_open_conversation')
            throw new Error('Conversation navigation was not completed')
        })
        renderConversation()

        await act(async () => mocks.openInMainWindow?.())
        fireEvent.blur(window)

        expect(dismissRequests()).toEqual([['selection.dismiss_blurred_agent_window', 'collapse']])
      })
    })
  })
})
