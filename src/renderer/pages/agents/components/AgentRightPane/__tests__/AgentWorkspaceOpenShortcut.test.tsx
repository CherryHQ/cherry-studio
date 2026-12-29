import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { cleanup, render } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CommandContextKeyProvider } from '@renderer/components/command/CommandContextKeyProvider'
import { CommandProvider } from '@renderer/components/command/CommandProvider'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { AgentWorkspaceType } from '@shared/data/api/schemas/agentWorkspaces'

import { AgentWorkspaceOpenShortcut } from '../AgentWorkspaceOpenShortcut'

const state = vi.hoisted(() => ({ active: true, selectedTarget: { id: 'vscode' }, openTarget: vi.fn() }))
vi.mock('@renderer/hooks/tab', () => ({ useIsActiveTab: () => state.active }))
vi.mock('@renderer/hooks/useExternalOpenTargets', () => ({ usePreferredExternalOpenTarget: () => state }))

function mount(workspacePath = '/workspace', options?: { sessionId?: string; workspaceType?: AgentWorkspaceType }) {
  const tree = () => (
    <CommandContextKeyProvider>
      <CommandProvider>
        <AgentWorkspaceOpenShortcut
          workspacePath={workspacePath}
          sessionId={options?.sessionId}
          workspaceType={options?.workspaceType}
        />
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

  it('ensures a system workspace directory before opening via shortcut', async () => {
    const order: string[] = []
    const request = vi.spyOn(ipcApi, 'request').mockImplementation(async () => {
      order.push('ensure')
      return undefined
    })
    state.openTarget.mockImplementation(async () => {
      order.push('openTarget')
    })
    const { user } = mount('/data/Agents/system/2026-12-29/session-1', {
      sessionId: 'session-1',
      workspaceType: 'system'
    })

    await user.keyboard('{Control>}o{/Control}')

    expect(request).toHaveBeenCalledExactlyOnceWith('ai.agent.session.workspace.ensure', { sessionId: 'session-1' })
    expect(state.openTarget).toHaveBeenCalledExactlyOnceWith({ id: 'vscode' })
    expect(order).toEqual(['ensure', 'openTarget'])
  })

  it('shows a localized error without raw path and skips opening when system workspace ensure fails', async () => {
    await i18n.changeLanguage('en-US')
    const workspacePath = '/data/Agents/system/2026-12-29/session-2'
    vi.spyOn(ipcApi, 'request').mockRejectedValueOnce(new Error(`EACCES: ${workspacePath}`))
    const { user } = mount(workspacePath, { sessionId: 'session-2', workspaceType: 'system' })

    await user.keyboard('{Control>}o{/Control}')

    expect(toast.error).toHaveBeenCalledWith(i18n.t('agent.session.workspace_open.prepare_failed'))
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).not.toContain(workspacePath)
    expect(state.openTarget).not.toHaveBeenCalled()
  })

  it('skips workspace.ensure for user workspaces', async () => {
    const request = vi.spyOn(ipcApi, 'request')
    const { user } = mount('/home/alice/project', { sessionId: 'session-3', workspaceType: 'user' })

    await user.keyboard('{Control>}o{/Control}')

    expect(request).not.toHaveBeenCalled()
    expect(state.openTarget).toHaveBeenCalledExactlyOnceWith({ id: 'vscode' })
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
