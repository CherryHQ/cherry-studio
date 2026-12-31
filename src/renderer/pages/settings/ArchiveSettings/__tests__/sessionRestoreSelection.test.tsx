import { act, renderHook, waitFor } from '@testing-library/react'
import { createElement, type PropsWithChildren } from 'react'
import { SWRConfig } from 'swr'
import { describe, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import { useInvalidateCache } from '@data/hooks/useDataApi'
import { useActiveSession, useSessions } from '@renderer/hooks/agent/useSession'
import { useRestoreSessionForUndo } from '@renderer/hooks/useConversationRestore'
import { useActiveTopic, useTopicMutations } from '@renderer/hooks/useTopic'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

import { useSessionArchiveActions, useTopicArchiveActions } from '../useArchiveActions'

vi.unmock('@data/hooks/useDataApi')
const request = vi.hoisted(() => vi.fn())
vi.mock('@renderer/ipc', () => ({ ipcApi: { request }, useIpcOn: vi.fn() }))
vi.mock('@renderer/hooks/tab', () => ({ useCloseConversationTabs: () => vi.fn() }))

const restoredSession: AgentSessionEntity = {
  id: 'restored-session',
  agentId: 'restored-agent',
  name: 'Restored task',
  workspaceId: 'workspace-1',
  workspace: {
    id: 'workspace-1',
    name: 'Workspace',
    path: '/tmp/workspace',
    type: 'user',
    orderKey: 'a0',
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z'
  },
  orderKey: 'a0',
  isNameManuallyEdited: false,
  lastActivityAt: '2024-01-01T00:00:00Z',
  createdAt: '2024-01-01T00:00:00Z',
  updatedAt: '2024-01-01T00:00:00Z'
}

function withCache() {
  const cache = new Map()
  return ({ children }: PropsWithChildren) => createElement(SWRConfig, { value: { provider: () => cache } }, children)
}

describe('restored conversation selection', () => {
  it.each(['undo', 'archive'])(
    'opens a topic restored through %s while its next detail request is pending',
    async (source) => {
      const topic = {
        id: 'topic-1',
        name: 'Project notes',
        orderKey: 'a0',
        isNameManuallyEdited: false,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        lastActivityAt: '2026-01-01T00:00:00Z'
      }
      vi.mocked(dataApiService.get).mockResolvedValue(topic)
      vi.mocked(dataApiService.post).mockResolvedValue(topic)
      const initialProps: { id: string | null } = { id: topic.id }
      const { result, rerender } = renderHook(
        ({ id }: { id: string | null }) => ({
          active: useActiveTopic({ activeTopicId: id, setActiveTopicId: vi.fn() }),
          mutations: useTopicMutations(),
          archive: useTopicArchiveActions(async () => undefined),
          invalidate: useInvalidateCache()
        }),
        { initialProps, wrapper: withCache() }
      )
      await waitFor(() => expect(result.current.active.activeTopic?.id).toBe(topic.id))
      vi.mocked(dataApiService.get).mockRejectedValue(DataApiErrorFactory.notFound('Topic', topic.id))
      await act(async () => result.current.invalidate(`/topics/${topic.id}`))
      await waitFor(() => expect(result.current.active.error).toBeDefined())
      rerender({ id: null })
      const pending = Promise.withResolvers<typeof topic>()
      vi.mocked(dataApiService.get).mockReturnValue(pending.promise)
      await act(async () => {
        if (source === 'undo') await result.current.mutations.restoreTopic(topic.id)
        else await result.current.archive.onRestore({ id: topic.id, name: topic.name, deletedAt: 1 })
      })
      rerender({ id: topic.id })

      expect(result.current.active.activeTopic?.id).toBe(topic.id)
      expect(result.current.active.error).toBeUndefined()
      await act(async () => pending.resolve(topic))
    }
  )

  it.each(['undo', 'archive', 'group undo'] as const)(
    'selects a task restored through %s without retaining its archived not-found result',
    async (source) => {
      vi.mocked(dataApiService.get).mockRejectedValue(DataApiErrorFactory.notFound('Session', restoredSession.id))
      request.mockResolvedValue(restoredSession)
      const initialProps: { id: string | null } = { id: restoredSession.id }
      const { result, rerender } = renderHook(
        ({ id }: { id: string | null }) => ({
          active: useActiveSession({ activeSessionId: id, setActiveSessionId: vi.fn() }),
          restoreGrouped: useRestoreSessionForUndo(),
          source: useSessions(undefined, { enabled: false }),
          archive: useSessionArchiveActions(async () => undefined)
        }),
        { initialProps, wrapper: withCache() }
      )
      await waitFor(() => expect(result.current.active.error).toBeDefined())
      rerender({ id: null })
      vi.mocked(dataApiService.get).mockResolvedValue(restoredSession)
      await act(async () => {
        if (source === 'undo') await result.current.source.restoreSession(restoredSession.id)
        else if (source === 'group undo') await result.current.restoreGrouped(restoredSession.id)
        else
          await result.current.archive.onRestore({ id: restoredSession.id, name: restoredSession.name, deletedAt: 1 })
      })
      rerender({ id: restoredSession.id })

      expect(result.current.active.error).toBeUndefined()
      expect(result.current.active.session).toEqual(restoredSession)
    }
  )
})
