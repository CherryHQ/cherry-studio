import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { cleanup, render } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { loggerService } from '@logger'
import { CommandContextKeyProvider } from '@renderer/components/command/CommandContextKeyProvider'
import { CommandProvider } from '@renderer/components/command/CommandProvider'
import { ipcApi } from '@renderer/ipc'
import { externalOpenTargetService } from '@renderer/services/externalOpenTargetService'
import { toast } from '@renderer/services/toast'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

import { AgentWorkspaceOpenShortcut } from '../AgentWorkspaceOpenShortcut'

const state = vi.hoisted(() => ({ active: true, selectedTarget: { id: 'vscode' }, openTarget: vi.fn() }))
vi.mock('@renderer/hooks/tab', () => ({ useIsActiveTab: () => state.active }))
vi.mock('@renderer/hooks/useExternalOpenTargets', () => ({ usePreferredExternalOpenTarget: () => state }))

function mount(workspacePath = '/workspace', options?: { sessionId?: string }) {
  const tree = () => (
    <CommandContextKeyProvider>
      <CommandProvider>
        <AgentWorkspaceOpenShortcut workspacePath={workspacePath} sessionId={options?.sessionId} />
      </CommandProvider>
    </CommandContextKeyProvider>
  )
  const view = render(tree())
  return { user: userEvent.setup(), refresh: () => view.rerender(tree()) }
}

describe('AgentWorkspaceOpenShortcut', () => {
  beforeEach(() => {
    state.active = true
    state.selectedTarget = { id: 'vscode' }
    state.openTarget.mockReset()
    vi.restoreAllMocks()
    vi.mocked(toast.error).mockClear()
    MockUsePreferenceUtils.resetMocks()
  })
  afterEach(cleanup)

  it('opens the latest selected default without requiring a visible card', async () => {
    const { user, refresh } = mount()
    await user.keyboard('{Control>}o{/Control}')
    expect(state.openTarget.mock.calls).toEqual([[{ id: 'vscode' }]])
    state.selectedTarget = { id: 'finder' }
    refresh()
    await user.keyboard('{Control>}o{/Control}')
    expect(state.openTarget.mock.calls).toEqual([[{ id: 'vscode' }], [{ id: 'finder' }]])
  })

  it('uses a customized binding instead of the default', async () => {
    MockUsePreferenceUtils.setPreferenceValue('shortcut.agent.workspace.open', {
      binding: ['CommandOrControl', 'L'],
      enabled: true
    })
    const { user } = mount()
    await user.keyboard('{Control>}o{/Control}')
    expect(state.openTarget).not.toHaveBeenCalled()
    await user.keyboard('{Control>}l{/Control}')
    expect(state.openTarget.mock.calls).toEqual([[{ id: 'vscode' }]])
  })

  it('preserves the trailing period in the workspace open failure', async () => {
    await i18n.changeLanguage('en-US')
    const workspacePath = '/tmp/project-folder.'
    const reason = `Refusing to open an unavailable path: ${workspacePath}`
    state.openTarget.mockRejectedValueOnce(new Error(reason))
    const { user } = mount(workspacePath)

    await user.keyboard('{Control>}o{/Control}')

    expect(toast.error).toHaveBeenCalledWith(`Failed to open path ${workspacePath}: ${reason}`)
  })

  it('opens a session workspace through a single IPC call without calling openTarget', async () => {
    const request = vi.spyOn(ipcApi, 'request').mockResolvedValue(undefined)
    const rememberPreference = vi.spyOn(externalOpenTargetService, 'rememberPreference')
    const { user } = mount('/data/Agents/system/2026-12-29/session-1', { sessionId: 'session-1' })

    await user.keyboard('{Control>}o{/Control}')

    expect(request).toHaveBeenCalledExactlyOnceWith('ai.agent.session.workspace.open', {
      sessionId: 'session-1',
      targetId: 'vscode'
    })
    expect(rememberPreference).toHaveBeenCalledWith('/data/Agents/system/2026-12-29/session-1', 'directory', 'vscode')
    expect(state.openTarget).not.toHaveBeenCalled()
  })

  it.each([
    {
      name: 'workspace unavailable',
      error: new IpcError(aiErrorCodes.AI_AGENT_SESSION_WORKSPACE_UNAVAILABLE, 'EACCES: /secret/path'),
      expectKey: 'agent.session.workspace_open.prepare_failed',
      forbidPath: true
    },
    {
      name: 'session not found',
      error: new IpcError(aiErrorCodes.AI_AGENT_SESSION_NOT_FOUND, 'Session missing'),
      expectKey: 'agent.session.workspace_open.session_not_found',
      forbidPath: false
    },
    {
      name: 'open target unavailable',
      error: new IpcError('FILE_OPEN_TARGET_UNAVAILABLE', 'Refusing to open an unavailable path'),
      expectKey: null,
      forbidPath: false
    }
  ])('handles $name error from workspace.open and logs a warning', async ({ error, expectKey, forbidPath }) => {
    await i18n.changeLanguage('en-US')
    const workspacePath = '/data/Agents/system/2026-12-29/session-2'
    const warn = vi.spyOn(loggerService.withContext('AgentSessionWorkspaceOpen'), 'warn').mockImplementation(() => {})
    vi.spyOn(ipcApi, 'request').mockRejectedValueOnce(error)
    const { user } = mount(workspacePath, { sessionId: 'session-2' })

    await user.keyboard('{Control>}o{/Control}')

    if (expectKey) {
      expect(toast.error).toHaveBeenCalledWith(i18n.t(expectKey))
    } else {
      expect(toast.error).toHaveBeenCalledWith(
        `Failed to open path ${workspacePath}: Refusing to open an unavailable path`
      )
    }
    if (forbidPath) {
      expect(vi.mocked(toast.error).mock.calls[0]?.[0]).not.toContain('/secret/path')
    }
    expect(warn).toHaveBeenCalledTimes(1)
    expect(state.openTarget).not.toHaveBeenCalled()
  })

  it.each(['background', 'disabled'])('does not launch an application when %s', async (mode) => {
    state.active = mode !== 'background'
    if (mode === 'disabled') {
      MockUsePreferenceUtils.setPreferenceValue('shortcut.agent.workspace.open', {
        binding: ['CommandOrControl', 'O'],
        enabled: false
      })
    }
    const { user } = mount()
    await user.keyboard('{Control>}o{/Control}')
    expect(state.openTarget).not.toHaveBeenCalled()
  })
})
