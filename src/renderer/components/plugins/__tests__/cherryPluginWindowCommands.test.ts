import i18n from 'i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import { permanentDeletePopup } from '@renderer/components/chat/DeleteConversationOwnerConfirmDialog'
import * as useDataApi from '@renderer/data/hooks/useDataApi'
import { subscribeCloseConversationTabs } from '@renderer/hooks/tab'
import { ipcApi } from '@renderer/ipc'
import * as agentTurns from '@renderer/services/agentTurns'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

import { cherryPluginWindowCommands } from '../cherryPluginWindowCommands'

const sampleSession = {
  id: 'session-1',
  agentId: 'agent-1',
  name: 'Review Session',
  isNameManuallyEdited: false,
  workspaceId: 'ws-1',
  workspace: {
    id: 'ws-1',
    name: 'Repo',
    path: '/repo',
    kind: 'local',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  },
  environment: null,
  orderKey: 'a0',
  lastActivityAt: '2026-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

describe('cherryPluginWindowCommands', () => {
  beforeEach(() => {
    vi.spyOn(dataApiService, 'get').mockResolvedValue(sampleSession)
    vi.spyOn(agentTurns, 'isAgentSessionBusy').mockReturnValue(false)
    vi.spyOn(useDataApi, 'invalidateDataApiCache').mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('passes session metadata to permanentDeletePopup and performs permanent deletion cleanly', async () => {
    const closeTabsListener = vi.fn()
    const unsubscribe = subscribeCloseConversationTabs(closeTabsListener)
    const ipcSpy = vi.spyOn(ipcApi, 'request').mockResolvedValue({ deletedIds: ['session-1'], failed: [] })
    const popupSpy = vi.spyOn(permanentDeletePopup, 'show').mockImplementation(async (options) => {
      await options.action(false)
      return true
    })

    try {
      const deleted = await cherryPluginWindowCommands.agent?.sessions?.requestDeletion?.('session-1')
      expect(deleted).toBe(true)
      expect(dataApiService.get).toHaveBeenCalledWith('/agent-sessions/session-1')
      expect(popupSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'conversation',
          target: 'session',
          sessionId: 'session-1',
          name: 'Review Session',
          workspace: sampleSession.workspace,
          environment: undefined
        })
      )
      expect(ipcSpy).toHaveBeenCalledWith('ai.agent.session.delete_permanently', {
        sessionIds: ['session-1']
      })
      expect(closeTabsListener).toHaveBeenCalledWith('agents', ['session-1'])
      expect(useDataApi.invalidateDataApiCache).toHaveBeenCalledWith([
        '/agent-sessions',
        '/agent-workspaces',
        '/pins',
        '/agent-channels'
      ])
    } finally {
      unsubscribe()
    }
  })

  it('refuses permanent deletion when the session is busy', async () => {
    vi.spyOn(agentTurns, 'isAgentSessionBusy').mockReturnValue(true)
    const ipcSpy = vi.spyOn(ipcApi, 'request')
    vi.spyOn(permanentDeletePopup, 'show').mockImplementation(async (options) => {
      await options.action(false)
      return true
    })

    await expect(cherryPluginWindowCommands.agent?.sessions?.requestDeletion?.('session-1')).rejects.toThrow(
      i18n.t('recycle_bin.delete.busy')
    )
    expect(ipcSpy).not.toHaveBeenCalled()
  })

  it('surfaces stale error without closing tabs when deletedIds excludes the session', async () => {
    const closeTabsListener = vi.fn()
    const unsubscribe = subscribeCloseConversationTabs(closeTabsListener)
    vi.spyOn(ipcApi, 'request').mockResolvedValue({ deletedIds: [], failed: [] })
    vi.spyOn(permanentDeletePopup, 'show').mockImplementation(async (options) => {
      await options.action(false)
      return true
    })

    try {
      await expect(cherryPluginWindowCommands.agent?.sessions?.requestDeletion?.('session-1')).rejects.toThrow(
        i18n.t('recycle_bin.delete.stale')
      )
      expect(closeTabsListener).not.toHaveBeenCalled()
      expect(useDataApi.invalidateDataApiCache).toHaveBeenCalledWith([
        '/agent-sessions',
        '/agent-workspaces',
        '/pins',
        '/agent-channels'
      ])
    } finally {
      unsubscribe()
    }
  })

  it('maps pinned errors and generic IPC errors while still invalidating caches', async () => {
    vi.spyOn(permanentDeletePopup, 'show').mockImplementation(async (options) => {
      await options.action(false)
      return true
    })

    vi.spyOn(ipcApi, 'request').mockRejectedValueOnce(new IpcError(aiErrorCodes.AI_AGENT_SESSION_PINNED, 'Pinned'))
    await expect(cherryPluginWindowCommands.agent?.sessions?.requestDeletion?.('session-1')).rejects.toThrow(
      i18n.t('recycle_bin.delete.pinned')
    )

    vi.spyOn(ipcApi, 'request').mockRejectedValueOnce(new Error('disk offline'))
    await expect(cherryPluginWindowCommands.agent?.sessions?.requestDeletion?.('session-1')).rejects.toThrow(
      'disk offline'
    )
    expect(useDataApi.invalidateDataApiCache).toHaveBeenCalledTimes(2)
  })
})
