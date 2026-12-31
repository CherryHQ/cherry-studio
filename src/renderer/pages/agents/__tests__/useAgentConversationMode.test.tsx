import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { AgentSessionsSource } from '@renderer/hooks/resourceViewSources'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'

import { useAgentConversationMode } from '../useAgentConversationMode'

function makeSession(id: string, workspaceType: 'system' | 'user'): AgentSessionEntity {
  return {
    id,
    name: id,
    agentId: 'agent-1',
    workspaceId: workspaceType === 'user' ? 'ws-user-1' : 'ws-sys-1',
    workspace: {
      id: workspaceType === 'user' ? 'ws-user-1' : 'ws-sys-1',
      name: workspaceType === 'user' ? 'Project' : 'System',
      path: workspaceType === 'user' ? '/tmp/project' : '/tmp/system',
      type: workspaceType === 'user' ? AGENT_WORKSPACE_TYPE.USER : AGENT_WORKSPACE_TYPE.SYSTEM
    }
  } as unknown as AgentSessionEntity
}

function makeSource(sessions: AgentSessionEntity[]): AgentSessionsSource {
  return {
    sessions,
    readSessionListItems: () => sessions
  } as unknown as AgentSessionsSource
}

describe('useAgentConversationMode', () => {
  it('filters sidebar sessions strictly by the active Chat or Work mode', () => {
    const chatSession = makeSession('chat-1', 'system')
    const workSession = makeSession('work-1', 'user')
    const source = makeSource([chatSession, workSession])

    const syncRouteMode = vi.fn()

    const { result, rerender } = renderHook(
      ({ visibleSession }: { visibleSession: AgentSessionEntity }) =>
        useAgentConversationMode({
          routeMode: undefined,
          routeSessionId: visibleSession.id,
          visibleSession,
          agentSessionsSource: source,
          openTab: vi.fn(),
          syncRouteMode,
          closeHistoryRecords: vi.fn(),
          activateSession: vi.fn(),
          createAndActivateEmptySession: vi.fn().mockResolvedValue(null)
        }),
      { initialProps: { visibleSession: chatSession } }
    )

    expect(result.current.conversationMode).toBe('chat')
    expect(syncRouteMode).toHaveBeenCalledWith('chat')
    expect(result.current.modeScopedSessions.map((s) => s.id)).toEqual(['chat-1'])
    expect(result.current.modeScopedSessionsSource.sessions.map((s) => s.id)).toEqual(['chat-1'])
    expect(result.current.modeScopedSessionsSource.readSessionListItems().map((s) => s.id)).toEqual(['chat-1'])

    rerender({ visibleSession: workSession })

    expect(result.current.conversationMode).toBe('work')
    expect(syncRouteMode).toHaveBeenCalledWith('work')
    expect(result.current.modeScopedSessions.map((s) => s.id)).toEqual(['work-1'])
    expect(result.current.modeScopedSessionsSource.sessions.map((s) => s.id)).toEqual(['work-1'])
    expect(result.current.modeScopedSessionsSource.readSessionListItems().map((s) => s.id)).toEqual(['work-1'])
  })

  it('switches to a session in the target mode and opens modes in a new tab with forceNew', async () => {
    const chatSession = makeSession('chat-1', 'system')
    const workSession = makeSession('work-1', 'user')
    const source = makeSource([chatSession, workSession])
    const openTab = vi.fn()
    const activateSession = vi.fn()
    const closeHistoryRecords = vi.fn()

    const { result } = renderHook(() =>
      useAgentConversationMode({
        routeMode: 'chat',
        routeSessionId: chatSession.id,
        visibleSession: chatSession,
        agentSessionsSource: source,
        openTab,
        closeHistoryRecords,
        activateSession,
        createAndActivateEmptySession: vi.fn().mockResolvedValue(null)
      })
    )

    await act(async () => {
      await result.current.handleConversationModeChange('work')
    })
    expect(closeHistoryRecords).toHaveBeenCalledOnce()
    expect(activateSession).toHaveBeenCalledWith(workSession)

    result.current.handleOpenConversationModeInNewTab('work')
    expect(openTab).toHaveBeenCalledWith('/app/agents?mode=work', { forceNew: true })
  })
})
