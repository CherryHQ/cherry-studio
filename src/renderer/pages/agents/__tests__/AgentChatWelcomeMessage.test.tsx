import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { render, screen } from '@testing-library/react'
import type { PropsWithChildren, ReactNode } from 'react'
import { SWRConfig } from 'swr'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import i18n from '@renderer/i18n/resolver'
import type { CherryUIMessage } from '@shared/data/types/message'

import AgentChat from '../AgentChat'
import type { AgentConversationBootstrap } from '../useAgentConversationBootstrap'

const mocks = vi.hoisted(() => ({
  sendMessage: vi.fn(),
  messages: [] as CherryUIMessage[],
  welcomeMessageProp: undefined as string | null | undefined
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

vi.mock('@renderer/components/chat/shell/ConversationShell', () => ({
  default: ({ center }: { center?: ReactNode }) => <main>{center}</main>
}))

vi.mock('../AgentComposerSlot', () => ({
  default: () => <div data-testid="agent-composer" />
}))

vi.mock('../AgentChatMain', () => ({
  default: ({ welcomeMessage }: { welcomeMessage?: string | null }) => {
    mocks.welcomeMessageProp = welcomeMessage
    return welcomeMessage?.trim() ? <div data-testid="rendered-welcome">{welcomeMessage}</div> : null
  }
}))

vi.mock('../components/AgentRightPane', () => ({
  AgentRightPane: {
    Scope: ({ children }: PropsWithChildren) => <>{children}</>,
    DetailsLayout: ({ children }: PropsWithChildren) => <>{children}</>,
    Viewport: () => null,
    Shortcuts: () => null
  },
  AgentTaskProgressCapsule: () => null,
  useOptionalAgentRightPaneActions: () => undefined
}))

vi.mock('@renderer/hooks/useAgentSessionParts', () => ({
  useAgentSessionParts: () => ({
    messages: mocks.messages,
    persistedPartsByMessageId: {},
    isLoading: false,
    hasOlder: false,
    refresh: vi.fn()
  })
}))

vi.mock('@renderer/hooks/useChatWithHistory', () => ({
  useChatWithHistory: () => ({ activeExecutions: [], sendMessage: mocks.sendMessage, stop: vi.fn() })
}))

vi.mock('@renderer/hooks/useHistoryReplies', () => ({ useHistoryReplies: () => [] }))
vi.mock('@renderer/hooks/useTopicSpeech', () => ({ useTopicSpeech: () => {} }))
vi.mock('@renderer/hooks/useTopicCompletion', () => ({ useTopicCompletion: () => {} }))

vi.mock('@renderer/hooks/useTopicStreamStatus', () => ({
  useTopicStreamStatus: () => ({ isPending: false })
}))

vi.mock('@renderer/hooks/agent/useAgentWorkspaceWarning', () => ({
  useAgentWorkspaceWarning: () => undefined
}))

const timestamp = '2026-11-11T00:00:00.000Z'

function buildBootstrap(options: {
  sessionId?: string
  sessionWelcomeMessage?: string | null
  agentWelcomeMessage?: string
}): AgentConversationBootstrap {
  return {
    session: {
      id: options.sessionId ?? 'session-1',
      agentId: 'agent-1',
      name: '',
      isNameManuallyEdited: false,
      ...(options.sessionWelcomeMessage !== undefined ? { welcomeMessage: options.sessionWelcomeMessage } : {}),
      workspaceId: 'workspace-1',
      workspace: {
        id: 'workspace-1',
        type: 'system',
        name: 'System',
        path: '/projects/system',
        orderKey: 'a0',
        createdAt: timestamp,
        updatedAt: timestamp
      },
      orderKey: 'a0',
      lastActivityAt: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp
    },
    sessionLoading: false,
    sessionSource: 'query',
    resources: {
      agent: {
        id: 'agent-1',
        name: 'Helper Agent',
        type: 'claude-code',
        model: null,
        modelName: null,
        configuration:
          options.agentWelcomeMessage !== undefined ? { welcome_message: options.agentWelcomeMessage } : {},
        orderKey: 'a0',
        createdAt: timestamp,
        updatedAt: timestamp
      },
      agentLoading: false,
      modelLoading: false
    }
  }
}

function renderChat(bootstrap: AgentConversationBootstrap) {
  return render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <AgentChat conversationBootstrap={bootstrap} showResourceListControls={false} />
    </SWRConfig>
  )
}

describe('AgentChat welcome message', () => {
  beforeEach(async () => {
    mocks.messages = []
    mocks.sendMessage.mockReset()
    mocks.welcomeMessageProp = undefined
    MockUseCacheUtils.resetMocks()
    MockUseDataApiUtils.resetMocks()
    await i18n.changeLanguage('en-US')
    vi.mocked(window.api.ipcApi.request).mockReset()
    vi.mocked(window.api.ipcApi.request).mockResolvedValue({ ok: true, data: [] })
  })

  it('hides the blank greeting and displays the session welcome message without sending a model request', () => {
    renderChat(
      buildBootstrap({
        sessionWelcomeMessage: '## Welcome\n\n1. Inspect repo\n2. Write tests',
        agentWelcomeMessage: '## Welcome\n\n1. Inspect repo\n2. Write tests'
      })
    )

    expect(screen.queryByText('What should we work on today?')).not.toBeInTheDocument()
    expect(screen.getByTestId('rendered-welcome')).toHaveTextContent('## Welcome 1. Inspect repo 2. Write tests')
    expect(mocks.sendMessage).not.toHaveBeenCalled()
  })

  it('keeps the default blank conversation greeting when welcomeMessage is empty or whitespace-only', () => {
    const { rerender } = renderChat(buildBootstrap({ sessionWelcomeMessage: undefined }))
    expect(screen.getByText('What should we work on today?')).toBeInTheDocument()
    expect(screen.queryByTestId('rendered-welcome')).not.toBeInTheDocument()

    rerender(
      <SWRConfig value={{ provider: () => new Map() }}>
        <AgentChat
          conversationBootstrap={buildBootstrap({ sessionWelcomeMessage: '   \n\t ' })}
          showResourceListControls={false}
        />
      </SWRConfig>
    )
    expect(screen.getByText('What should we work on today?')).toBeInTheDocument()
    expect(screen.queryByTestId('rendered-welcome')).not.toBeInTheDocument()
  })

  it('keeps an existing session welcome message isolated when the agent setting is edited', () => {
    const { rerender } = renderChat(
      buildBootstrap({
        sessionWelcomeMessage: 'Original session greeting',
        agentWelcomeMessage: 'Original session greeting'
      })
    )
    expect(screen.getByTestId('rendered-welcome')).toHaveTextContent('Original session greeting')

    rerender(
      <SWRConfig value={{ provider: () => new Map() }}>
        <AgentChat
          conversationBootstrap={buildBootstrap({
            sessionWelcomeMessage: 'Original session greeting',
            agentWelcomeMessage: 'New edited agent greeting'
          })}
          showResourceListControls={false}
        />
      </SWRConfig>
    )
    expect(screen.getByTestId('rendered-welcome')).toHaveTextContent('Original session greeting')
  })
})
