import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUseDataApiUtils, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { PropsWithChildren, ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import type { CherryUIMessage } from '@shared/data/types/message'

import AgentChat from '../AgentChat'
import { WORKSPACE_ENVIRONMENT_CANCELLED_CODE } from '../components/WorkspaceEnvironmentAction'
import type { AgentChatRuntimeState } from '../useAgentChatRuntimeState'
import type { AgentConversationBootstrap } from '../useAgentConversationBootstrap'

const mocks = vi.hoisted(() => ({
  messages: [] as CherryUIMessage[],
  persistedPartsByMessageId: {},
  activeExecutions: [] as never[],
  refresh: vi.fn(),
  stop: vi.fn(async () => {}),
  sendMessage: vi.fn<AgentChatRuntimeState['sendMessage']>(async () => true),
  onSendAgentPrompt: undefined as
    | ((prompt: string, opts?: { readonly sessionId?: string }) => Promise<boolean>)
    | undefined
}))

const defaultQuery = mockUseQuery.getMockImplementation()!

vi.mock('@renderer/components/chat/shell/ConversationShell', () => ({
  default: ({ center }: { center?: ReactNode }) => <div>{center}</div>
}))

vi.mock('@renderer/components/chat/shell/ConversationStageCenter', () => ({
  default: ({ main, composer }: { main?: ReactNode; composer?: ReactNode }) => (
    <div>
      {main}
      {composer}
    </div>
  )
}))

vi.mock('../AgentChatMain', () => ({
  default: () => <div data-testid="agent-chat-main" />
}))

vi.mock('@renderer/components/composer/variants/agent/AgentConversationControls', () => ({
  AgentConversationControls: () => <div data-testid="agent-conversation-controls" />,
  WorkspaceControl: () => <div data-testid="composer-workspace-control" />
}))

vi.mock('../AgentComposerSlot', () => ({
  default: ({
    aboveControls,
    belowControls,
    sendDisabled,
    sendMessage
  }: {
    aboveControls?: ReactNode
    belowControls?: ReactNode
    sendDisabled?: boolean
    sendMessage: AgentChatRuntimeState['sendMessage']
  }) => (
    <div>
      {aboveControls}
      <button
        type="button"
        data-testid="composer-send"
        disabled={sendDisabled}
        onClick={() => void sendMessage({ text: 'From composer' })}>
        Send
      </button>
      {belowControls}
    </div>
  )
}))

vi.mock('../components/AgentRightPane', () => ({
  AgentRightPane: {
    Scope: ({
      children,
      onSendAgentPrompt
    }: PropsWithChildren<{
      onSendAgentPrompt?: (prompt: string, opts?: { readonly sessionId?: string }) => Promise<boolean>
    }>) => {
      mocks.onSendAgentPrompt = onSendAgentPrompt
      return <>{children}</>
    },
    DetailsLayout: ({ children }: PropsWithChildren) => <>{children}</>,
    Viewport: () => null,
    Shortcuts: () => null
  },
  AgentTaskProgressCapsule: () => null,
  useOptionalAgentRightPaneActions: () => undefined,
  useAgentRightPaneActions: () => ({ openAgentToolFlow: vi.fn(), canOpenAgentToolFlow: false })
}))

vi.mock('@renderer/hooks/useAgentSessionParts', () => ({
  useAgentSessionParts: () => ({
    messages: mocks.messages,
    persistedPartsByMessageId: mocks.persistedPartsByMessageId,
    isLoading: false,
    hasOlder: false,
    refresh: mocks.refresh
  })
}))

vi.mock('@renderer/hooks/useChatWithHistory', () => ({
  useChatWithHistory: () => ({ activeExecutions: mocks.activeExecutions, stop: mocks.stop, projection: undefined })
}))

vi.mock('@renderer/hooks/useConversationTurnController', () => ({
  useConversationTurnController: () => ({ send: mocks.sendMessage })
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
const workspace = {
  id: 'workspace-1',
  type: 'user' as const,
  name: 'My workspace',
  path: '/projects/my-workspace',
  orderKey: 'a0',
  createdAt: timestamp,
  updatedAt: timestamp
}

const baseSession: NonNullable<AgentConversationBootstrap['session']> = {
  id: 'session-1',
  agentId: 'agent-1',
  name: 'Workspace conversation',
  isNameManuallyEdited: false,
  workspaceId: workspace.id,
  workspace,
  orderKey: 'a0',
  lastActivityAt: timestamp,
  createdAt: timestamp,
  updatedAt: timestamp
}

const bootstrap: AgentConversationBootstrap = {
  session: baseSession,
  sessionLoading: false,
  sessionSource: 'query',
  resources: {
    agent: {
      id: 'agent-1',
      name: 'My agent',
      type: 'claude-code',
      model: null,
      modelName: null,
      orderKey: 'a0',
      createdAt: timestamp,
      updatedAt: timestamp
    },
    agentLoading: false,
    modelLoading: false
  }
}

describe('AgentChat concurrent worktree provisioning guard', () => {
  beforeEach(async () => {
    vi.restoreAllMocks()
    MockUseCacheUtils.resetMocks()
    MockUseDataApiUtils.resetMocks()
    mocks.sendMessage.mockReset().mockResolvedValue(true)
    mocks.onSendAgentPrompt = undefined
    mockUseQuery.mockImplementation((path, options) => {
      const result = defaultQuery(path, options)
      return path === '/agent-workspaces' ? { ...result, data: [workspace] } : result
    })
    await i18n.changeLanguage('en-US')
  })

  it('sends only one create_session IPC when sendAgentPrompt is double-invoked and lets Cancel abort cleanly', async () => {
    const createRequests: Array<{ operationId: string }> = []
    let rejectCreate: ((error: unknown) => void) | undefined
    const cancelRequests: Array<{ operationId: string }> = []

    vi.spyOn(ipcApi, 'request').mockImplementation((route, input) => {
      if (route === 'agent.workspace.environment.list_provisioners') {
        return Promise.resolve([{ pluginId: 'vcs', provisionerId: 'worktree', labelKey: 'New worktree' }]) as never
      }
      if (route === 'agent.workspace.environment.list_by_workspace') {
        return Promise.resolve({ workspacePath: workspace.path, environments: [] }) as never
      }
      if (route === 'agent.workspace.environment.create_session') {
        createRequests.push(input as { operationId: string })
        return new Promise((_resolve, reject) => {
          rejectCreate = reject
        })
      }
      if (route === 'agent.workspace.environment.cancel') {
        const payload = input as { operationId: string }
        cancelRequests.push(payload)
        rejectCreate?.(Object.assign(new Error('Cancelled'), { code: WORKSPACE_ENVIRONMENT_CANCELLED_CODE }))
        return Promise.resolve(undefined) as never
      }
      return Promise.resolve(undefined) as never
    })

    const user = userEvent.setup()
    render(
      <AgentChat
        conversationBootstrap={bootstrap}
        onSessionWorkspaceChange={vi.fn()}
        showResourceListControls={false}
      />
    )

    await user.click(await screen.findByRole('checkbox', { name: 'New worktree' }))

    const sendAgentPrompt = mocks.onSendAgentPrompt!
    expect(await sendAgentPrompt('   ')).toBe(false)
    expect(await sendAgentPrompt('Fix CI', { sessionId: 'other-session' })).toBe(false)

    let firstPromise!: Promise<boolean>
    let secondPromise!: Promise<boolean>
    act(() => {
      firstPromise = sendAgentPrompt('Fix CI')
      secondPromise = sendAgentPrompt('Fix CI')
    })

    expect(await secondPromise).toBe(false)
    expect(createRequests).toHaveLength(1)
    expect(mocks.sendMessage).not.toHaveBeenCalled()

    const cancelButton = await screen.findByRole('button', {
      name: i18n.t('agent.session.derived_workspace.cancel')
    })
    await user.click(cancelButton)

    expect(cancelRequests).toEqual([{ operationId: createRequests[0].operationId }])
    expect(await firstPromise).toBe(false)
    expect(mocks.sendMessage).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByTestId('composer-send')).toBeEnabled())
  })

  it('provisions once and forwards the prompt when create_session succeeds', async () => {
    const updatedSession = {
      ...bootstrap.session,
      environmentId: 'env-1',
      environment: {
        id: 'env-1',
        workspaceId: workspace.id,
        name: 'my-workspace (fix)',
        path: '/tmp/worktrees/fix',
        pluginId: 'vcs',
        provisionerId: 'worktree',
        releasedAt: null,
        createdAt: timestamp,
        updatedAt: timestamp
      }
    }
    const onEnvironmentSessionUpdated = vi.fn()
    vi.spyOn(ipcApi, 'request').mockImplementation((route) => {
      if (route === 'agent.workspace.environment.list_provisioners') {
        return Promise.resolve([{ pluginId: 'vcs', provisionerId: 'worktree', labelKey: 'New worktree' }]) as never
      }
      if (route === 'agent.workspace.environment.list_by_workspace') {
        return Promise.resolve({ workspacePath: workspace.path, environments: [] }) as never
      }
      if (route === 'agent.workspace.environment.create_session') {
        return Promise.resolve(updatedSession) as never
      }
      return Promise.resolve(undefined) as never
    })

    const user = userEvent.setup()
    render(
      <AgentChat
        conversationBootstrap={bootstrap}
        onSessionWorkspaceChange={vi.fn()}
        onEnvironmentSessionUpdated={onEnvironmentSessionUpdated}
        showResourceListControls={false}
      />
    )

    await user.click(await screen.findByRole('checkbox', { name: 'New worktree' }))

    let result = false
    let pendingResult!: Promise<boolean>
    act(() => {
      pendingResult = mocks.onSendAgentPrompt!('Fix CI')
    })
    result = await pendingResult

    expect(result).toBe(true)
    expect(onEnvironmentSessionUpdated).toHaveBeenCalledWith(updatedSession)
    expect(mocks.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text: 'Fix CI' }))
  })

  it('ignores stale create_session completion after switching sessions', async () => {
    let resolveCreate: ((value: unknown) => void) | undefined
    const onEnvironmentSessionUpdated = vi.fn()
    vi.spyOn(ipcApi, 'request').mockImplementation((route) => {
      if (route === 'agent.workspace.environment.list_provisioners') {
        return Promise.resolve([{ pluginId: 'vcs', provisionerId: 'worktree', labelKey: 'New worktree' }]) as never
      }
      if (route === 'agent.workspace.environment.list_by_workspace') {
        return Promise.resolve({ workspacePath: workspace.path, environments: [] }) as never
      }
      if (route === 'agent.workspace.environment.create_session') {
        return new Promise((resolve) => {
          resolveCreate = resolve
        })
      }
      return Promise.resolve(undefined) as never
    })

    const user = userEvent.setup()
    const { rerender } = render(
      <AgentChat
        conversationBootstrap={bootstrap}
        onSessionWorkspaceChange={vi.fn()}
        onEnvironmentSessionUpdated={onEnvironmentSessionUpdated}
        showResourceListControls={false}
      />
    )

    await user.click(await screen.findByRole('checkbox', { name: 'New worktree' }))

    let pending!: Promise<boolean>
    act(() => {
      pending = mocks.onSendAgentPrompt!('Fix CI')
    })

    const nextBootstrap: AgentConversationBootstrap = {
      ...bootstrap,
      session: { ...baseSession, id: 'session-2', name: 'Other session' }
    }
    rerender(
      <AgentChat
        conversationBootstrap={nextBootstrap}
        onSessionWorkspaceChange={vi.fn()}
        onEnvironmentSessionUpdated={onEnvironmentSessionUpdated}
        showResourceListControls={false}
      />
    )

    resolveCreate?.({ ...baseSession, environmentId: 'env-1' })
    expect(await pending).toBe(false)
    expect(onEnvironmentSessionUpdated).not.toHaveBeenCalled()
    expect(mocks.sendMessage).not.toHaveBeenCalled()
  })
})
