import { fireEvent, render, screen } from '@testing-library/react'
import type { PropsWithChildren, ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'

import type * as CherryUi from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import type * as RendererIpc from '@renderer/ipc'
import type { CherryUIMessage } from '@shared/data/types/message'

const {
  runtimeStateMock,
  agentSessionMessagesPropsMock,
  agentComposerSlotPropsMock,
  openAgentToolFlowMock,
  openArtifactFileMock,
  previewInputFileMock,
  tabState
} = vi.hoisted(() => ({
  runtimeStateMock: vi.fn(),
  agentSessionMessagesPropsMock: vi.fn(),
  agentComposerSlotPropsMock: vi.fn(),
  openAgentToolFlowMock: vi.fn(),
  openArtifactFileMock: vi.fn(),
  previewInputFileMock: vi.fn(),
  tabState: { id: 'tab-parent', active: true }
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof CherryUi>()),
  Tooltip: ({ children }: PropsWithChildren) => <>{children}</>
}))

vi.mock('@renderer/components/doctor', () => ({
  DoctorPopup: { show: vi.fn() }
}))

vi.mock('@renderer/components/composer/ConversationComposerStage', () => ({
  default: ({ main, composer }: { main: ReactNode; composer: ReactNode }) => (
    <div data-testid="conversation-stage">
      <div data-testid="conversation-stage-main">{main}</div>
      <div data-testid="conversation-stage-composer">{composer}</div>
    </div>
  )
}))

vi.mock('@renderer/components/chat/shell/ConversationCenterState', () => ({
  default: ({ state }: { state: string }) => <div data-testid={`center-state-${state}`} />
}))

vi.mock('@renderer/hooks/agent/useSession', () => ({
  useSession: (sessionId: string) => ({
    session: {
      id: sessionId,
      agentId: 'agent-opencode',
      name: 'OpenCode',
      workspace: { type: 'system', path: '/tmp/child-workspace' }
    },
    isLoading: false
  }),
  useUpdateSession: () => ({ updateSession: vi.fn() })
}))

vi.mock('@renderer/hooks/agent/useAgent', () => ({
  useAgent: (id: string | null) => ({
    agent: id
      ? {
          id,
          name: 'OpenCode',
          type: 'local',
          localRuntime: { enabled: true, presetId: 'opencode' }
        }
      : undefined,
    isLoading: false
  }),
  useUpdateAgent: () => ({ updateAgent: vi.fn() })
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useModelById: () => ({ model: undefined, isLoading: false })
}))

vi.mock('@renderer/hooks/agent/useLocalAgentSessionInfo', () => ({
  useLocalAgentSessionInfo: () => ({ info: { activeModel: { id: 'gpt-6.1-sol', name: 'gpt-6.1-sol' } } })
}))

vi.mock('@renderer/hooks/agent/useAgentWorkspaceWarning', () => ({
  useAgentWorkspaceWarning: () => undefined
}))

vi.mock('@renderer/hooks/tab', () => ({
  useCurrentTabId: () => tabState.id,
  useIsActiveTab: () => tabState.active
}))

vi.mock('@renderer/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof RendererIpc>()),
  ipcApi: {
    request: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(() => () => {})
  }
}))

vi.mock('../useAgentChatRuntimeState', () => ({
  useAgentChatRuntimeState: (params: unknown) => {
    runtimeStateMock(params)
    const incomingTask = {
      id: 'child-msg-1',
      role: 'user',
      parts: [{ type: 'text', text: 'Please reply MID_SWITCH_OK' }],
      metadata: {
        delivery: {
          version: 1,
          delegation: true,
          sender: { agentId: 'agent-parent', sessionId: 'session-parent' },
          receiver: { agentId: 'agent-opencode', sessionId: 'session-child' },
          replyPolicy: 'completion',
          sourceMessageId: null,
          status: 'consumed',
          statusAt: '2026-12-17T19:35:00.000Z',
          outcome: 'success',
          error: null,
          inReplyTo: null,
          turnRef: 'child-msg-2'
        }
      }
    } as unknown as CherryUIMessage
    const reply = {
      id: 'child-msg-2',
      role: 'assistant',
      parts: [{ type: 'text', text: 'MID_SWITCH_OK' }],
      metadata: { status: 'success' }
    } as unknown as CherryUIMessage
    return {
      sessionId: 'session-child',
      uiMessages: [incomingTask, reply],
      partsByMessageId: {},
      streamingLayers: {},
      optimisticAskUserQuestionInputsByToolCallId: {},
      isLoading: false,
      isPending: false,
      stop: vi.fn(),
      sendMessage: vi.fn(),
      deleteMessage: vi.fn(),
      respondToolApproval: vi.fn(),
      composerContext: {},
      editBusy: false,
      startEditing: vi.fn(),
      cancelEditing: vi.fn(),
      resendEditedMessage: vi.fn(),
      providerQuotaExhausted: false
    }
  }
}))

vi.mock('../components/AgentSessionMessages', () => ({
  default: (props: Record<string, unknown>) => {
    agentSessionMessagesPropsMock(props)
    return <div data-testid="agent-session-messages" />
  }
}))

vi.mock('../AgentComposerSlot', () => ({
  default: (props: Record<string, unknown>) => {
    agentComposerSlotPropsMock(props)
    return <div data-testid="agent-composer-slot" />
  }
}))

vi.mock('../components/AgentRightPane', () => ({
  useAgentRightPaneActions: () => ({
    isAgentToolFlowActive: () => false,
    canOpenAgentToolFlow: true,
    canOpenArtifactFile: true,
    canOpenDiffReview: true,
    canPreviewInputFileInRightPane: true,
    openAgentToolFlow: openAgentToolFlowMock,
    openArtifactFile: openArtifactFileMock,
    openDiffReview: vi.fn(),
    previewInputFileInRightPane: previewInputFileMock,
    openBrowserUrl: vi.fn(),
    openExternalUrl: vi.fn()
  })
}))

import DelegatedSubagentChatPane from '../DelegatedSubagentChatPane'

describe('DelegatedSubagentChatPane', () => {
  it('renders the full conversation interface (messages + composer) with normalized delegation prompts', () => {
    render(<DelegatedSubagentChatPane sessionId="session-child" agentId="agent-opencode" active />)

    expect(screen.getByTestId('delegation-chat-pane')).toBeInTheDocument()
    expect(screen.getByTestId('agent-session-messages')).toBeInTheDocument()
    expect(screen.getByTestId('agent-composer-slot')).toBeInTheDocument()

    const messagesProps = agentSessionMessagesPropsMock.mock.calls.at(-1)?.[0] as {
      sessionId: string
      agentId: string
      activeModelLabel?: string
      messages: CherryUIMessage[]
    }
    expect(messagesProps.sessionId).toBe('session-child')
    expect(messagesProps.agentId).toBe('agent-opencode')
    expect(messagesProps.activeModelLabel).toBe('gpt-6.1-sol')
    expect(messagesProps.messages).toHaveLength(2)
    expect(messagesProps.messages[0].metadata?.delivery).toBeUndefined()

    const composerProps = agentComposerSlotPropsMock.mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(composerProps.sessionId).toBe('session-child')
    expect(composerProps.onCreateEmptySession).toBeUndefined()
    expect(composerProps.onModelSelect).toBeUndefined()
    expect(runtimeStateMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionId: 'session-child',
        localPresetId: 'opencode'
      })
    )
  })

  it('acquires and releases the ACP interactive session lease across mount and unmount', () => {
    vi.mocked(ipcApi.request).mockClear()
    const view = render(<DelegatedSubagentChatPane sessionId="session-child" agentId="agent-opencode" active />)

    expect(ipcApi.request).toHaveBeenCalledWith('ai.local_agents.set_session_interactive', {
      sessionId: 'session-child',
      active: true
    })

    view.unmount()
    expect(ipcApi.request).toHaveBeenCalledWith('ai.local_agents.set_session_interactive', {
      sessionId: 'session-child',
      active: false
    })
  })

  it('shows nested back navigation when previousFlowTab and onGoBack are supplied', () => {
    const onGoBack = vi.fn()
    render(
      <DelegatedSubagentChatPane
        sessionId="session-child"
        agentId="agent-opencode"
        active
        previousFlowTab={{ toolCallId: 'parent-call', title: 'Parent Task' }}
        onGoBack={onGoBack}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'common.back' }))
    expect(onGoBack).toHaveBeenCalledTimes(1)
  })

  it('attaches sourceSessionId when opening a nested tool flow from the delegated child pane', () => {
    openAgentToolFlowMock.mockClear()
    render(<DelegatedSubagentChatPane sessionId="session-child" agentId="agent-opencode" active />)

    const messagesProps = agentSessionMessagesPropsMock.mock.calls.at(-1)?.[0] as {
      openAgentToolFlow?: (input: { toolCallId: string; title?: string }) => void
    }
    messagesProps.openAgentToolFlow?.({ toolCallId: 'nested-call-1', title: 'Child Subagent' })
    expect(openAgentToolFlowMock).toHaveBeenCalledWith(
      { toolCallId: 'nested-call-1', title: 'Child Subagent', sourceSessionId: 'session-child' },
      true
    )
  })

  it('omits parent openDiffReview, resolves child-workspace relative paths, and suspends interactive lease on inactive tabs', () => {
    openArtifactFileMock.mockClear()
    previewInputFileMock.mockClear()
    vi.mocked(ipcApi.request).mockClear()

    tabState.active = false
    const inactiveView = render(<DelegatedSubagentChatPane sessionId="session-child" agentId="agent-opencode" active />)
    expect(ipcApi.request).not.toHaveBeenCalledWith('ai.local_agents.set_session_interactive', expect.anything())
    expect(runtimeStateMock).toHaveBeenLastCalledWith(expect.objectContaining({ sessionMessagesEnabled: false }))
    inactiveView.unmount()

    tabState.active = true
    render(<DelegatedSubagentChatPane sessionId="session-child" agentId="agent-opencode" active />)
    const messagesProps = agentSessionMessagesPropsMock.mock.calls.at(-1)?.[0] as {
      openDiffReview?: unknown
      openArtifactFile?: (path: string) => void
      previewInputFile?: (input: { displayName: string; previewPath: string }) => void
    }
    expect(messagesProps.openDiffReview).toBeUndefined()
    messagesProps.openArtifactFile?.('dist/report.md')
    expect(openArtifactFileMock).toHaveBeenCalledWith('/tmp/child-workspace/dist/report.md', undefined)
    messagesProps.previewInputFile?.({ displayName: 'report.md', previewPath: './notes/summary.md' })
    expect(previewInputFileMock).toHaveBeenCalledWith({
      displayName: 'report.md',
      previewPath: '/tmp/child-workspace/notes/summary.md'
    })
  })
})
