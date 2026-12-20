import { render } from '@testing-library/react'
import i18n from 'i18next'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { defineUiPlugin, getPluginI18nNamespace } from '@cherrystudio/plugin-sdk/ui'
import { dataApiService } from '@data/DataApiService'
import { permanentDeletePopup } from '@renderer/components/chat/DeleteConversationOwnerConfirmDialog'
import * as useDataApi from '@renderer/data/hooks/useDataApi'
import { subscribeCloseConversationTabs } from '@renderer/hooks/tab'
import { ipcApi } from '@renderer/ipc'
import { registerAgentSessionTurnTarget } from '@renderer/services/agentSessionTurnGate'
import * as agentTurns from '@renderer/services/agentTurns'
import { agentWorkspaceProvisioningService } from '@renderer/services/AgentWorkspaceProvisioningService'
import { UiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { popup } from '@renderer/services/popup'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

import { cherryPluginWindowCommands, createCherryPluginWindowCommands } from '../cherryPluginWindowCommands'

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

  describe('plugin turn confirmation', () => {
    const registry = new UiPluginRegistry()
    const commands = createCherryPluginWindowCommands(registry)
    const pluginId = 'builtin.github'
    const sessionId = 'a7756195-e394-4854-985b-e3d1616a4c0d'
    const request = { pluginId, sessionId, text: 'Fix CI' }

    beforeEach(() => {
      const registration = registry.registerPlugin(
        defineUiPlugin({ id: pluginId, settings: { titleKey: 'plugin.title', schema: [] }, setup() {} })
      )
      const ns = getPluginI18nNamespace(pluginId)
      const language = i18n.language
      i18n.addResourceBundle(language, ns, { 'plugin.title': 'GitHub' })
      vi.mocked(dataApiService.get).mockResolvedValue({ ...sampleSession, id: sessionId })
      return () => {
        registration.dispose()
        i18n.removeResourceBundle(language, ns)
      }
    })

    function mountTarget(active: boolean, name = sampleSession.name) {
      const runWithProvision = vi.fn(async (fn: () => Promise<boolean>) => fn())
      const unregister = registerAgentSessionTurnTarget({
        sessionId,
        getSessionName: () => name,
        isActive: () => active,
        isEligible: () => true,
        runWithProvision
      })
      return { unregister, runWithProvision }
    }

    function expectLabels(content: ReactNode, name: string) {
      const { container } = render(content)
      expect(container.textContent).toContain('GitHub')
      expect(container.textContent).toContain(name)
      expect(container.textContent).not.toContain(pluginId)
      expect(container.textContent).not.toContain(sessionId)
    }

    it.each(['active', 'unopened'])(
      'shows readable names and respects both choices for an %s session',
      async (state) => {
        const target = state === 'active' ? mountTarget(true) : undefined
        const dispatch = vi.fn(async () => true)
        const confirm = vi.spyOn(popup, 'confirm').mockResolvedValue(false)
        const submit = () => commands.agent?.turns?.submit?.({ ...request, dispatch })
        try {
          await expect(submit()).resolves.toBe(false)
          expectLabels(confirm.mock.calls[0][0].content, 'Review Session')
          expect(dispatch).not.toHaveBeenCalled()
          if (target) expect(target.runWithProvision).not.toHaveBeenCalled()
          else expect(dataApiService.get).toHaveBeenCalledWith(`/agent-sessions/${sessionId}`)

          confirm.mockResolvedValue(true)
          await expect(submit()).resolves.toBe(true)
          if (target) expect(target.runWithProvision).toHaveBeenCalledWith(dispatch)
          expect(dispatch).toHaveBeenCalledTimes(1)
        } finally {
          target?.unregister()
        }
      }
    )

    it.each(['empty name', 'read failure'])('keeps the session ID hidden on %s', async (reason) => {
      if (reason === 'empty name')
        vi.mocked(dataApiService.get).mockResolvedValueOnce({ ...sampleSession, id: sessionId, name: '' })
      else vi.mocked(dataApiService.get).mockRejectedValueOnce(new Error('offline'))
      const confirm = vi.spyOn(popup, 'confirm').mockResolvedValue(true)
      const dispatch = vi.fn(async () => true)
      await expect(commands.agent?.turns?.submit?.({ ...request, dispatch })).resolves.toBe(true)
      expectLabels(confirm.mock.calls[0][0].content, i18n.t('common.unnamed'))
      expect(dispatch).toHaveBeenCalledTimes(1)
    })

    it.each(['active', 'unopened'])(
      'falls back to the unnamed placeholder for a zero-width-only name on an %s session',
      async (state) => {
        const zeroWidthName = '\u200B\u200C\u200D\u2060'
        const target = state === 'active' ? mountTarget(true, zeroWidthName) : undefined
        if (!target)
          vi.mocked(dataApiService.get).mockResolvedValueOnce({ ...sampleSession, id: sessionId, name: zeroWidthName })
        const confirm = vi.spyOn(popup, 'confirm').mockResolvedValue(true)
        const dispatch = vi.fn(async () => true)
        try {
          await expect(commands.agent?.turns?.submit?.({ ...request, dispatch })).resolves.toBe(true)
          const { container } = render(confirm.mock.calls[0][0].content)
          expect(container.textContent).toContain(i18n.t('common.unnamed'))
          expect(container.textContent).not.toContain(zeroWidthName)
        } finally {
          target?.unregister()
        }
      }
    )

    it.each(['abort', 'inactive', 'pending provision'])(
      'skips confirmation on %s during session lookup',
      async (change) => {
        const confirm = vi.spyOn(popup, 'confirm').mockResolvedValue(true)
        const dispatch = vi.fn(async () => true)
        const controller = new AbortController()
        const pending = commands.agent?.turns?.submit?.({
          ...request,
          signal: controller.signal,
          dispatch
        })
        const target = change === 'inactive' ? mountTarget(false) : undefined
        try {
          if (change === 'abort') controller.abort()
          if (change === 'pending provision') {
            vi.spyOn(agentWorkspaceProvisioningService, 'getSnapshot').mockReturnValue({
              ...agentWorkspaceProvisioningService.getSnapshot(sessionId),
              pendingProvision: { pluginId: 'vcs', provisionerId: 'worktree', labelKey: 'New worktree', options: {} }
            })
          }
          await expect(pending).resolves.toBe(false)
          expect(confirm).not.toHaveBeenCalled()
          expect(dispatch).not.toHaveBeenCalled()
        } finally {
          target?.unregister()
        }
      }
    )

    it('uses the live name and provisioning when the session opens during lookup', async () => {
      const confirm = vi.spyOn(popup, 'confirm').mockResolvedValue(true)
      const dispatch = vi.fn(async () => true)
      const pending = commands.agent?.turns?.submit?.({ ...request, dispatch })
      const target = mountTarget(true, 'Renamed Session')
      try {
        await expect(pending).resolves.toBe(true)
        expectLabels(confirm.mock.calls[0][0].content, 'Renamed Session')
        expect(target.runWithProvision).toHaveBeenCalledWith(dispatch)
        expect(dispatch).toHaveBeenCalledTimes(1)
      } finally {
        target.unregister()
      }
    })
  })

  it('confirms active eligible turn submissions and provisions before dispatching', async () => {
    const events: string[] = []
    const dispatch = vi.fn(async () => {
      events.push('dispatch')
      return true
    })
    const unregister = registerAgentSessionTurnTarget({
      sessionId: 'session-1',
      getSessionName: () => 'Review Session',
      isActive: () => true,
      isEligible: () => true,
      runWithProvision: async (fn) => {
        events.push('provision')
        return fn()
      }
    })
    const confirmSpy = vi.spyOn(popup, 'confirm').mockResolvedValueOnce(true)

    try {
      const sent = await cherryPluginWindowCommands.agent?.turns?.submit?.({
        pluginId: 'github',
        sessionId: 'session-1',
        text: 'Fix CI',
        dispatch
      })
      expect(sent).toBe(true)
      expect(confirmSpy).toHaveBeenCalledTimes(1)
      expect(events).toEqual(['provision', 'dispatch'])
    } finally {
      unregister()
    }
  })

  it('rejects inactive, dismissed, or hidden-with-pending-provision turn submissions', async () => {
    const dispatch = vi.fn(async () => true)
    const confirmSpy = vi.spyOn(popup, 'confirm').mockResolvedValue(false)

    const unregisterInactive = registerAgentSessionTurnTarget({
      sessionId: 'session-1',
      getSessionName: () => 'Review Session',
      isActive: () => false,
      isEligible: () => false,
      runWithProvision: async (fn) => fn()
    })
    try {
      await expect(
        cherryPluginWindowCommands.agent?.turns?.submit?.({
          pluginId: 'github',
          sessionId: 'session-1',
          text: 'Fix CI',
          dispatch
        })
      ).resolves.toBe(false)
      expect(confirmSpy).not.toHaveBeenCalled()
    } finally {
      unregisterInactive()
    }

    vi.spyOn(agentWorkspaceProvisioningService, 'getSnapshot').mockReturnValueOnce({
      workspaceId: 'ws-1',
      pendingProvision: { pluginId: 'vcs', provisionerId: 'worktree', labelKey: 'New worktree', options: {} },
      operationId: null,
      progress: null,
      environmentSwitching: false
    })
    await expect(
      cherryPluginWindowCommands.agent?.turns?.submit?.({
        pluginId: 'github',
        sessionId: 'session-hidden',
        text: 'Fix CI',
        dispatch
      })
    ).resolves.toBe(false)
    expect(confirmSpy).not.toHaveBeenCalled()

    const unregisterActive = registerAgentSessionTurnTarget({
      sessionId: 'session-1',
      getSessionName: () => 'Review Session',
      isActive: () => true,
      isEligible: () => true,
      runWithProvision: async (fn) => fn()
    })
    try {
      await expect(
        cherryPluginWindowCommands.agent?.turns?.submit?.({
          pluginId: 'github',
          sessionId: 'session-1',
          text: 'Fix CI',
          dispatch
        })
      ).resolves.toBe(false)
      expect(confirmSpy).toHaveBeenCalledTimes(1)
      expect(dispatch).not.toHaveBeenCalled()
    } finally {
      unregisterActive()
    }
  })

  it('aborts confirmed submission when target unregisters or lifetime aborts while popup.confirm is open', async () => {
    const runWithProvision = vi.fn(async (fn: () => Promise<boolean>) => fn())
    const dispatch = vi.fn(async () => true)

    let resolveFirstConfirm!: (confirmed: boolean) => void
    const confirmSpy = vi
      .spyOn(popup, 'confirm')
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveFirstConfirm = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveSecondConfirm = resolve
          })
      )
    let resolveSecondConfirm!: (confirmed: boolean) => void

    const unregister1 = registerAgentSessionTurnTarget({
      sessionId: 'session-race',
      getSessionName: () => 'Review Session',
      isActive: () => true,
      isEligible: () => true,
      runWithProvision
    })

    const unmountPending = cherryPluginWindowCommands.agent?.turns?.submit?.({
      pluginId: 'github',
      sessionId: 'session-race',
      text: 'Fix CI',
      dispatch
    })
    await Promise.resolve()
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    unregister1()
    resolveFirstConfirm(true)
    await expect(unmountPending).resolves.toBe(false)
    expect(runWithProvision).not.toHaveBeenCalled()
    expect(dispatch).not.toHaveBeenCalled()

    const unregister2 = registerAgentSessionTurnTarget({
      sessionId: 'session-abort',
      getSessionName: () => 'Review Session',
      isActive: () => true,
      isEligible: () => true,
      runWithProvision
    })
    const controller = new AbortController()
    try {
      const abortPending = cherryPluginWindowCommands.agent?.turns?.submit?.({
        pluginId: 'github',
        sessionId: 'session-abort',
        text: 'Fix CI',
        signal: controller.signal,
        dispatch
      })
      await Promise.resolve()
      expect(confirmSpy).toHaveBeenCalledTimes(2)
      controller.abort()
      resolveSecondConfirm(true)
      await expect(abortPending).resolves.toBe(false)
      expect(runWithProvision).not.toHaveBeenCalled()
      expect(dispatch).not.toHaveBeenCalled()
    } finally {
      unregister2()
    }
  })
})
