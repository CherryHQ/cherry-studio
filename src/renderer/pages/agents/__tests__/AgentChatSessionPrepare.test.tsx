import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUseDataApiUtils, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, render, waitFor } from '@testing-library/react'
import type { PropsWithChildren, ReactNode } from 'react'
import { SWRConfig } from 'swr'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import i18n from '@renderer/i18n/resolver'
import { toast } from '@renderer/services/toast'
import { aiErrorCodes } from '@shared/ipc/errors/ai'

import AgentChat from '../AgentChat'
import type { AgentConversationBootstrap } from '../useAgentConversationBootstrap'

const history = vi.hoisted(() => ({
  messages: [],
  persistedPartsByMessageId: {},
  refresh: vi.fn()
}))
const defaultQuery = mockUseQuery.getMockImplementation()!

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

vi.mock('@renderer/components/chat/shell/ConversationShell', () => ({
  default: ({ topBar, center }: { topBar?: ReactNode; center?: ReactNode }) => (
    <>
      <header>{topBar}</header>
      <main>{center}</main>
    </>
  )
}))

vi.mock('../AgentChatMain', () => ({ default: () => null }))
vi.mock('../AgentComposerSlot', () => ({
  default: ({ aboveControls }: { aboveControls?: ReactNode }) => <>{aboveControls}</>
}))
vi.mock('../components/AgentRightPane', () => ({
  AgentRightPane: {
    Scope: ({ children }: PropsWithChildren) => <>{children}</>,
    Viewport: () => null,
    BottomViewport: () => null,
    Shortcuts: () => null
  },
  AgentTaskProgressCapsule: () => null,
  useOptionalAgentRightPaneActions: () => undefined,
  useOptionalAgentWorkbench: () => null
}))
vi.mock('@renderer/hooks/useAgentSessionParts', () => ({
  useAgentSessionParts: () => ({
    messages: history.messages,
    persistedPartsByMessageId: history.persistedPartsByMessageId,
    isLoading: false,
    hasOlder: false,
    refresh: history.refresh
  })
}))
vi.mock('@renderer/hooks/useChatWithHistory', () => ({
  useChatWithHistory: () => ({ activeExecutions: [], sendMessage: vi.fn(), stop: vi.fn() })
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
const bootstrap: AgentConversationBootstrap = {
  session: {
    id: 'session-1',
    agentId: 'agent-1',
    name: 'Prepare failure conversation',
    isNameManuallyEdited: false,
    workspaceId: workspace.id,
    workspace,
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
      name: 'My agent',
      avatarSrc: 'file:///avatars/agent.webp',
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

describe('AgentChat session prepare failure recovery (#29758)', () => {
  beforeEach(async () => {
    HTMLElement.prototype.scrollIntoView = () => {}
    MockUseCacheUtils.resetMocks()
    MockUseDataApiUtils.resetMocks()
    MockUsePreferenceUtils.resetMocks()
    mockUseQuery.mockImplementation((path, options) => {
      const result = defaultQuery(path, options)
      return path === '/agent-workspaces' ? { ...result, data: [workspace] } : result
    })
    await i18n.changeLanguage('en-US')
    vi.mocked(window.api.ipcApi.request).mockReset()
  })

  it('shows a localized retryable toast when opening a session fails with close_failed and recovers on retry', async () => {
    let commandCalls = 0
    vi.mocked(window.api.ipcApi.request).mockImplementation(async (route) => {
      if (route === 'ai.agent.session.commands') {
        commandCalls += 1
        if (commandCalls === 1) {
          return {
            ok: false,
            error: {
              code: aiErrorCodes.AI_AGENT_SESSION_EDIT_FAILED,
              message: 'close_failed',
              data: { reason: 'close_failed' }
            }
          }
        }
        return { ok: true, data: undefined }
      }
      return {
        ok: true,
        data:
          route === 'computer_use.get_approvals' || route === 'agent.workspace.environment.list_provisioners'
            ? []
            : route === 'agent.workspace.environment.list_by_workspace'
              ? { workspacePath: workspace.path, environments: [] }
              : { pathKind: 'directory', targets: [{ id: 'file_manager', kind: 'file_manager' }] }
      }
    })

    const { unmount } = render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <AgentChat conversationBootstrap={bootstrap} showResourceListControls={false} />
      </SWRConfig>
    )

    await waitFor(() =>
      expect(toast.errorFromException).toHaveBeenCalledWith(
        expect.objectContaining({
          code: aiErrorCodes.AI_AGENT_SESSION_EDIT_FAILED,
          data: { reason: 'close_failed' }
        }),
        expect.objectContaining({
          key: 'agent-session-prepare:session-1',
          actions: { retry: expect.any(Function) },
          isCurrent: expect.any(Function)
        })
      )
    )
    const call = vi.mocked(toast.errorFromException).mock.calls[0]
    const retryFn = call[1]!.actions!.retry!
    const retryResult = await act(() => retryFn())
    expect(retryResult).toBe(false)
    expect(commandCalls).toBe(2)
    unmount()
  })

  it('dismisses the prepare error toast when leaving the session', async () => {
    vi.mocked(window.api.ipcApi.request).mockImplementation(async (route) => {
      if (route === 'ai.agent.session.commands') {
        return {
          ok: false,
          error: {
            code: aiErrorCodes.AI_AGENT_SESSION_EDIT_FAILED,
            message: 'close_failed',
            data: { reason: 'close_failed' }
          }
        }
      }
      return {
        ok: true,
        data:
          route === 'computer_use.get_approvals' || route === 'agent.workspace.environment.list_provisioners'
            ? []
            : route === 'agent.workspace.environment.list_by_workspace'
              ? { workspacePath: workspace.path, environments: [] }
              : { pathKind: 'directory', targets: [{ id: 'file_manager', kind: 'file_manager' }] }
      }
    })

    const { unmount } = render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <AgentChat conversationBootstrap={bootstrap} showResourceListControls={false} />
      </SWRConfig>
    )

    await waitFor(() => expect(toast.errorFromException).toHaveBeenCalledTimes(1))
    unmount()
    expect(toast.closeToast).toHaveBeenCalledWith('agent-session-prepare:session-1')
  })
})
