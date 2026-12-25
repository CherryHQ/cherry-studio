import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUseDataApiUtils, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { PropsWithChildren, ReactNode } from 'react'
import { Activity } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { PluginApi } from '@cherrystudio/plugin-sdk/api'
import { defineUiPlugin, getPluginI18nNamespace } from '@cherrystudio/plugin-sdk/ui'
import { dataApiService } from '@data/DataApiService'
import { cherryPluginWindowCommands } from '@renderer/components/plugins/cherryPluginWindowCommands'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import { agentWorkspaceProvisioningService } from '@renderer/services/AgentWorkspaceProvisioningService'
import { UiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { popup } from '@renderer/services/popup'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { CherryUIMessage } from '@shared/data/types/message'
import type { WorkspaceEnvironmentProgress } from '@shared/ipc/schemas/agent'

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
  sendViaComposer: undefined as AgentChatRuntimeState['sendMessage'] | undefined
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

vi.mock('../messages/AgentPendingAttachments', () => ({ AgentPendingAttachments: () => null }))

vi.mock('../AgentChatMain', () => import('../components/AgentSessionMessages'))

vi.mock('@renderer/components/chat/messages/MessageList', async () => {
  const { useMessageListData } = await import('@renderer/components/chat/messages/MessageListProvider')
  return {
    default: function MessageList() {
      return <div data-testid="message-list">{useMessageListData().afterMessages}</div>
    }
  }
})

vi.mock('@renderer/components/composer/variants/agent/AgentConversationControls', () => ({
  AgentConversationControls: () => null,
  WorkspaceControl: () => null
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
  }) => {
    mocks.sendViaComposer = sendMessage
    return (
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
  }
}))

vi.mock('../components/AgentRightPane', () => ({
  AgentRightPane: {
    Scope: ({ children }: PropsWithChildren) => <>{children}</>,
    DetailsLayout: ({ children }: PropsWithChildren) => <>{children}</>,
    Viewport: () => null,
    BottomViewport: () => null,
    Shortcuts: () => null
  },
  AgentComposerStatusCapsule: () => null,
  AgentTaskProgressCapsule: () => null,
  useOptionalAgentWorkbench: () => null,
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
  useTopicStreamStatus: () => ({
    isPending: false,
    activeExecutions: mocks.activeExecutions,
    awaitingApprovalAnchors: []
  })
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

const baseSession: AgentSessionEntity = {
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
    agentWorkspaceProvisioningService.reset()
    MockUseCacheUtils.resetMocks()
    MockUseDataApiUtils.resetMocks()
    mocks.sendMessage.mockReset().mockResolvedValue(true)
    mocks.sendViaComposer = undefined
    mockUseQuery.mockImplementation((path, options) => {
      const result = defaultQuery(path, options)
      return path === '/agent-workspaces' ? { ...result, data: [workspace] } : result
    })
    await i18n.changeLanguage('en-US')
    i18n.addResourceBundle(
      'en-US',
      getPluginI18nNamespace('vcs'),
      {
        'stages.fetching': 'Fetching remote branch',
        'stages.preparing': 'Preparing files'
      },
      true,
      true
    )
  })

  it('sends only one create_session IPC when composer send is double-invoked and lets Cancel abort cleanly', async () => {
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

    const list = screen.getByTestId('message-list')
    const sendViaComposer = mocks.sendViaComposer!

    let firstPromise!: Promise<boolean>
    let secondPromise!: Promise<boolean>
    act(() => {
      firstPromise = sendViaComposer({ text: 'Fix CI' })
      secondPromise = sendViaComposer({ text: 'Fix CI' })
    })

    expect(screen.getByTestId('message-list')).toBe(list)
    expect(list).toContainElement(screen.getByText('Fix CI'))
    expect(screen.getByRole('button', { name: i18n.t('agent.session.derived_workspace.creating') })).toHaveAttribute(
      'aria-expanded',
      'false'
    )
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
      ...baseSession,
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
      pendingResult = mocks.sendViaComposer!({ text: 'Fix CI' })
    })
    result = await pendingResult

    expect(result).toBe(true)
    expect(onEnvironmentSessionUpdated).toHaveBeenCalledWith(updatedSession)
    expect(mocks.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text: 'Fix CI' }))
  })

  it('commits session update and dispatches the first turn to the original session when switching sessions during create_session', async () => {
    let resolveCreate: ((value: unknown) => void) | undefined
    const onEnvironmentSessionUpdated = vi.fn()
    const updatedSession: AgentSessionEntity = {
      ...baseSession,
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
    const requestSpy = vi.spyOn(ipcApi, 'request').mockImplementation((route) => {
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
      if (route === 'ai.stream.open') {
        return Promise.resolve({ mode: 'started' }) as never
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
      pending = mocks.sendViaComposer!({ text: 'Fix CI' })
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

    await act(async () => {
      resolveCreate?.(updatedSession)
    })

    expect(await pending).toBe(true)
    expect(onEnvironmentSessionUpdated).toHaveBeenCalledTimes(1)
    expect(onEnvironmentSessionUpdated).toHaveBeenCalledWith(updatedSession)
    expect(mocks.sendMessage).not.toHaveBeenCalled()
    expect(requestSpy).toHaveBeenCalledWith(
      'ai.stream.open',
      expect.objectContaining({
        trigger: 'submit-message',
        topicId: 'agent-session:session-1',
        userMessageParts: [{ type: 'text', text: 'Fix CI' }]
      })
    )
  })

  it('returns false without dispatching to the visible session when background stream admission is blocked after switching sessions', async () => {
    let resolveCreate: ((value: unknown) => void) | undefined
    const onEnvironmentSessionUpdated = vi.fn()
    const updatedSession: AgentSessionEntity = {
      ...baseSession,
      environmentId: 'env-1'
    }
    const requestSpy = vi.spyOn(ipcApi, 'request').mockImplementation((route) => {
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
      if (route === 'ai.stream.open') {
        return Promise.resolve({
          mode: 'blocked',
          reason: 'agent-session-workspace',
          message: 'Workspace busy'
        }) as never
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
      pending = mocks.sendViaComposer!({ text: 'Fix CI' })
    })

    rerender(
      <AgentChat
        conversationBootstrap={{ ...bootstrap, session: { ...baseSession, id: 'session-2', name: 'Other session' } }}
        onSessionWorkspaceChange={vi.fn()}
        onEnvironmentSessionUpdated={onEnvironmentSessionUpdated}
        showResourceListControls={false}
      />
    )

    await act(async () => {
      resolveCreate?.(updatedSession)
    })

    expect(await pending).toBe(false)
    expect(onEnvironmentSessionUpdated).toHaveBeenCalledTimes(1)
    expect(mocks.sendMessage).not.toHaveBeenCalled()
    expect(requestSpy).toHaveBeenCalledWith(
      'ai.stream.open',
      expect.objectContaining({
        trigger: 'submit-message',
        topicId: 'agent-session:session-1',
        userMessageParts: [{ type: 'text', text: 'Fix CI' }]
      })
    )
  })

  it('commits session update and dispatches the first turn when a transient center surface opens during create_session', async () => {
    let resolveCreate: ((value: unknown) => void) | undefined
    const createRequests: Array<{ operationId: string }> = []
    const onEnvironmentSessionUpdated = vi.fn()
    const updatedSession: AgentSessionEntity = {
      ...baseSession,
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

    vi.spyOn(ipcApi, 'request').mockImplementation((route, input) => {
      if (route === 'agent.workspace.environment.list_provisioners') {
        return Promise.resolve([{ pluginId: 'vcs', provisionerId: 'worktree', labelKey: 'New worktree' }]) as never
      }
      if (route === 'agent.workspace.environment.list_by_workspace') {
        return Promise.resolve({ workspacePath: workspace.path, environments: [] }) as never
      }
      if (route === 'agent.workspace.environment.create_session') {
        createRequests.push(input as { operationId: string })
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
    await user.click(screen.getByTestId('composer-send'))
    await waitFor(() => expect(createRequests).toHaveLength(1))

    rerender(
      <AgentChat
        centerSurface={{ id: 'history', content: <div data-testid="history-surface" /> }}
        conversationBootstrap={bootstrap}
        onSessionWorkspaceChange={vi.fn()}
        onEnvironmentSessionUpdated={onEnvironmentSessionUpdated}
        showResourceListControls={false}
      />
    )
    expect(screen.getByTestId('history-surface')).toBeInTheDocument()

    await act(async () => {
      resolveCreate?.(updatedSession)
    })

    expect(onEnvironmentSessionUpdated).toHaveBeenCalledTimes(1)
    expect(onEnvironmentSessionUpdated).toHaveBeenCalledWith(updatedSession)
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1)
    expect(mocks.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text: 'From composer' }))

    rerender(
      <AgentChat
        centerSurface={null}
        conversationBootstrap={bootstrap}
        onSessionWorkspaceChange={vi.fn()}
        onEnvironmentSessionUpdated={onEnvironmentSessionUpdated}
        showResourceListControls={false}
      />
    )

    await waitFor(() => expect(screen.getByTestId('composer-send')).toBeEnabled())
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1)
  })

  it('opens the bounded diagnostic tail on failure without sending the prompt', async () => {
    let progress: ((event: { operationId: string; progress: WorkspaceEnvironmentProgress }) => void) | undefined
    vi.spyOn(ipcApi, 'on').mockImplementation((event, listener) => {
      if (event === 'agent.workspace.environment.progress') progress = listener as typeof progress
      return () => {}
    })
    vi.spyOn(ipcApi, 'request').mockImplementation((route, input) => {
      if (route === 'agent.workspace.environment.list_provisioners')
        return Promise.resolve([{ pluginId: 'vcs', provisionerId: 'worktree', labelKey: 'New worktree' }]) as never
      if (route === 'agent.workspace.environment.list_by_workspace')
        return Promise.resolve({ workspacePath: workspace.path, environments: [] }) as never
      if (route === 'agent.workspace.environment.create_session') {
        const { operationId } = input as { operationId: string }
        for (let i = 0; i <= 100; i++)
          progress?.({ operationId, progress: { stageKey: 'stages.fetching', logLine: 'line-' + i } })
        return Promise.reject(new Error('offline'))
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
    await user.click(screen.getByTestId('composer-send'))
    const output = await screen.findByText(/line-100/)
    expect(output.textContent?.split('\n')).toHaveLength(100)
    expect(output.textContent).not.toContain('line-0')
    expect(screen.getByRole('button', { name: i18n.t('common.detail') })).toHaveAttribute('aria-expanded', 'true')
    await user.click(screen.getByRole('button', { name: i18n.t('common.cancel') }))
    expect(mocks.sendMessage).not.toHaveBeenCalled()
  })

  it('preserves active provisioning operation ownership, progress, and Cancel across Activity hide and reveal', async () => {
    const createRequests: Array<{ operationId: string }> = []
    let rejectCreate: ((error: unknown) => void) | undefined
    const cancelRequests: Array<{ operationId: string }> = []
    let progressHandler:
      | ((payload: { operationId: string; progress: WorkspaceEnvironmentProgress }) => void)
      | undefined

    vi.spyOn(ipcApi, 'on').mockImplementation((event, callback) => {
      if (event === 'agent.workspace.environment.progress') {
        progressHandler = callback as typeof progressHandler
      }
      return () => {}
    })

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
    const { rerender } = render(
      <Activity mode="visible">
        <AgentChat
          conversationBootstrap={bootstrap}
          onSessionWorkspaceChange={vi.fn()}
          showResourceListControls={false}
        />
      </Activity>
    )

    await user.click(await screen.findByRole('checkbox', { name: 'New worktree' }))
    await user.click(screen.getByTestId('composer-send'))
    await waitFor(() => expect(createRequests).toHaveLength(1))

    rerender(
      <Activity mode="hidden">
        <AgentChat
          conversationBootstrap={bootstrap}
          onSessionWorkspaceChange={vi.fn()}
          showResourceListControls={false}
        />
      </Activity>
    )

    act(() => {
      progressHandler?.({
        operationId: createRequests[0].operationId,
        progress: { stageKey: 'stages.fetching', logLine: 'Receiving objects: 42% (42/100)', completed: 42, total: 100 }
      })
    })

    rerender(
      <Activity mode="visible">
        <AgentChat
          conversationBootstrap={bootstrap}
          onSessionWorkspaceChange={vi.fn()}
          showResourceListControls={false}
        />
      </Activity>
    )

    await user.click(await screen.findByText('Fetching remote branch'))
    const details = screen.getByRole('button', { name: i18n.t('common.detail') })
    expect(details).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Receiving objects: 42% (42/100)')).toBeNull()
    await user.click(details)
    expect(screen.getByText('Receiving objects: 42% (42/100)')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: i18n.t('common.copy') }))
    expect(await navigator.clipboard.readText()).toBe('Receiving objects: 42% (42/100)')
    const cancelButton = await screen.findByRole('button', {
      name: i18n.t('agent.session.derived_workspace.cancel')
    })
    expect(screen.getByTestId('composer-send')).toBeDisabled()

    await user.click(cancelButton)

    expect(cancelRequests).toEqual([{ operationId: createRequests[0].operationId }])
    expect(mocks.sendMessage).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByTestId('composer-send')).toBeEnabled())
  })

  it('dispatches the submitted composer turn once when create_session completes while hidden in Activity', async () => {
    let resolveCreate: ((value: unknown) => void) | undefined
    const createRequests: Array<{ operationId: string }> = []
    const updatedSession: AgentSessionEntity = {
      ...baseSession,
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

    vi.spyOn(ipcApi, 'request').mockImplementation((route, input) => {
      if (route === 'agent.workspace.environment.list_provisioners') {
        return Promise.resolve([{ pluginId: 'vcs', provisionerId: 'worktree', labelKey: 'New worktree' }]) as never
      }
      if (route === 'agent.workspace.environment.list_by_workspace') {
        return Promise.resolve({ workspacePath: workspace.path, environments: [] }) as never
      }
      if (route === 'agent.workspace.environment.create_session') {
        createRequests.push(input as { operationId: string })
        return new Promise((resolve) => {
          resolveCreate = resolve
        })
      }
      return Promise.resolve(undefined) as never
    })

    const user = userEvent.setup()
    const { rerender } = render(
      <Activity mode="visible">
        <AgentChat
          conversationBootstrap={bootstrap}
          onSessionWorkspaceChange={vi.fn()}
          onEnvironmentSessionUpdated={onEnvironmentSessionUpdated}
          showResourceListControls={false}
        />
      </Activity>
    )

    await user.click(await screen.findByRole('checkbox', { name: 'New worktree' }))
    await user.click(screen.getByTestId('composer-send'))
    await waitFor(() => expect(createRequests).toHaveLength(1))

    rerender(
      <Activity mode="hidden">
        <AgentChat
          conversationBootstrap={bootstrap}
          onSessionWorkspaceChange={vi.fn()}
          onEnvironmentSessionUpdated={onEnvironmentSessionUpdated}
          showResourceListControls={false}
        />
      </Activity>
    )

    await act(async () => {
      resolveCreate?.(updatedSession)
    })

    expect(onEnvironmentSessionUpdated).toHaveBeenCalledTimes(1)
    expect(onEnvironmentSessionUpdated).toHaveBeenCalledWith(updatedSession)
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1)
    expect(mocks.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text: 'From composer' }))

    rerender(
      <Activity mode="visible">
        <AgentChat
          conversationBootstrap={bootstrap}
          onSessionWorkspaceChange={vi.fn()}
          onEnvironmentSessionUpdated={onEnvironmentSessionUpdated}
          showResourceListControls={false}
        />
      </Activity>
    )

    await waitFor(() => expect(screen.getByTestId('composer-send')).toBeEnabled())
  })

  it('routes a delayed send while hidden through the session worktree provisioner instead of bypassing into the original workspace', async () => {
    const createRequests: Array<{ operationId: string }> = []
    let resolveCreate: ((value: AgentSessionEntity) => void) | undefined
    let rejectCreate: ((error: unknown) => void) | undefined
    const onEnvironmentSessionUpdated = vi.fn()
    const updatedSession: AgentSessionEntity = {
      ...baseSession,
      environmentId: 'env-1',
      environment: {
        id: 'env-1',
        workspaceId: workspace.id,
        name: 'my-workspace (autofix)',
        path: '/tmp/worktrees/autofix',
        pluginId: 'vcs',
        provisionerId: 'worktree',
        releasedAt: null,
        createdAt: timestamp,
        updatedAt: timestamp
      }
    }

    vi.spyOn(ipcApi, 'request').mockImplementation((route, input) => {
      if (route === 'agent.workspace.environment.list_provisioners') {
        return Promise.resolve([{ pluginId: 'vcs', provisionerId: 'worktree', labelKey: 'New worktree' }]) as never
      }
      if (route === 'agent.workspace.environment.list_by_workspace') {
        return Promise.resolve({ workspacePath: workspace.path, environments: [] }) as never
      }
      if (route === 'agent.workspace.environment.create_session') {
        createRequests.push(input as { operationId: string })
        return new Promise<AgentSessionEntity>((resolve, reject) => {
          resolveCreate = resolve
          rejectCreate = reject
        })
      }
      return Promise.resolve(undefined) as never
    })

    const user = userEvent.setup()
    const { rerender } = render(
      <Activity mode="visible">
        <AgentChat
          conversationBootstrap={bootstrap}
          onSessionWorkspaceChange={vi.fn()}
          onEnvironmentSessionUpdated={onEnvironmentSessionUpdated}
          showResourceListControls={false}
        />
      </Activity>
    )

    await user.click(await screen.findByRole('checkbox', { name: 'New worktree' }))
    const capturedSend = mocks.sendViaComposer!

    rerender(
      <Activity mode="hidden">
        <AgentChat
          conversationBootstrap={bootstrap}
          onSessionWorkspaceChange={vi.fn()}
          onEnvironmentSessionUpdated={onEnvironmentSessionUpdated}
          showResourceListControls={false}
        />
      </Activity>
    )

    let cancelledHidden!: Promise<boolean>
    act(() => {
      cancelledHidden = capturedSend({ text: 'Autofix CI' })
    })
    await waitFor(() => expect(createRequests).toHaveLength(1))
    expect(mocks.sendMessage).not.toHaveBeenCalled()

    await act(async () => {
      rejectCreate?.(Object.assign(new Error('Cancelled'), { code: WORKSPACE_ENVIRONMENT_CANCELLED_CODE }))
    })
    expect(await cancelledHidden).toBe(false)
    expect(onEnvironmentSessionUpdated).not.toHaveBeenCalled()
    expect(mocks.sendMessage).not.toHaveBeenCalled()

    let pendingHidden!: Promise<boolean>
    act(() => {
      pendingHidden = capturedSend({ text: 'Autofix CI' })
    })
    await waitFor(() => expect(createRequests).toHaveLength(2))
    expect(mocks.sendMessage).not.toHaveBeenCalled()

    await act(async () => {
      resolveCreate?.(updatedSession)
    })

    expect(await pendingHidden).toBe(true)
    expect(onEnvironmentSessionUpdated).toHaveBeenCalledTimes(1)
    expect(onEnvironmentSessionUpdated).toHaveBeenCalledWith(updatedSession)
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1)
    expect(mocks.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ text: 'Autofix CI' }))
  })

  it('preserves active progress and Cancel across switching to another session and switching back', async () => {
    const createRequests: Array<{ operationId: string }> = []
    let rejectCreate: ((error: unknown) => void) | undefined
    const cancelRequests: Array<{ operationId: string }> = []
    let progressHandler:
      | ((payload: { operationId: string; progress: WorkspaceEnvironmentProgress }) => void)
      | undefined

    vi.spyOn(ipcApi, 'on').mockImplementation((event, callback) => {
      if (event === 'agent.workspace.environment.progress') {
        progressHandler = callback as typeof progressHandler
      }
      return () => {}
    })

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
    const { rerender } = render(
      <AgentChat
        conversationBootstrap={bootstrap}
        onSessionWorkspaceChange={vi.fn()}
        showResourceListControls={false}
      />
    )

    await user.click(await screen.findByRole('checkbox', { name: 'New worktree' }))
    await user.click(screen.getByTestId('composer-send'))
    await waitFor(() => expect(createRequests).toHaveLength(1))

    const otherBootstrap: AgentConversationBootstrap = {
      ...bootstrap,
      session: { ...baseSession, id: 'session-2', name: 'Other session' }
    }
    rerender(
      <AgentChat
        conversationBootstrap={otherBootstrap}
        onSessionWorkspaceChange={vi.fn()}
        showResourceListControls={false}
      />
    )

    expect(screen.getByTestId('composer-send')).toBeEnabled()
    expect(screen.queryByRole('button', { name: i18n.t('agent.session.derived_workspace.cancel') })).toBeNull()

    act(() => {
      progressHandler?.({ operationId: createRequests[0].operationId, progress: { stageKey: 'stages.preparing' } })
    })

    rerender(
      <AgentChat
        conversationBootstrap={bootstrap}
        onSessionWorkspaceChange={vi.fn()}
        showResourceListControls={false}
      />
    )

    expect(await screen.findByText('Preparing files')).toBeInTheDocument()
    const cancelButton = await screen.findByRole('button', {
      name: i18n.t('agent.session.derived_workspace.cancel')
    })
    expect(screen.getByTestId('composer-send')).toBeDisabled()

    await user.click(cancelButton)
    expect(cancelRequests).toEqual([{ operationId: createRequests[0].operationId }])
    expect(mocks.sendMessage).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByTestId('composer-send')).toBeEnabled())
  })

  it('ignores stale create_session completion after replacing the session workspace', async () => {
    let resolveCreate: ((value: unknown) => void) | undefined
    const nextWorkspace = { ...workspace, id: 'workspace-2', name: 'Other workspace', path: '/projects/other' }
    const onEnvironmentSessionUpdated = vi.fn()
    mockUseQuery.mockImplementation((path, options) => {
      const result = defaultQuery(path, options)
      return path === '/agent-workspaces' ? { ...result, data: [workspace, nextWorkspace] } : result
    })

    const requestSpy = vi.spyOn(ipcApi, 'request').mockImplementation((route) => {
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
      pending = mocks.sendViaComposer!({ text: 'Fix CI' })
    })

    const nextBootstrap: AgentConversationBootstrap = {
      ...bootstrap,
      session: { ...baseSession, workspaceId: nextWorkspace.id, workspace: nextWorkspace }
    }
    rerender(
      <AgentChat
        conversationBootstrap={nextBootstrap}
        onSessionWorkspaceChange={vi.fn()}
        onEnvironmentSessionUpdated={onEnvironmentSessionUpdated}
        showResourceListControls={false}
      />
    )

    await act(async () => {
      resolveCreate?.({ ...baseSession, environmentId: 'env-1' })
    })
    expect(await pending).toBe(false)
    expect(onEnvironmentSessionUpdated).not.toHaveBeenCalled()
    expect(mocks.sendMessage).not.toHaveBeenCalled()
    expect(requestSpy).not.toHaveBeenCalledWith('ai.stream.open', expect.anything())
  })

  it('provisions pending worktree before dispatching confirmed plugin turn submissions and blocks unconfirmed/hidden sends', async () => {
    vi.spyOn(dataApiService, 'get').mockResolvedValue(baseSession)
    const callOrder: string[] = []
    const onEnvironmentSessionUpdated = vi.fn()
    vi.spyOn(ipcApi, 'request').mockImplementation((route, input) => {
      if (route === 'agent.workspace.environment.list_provisioners') {
        return Promise.resolve([{ pluginId: 'vcs', provisionerId: 'worktree', labelKey: 'New worktree' }]) as never
      }
      if (route === 'agent.workspace.environment.list_by_workspace') {
        return Promise.resolve({ workspacePath: workspace.path, environments: [] }) as never
      }
      if (route === 'agent.workspace.environment.create_session') {
        callOrder.push('create_session')
        return Promise.resolve({ ...baseSession, environmentId: 'env-plugin-1' }) as never
      }
      if (route === 'plugin.host.call') {
        const payload = input as { path: string[] }
        if (payload.path.join('.') === 'agent.turns.submit') {
          callOrder.push('plugin.agent.turns.submit')
          return Promise.resolve({ ok: true, data: true }) as never
        }
      }
      return Promise.resolve(undefined) as never
    })

    let pluginApi!: PluginApi
    const registration = new UiPluginRegistry(undefined, cherryPluginWindowCommands).registerPlugin(
      defineUiPlugin({
        id: 'github',
        setup({ api }) {
          pluginApi = api
        }
      })
    )
    const confirmSpy = vi.spyOn(popup, 'confirm').mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const user = userEvent.setup()

    const { rerender, unmount } = render(
      <Activity mode="visible">
        <AgentChat
          conversationBootstrap={bootstrap}
          onSessionWorkspaceChange={vi.fn()}
          onEnvironmentSessionUpdated={onEnvironmentSessionUpdated}
          showResourceListControls={false}
        />
      </Activity>
    )

    try {
      await user.click(await screen.findByRole('checkbox', { name: 'New worktree' }))

      // Dismissing confirmation aborts before provisioning or dispatching.
      await expect(pluginApi.agent.turns.submit(baseSession.id, 'Fix CI prompt')).resolves.toBe(false)
      expect(confirmSpy).toHaveBeenCalledTimes(1)
      const confirmation = render(confirmSpy.mock.calls[0][0].content)
      expect(confirmation.container).toHaveTextContent(baseSession.name)
      expect(confirmation.container).toHaveTextContent(workspace.name)
      expect(confirmation.container).toHaveTextContent(workspace.path)
      expect(callOrder).toEqual([])

      // Approving confirmation provisions pending worktree before dispatching plugin turn.
      await expect(pluginApi.agent.turns.submit(baseSession.id, 'Fix CI prompt')).resolves.toBe(true)
      expect(confirmSpy).toHaveBeenCalledTimes(2)
      expect(callOrder).toEqual(['create_session', 'plugin.agent.turns.submit'])
      expect(ipcApi.request).toHaveBeenCalledWith(
        'plugin.host.call',
        expect.objectContaining({
          path: ['agent', 'turns', 'submit'],
          input: { sessionId: baseSession.id, text: 'Fix CI prompt' }
        })
      )
      expect(onEnvironmentSessionUpdated).toHaveBeenCalledTimes(1)

      // Hidden empty session with a new pending worktree selection must not bypass provisioning.
      agentWorkspaceProvisioningService.setPendingProvision(baseSession.id, workspace.id, {
        pluginId: 'vcs',
        provisionerId: 'worktree',
        labelKey: 'New worktree',
        options: {}
      })
      rerender(
        <Activity mode="hidden">
          <AgentChat
            conversationBootstrap={bootstrap}
            onSessionWorkspaceChange={vi.fn()}
            onEnvironmentSessionUpdated={onEnvironmentSessionUpdated}
            showResourceListControls={false}
          />
        </Activity>
      )
      await expect(pluginApi.agent.turns.submit(baseSession.id, 'Stale prompt')).resolves.toBe(false)
      expect(confirmSpy).toHaveBeenCalledTimes(2)
      expect(callOrder).toEqual(['create_session', 'plugin.agent.turns.submit'])
    } finally {
      unmount()
      registration.dispose()
    }
  })
  it('captures image and file attachments in the pending prompt preview', async () => {
    let rejectCreate: ((error: unknown) => void) | undefined
    vi.spyOn(ipcApi, 'request').mockImplementation((route) => {
      if (route === 'agent.workspace.environment.list_provisioners') {
        return Promise.resolve([{ pluginId: 'vcs', provisionerId: 'worktree', labelKey: 'New worktree' }]) as never
      }
      if (route === 'agent.workspace.environment.list_by_workspace') {
        return Promise.resolve({ workspacePath: workspace.path, environments: [] }) as never
      }
      if (route === 'agent.workspace.environment.create_session') {
        return new Promise((_resolve, reject) => {
          rejectCreate = reject
        })
      }
      if (route === 'agent.workspace.environment.cancel') {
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

    let pending!: Promise<boolean>
    act(() => {
      pending = mocks.sendViaComposer!({ text: 'Check attachment' }, {
        body: {
          userMessageParts: [
            { type: 'text', text: 'Check attachment' },
            { type: 'file', mediaType: 'image/png', url: 'file:///tmp/shot.png', filename: 'shot.png' },
            { type: 'file', mediaType: 'application/pdf', url: 'file:///tmp/spec.pdf', filename: 'spec.pdf' }
          ]
        }
      } as never)
    })

    expect(agentWorkspaceProvisioningService.getSnapshot(baseSession.id).activity).toMatchObject({
      text: 'Check attachment',
      files: ['spec.pdf'],
      images: [{ url: 'file:///tmp/shot.png' }]
    })

    await act(async () => {
      agentWorkspaceProvisioningService.cancel(baseSession.id)
      await pending
    })
  })
})
